// SFU Racerbot lap timer firmware — ESP32 (esp32dev, classic ESP32-WROOM-32).
//
// Timing is identical to the UNO build: the sensor ISR only timestamps edges,
// and the shared LapCore library does debouncing, polarity, the minimum lap
// interval and lap counting from those timestamps. The links never affect a
// measured time: every lap time, start and finish is decided here.
//
//   ISR (IRAM)          timestamps receiver edges with the 1 us esp_timer
//   loop() (core 1)     edge processing, race completion, USB serial and
//                       Bluetooth LE protocol, command handling
//   NimBLE host (core 0) radio; its callbacks only post to a queue
//
// Two links speak the same newline-delimited JSON protocol
// (docs/SERIAL_PROTOCOL.md):
//   USB serial   115200 baud, exactly as on the UNO (fallback and setup)
//   Bluetooth LE GATT service with a write (commands) and a notify (events)
//                characteristic; messages are split into frames that fit the
//                negotiated ATT payload, 20 bytes by default
//                (docs/BLUETOOTH_PROTOCOL.md)
// Events (laps, state, heartbeats...) go to both links; replies (acks, sync
// replays, status...) go only to the link that sent the command. Each link
// has its own message sequence numbers.

#include <Arduino.h>
#include <NimBLEDevice.h>
#include <Preferences.h>
#include <driver/gpio.h>
#include <esp_random.h>
#include <esp_system.h>
#include <esp_timer.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <soc/gpio_struct.h>
#include <string.h>

#include "BleAuth.h"
#include "BleFraming.h"
#include "CommandParser.h"
#include "Esp32Config.h"
#include "JsonWriter.h"
#include "LapCore.h"
#include "RaceCore.h"
#include "Sha256.h"
#include "TxQueue.h"

static_assert(SENSOR_PIN >= 0 && SENSOR_PIN <= 39, "SENSOR_PIN must be a GPIO number 0-39");
static_assert(!(SENSOR_PIN >= 6 && SENSOR_PIN <= 11), "GPIO 6-11 are connected to the SPI flash");
static_assert(SENSOR_PIN != 0 && SENSOR_PIN != 2 && SENSOR_PIN != 5 && SENSOR_PIN != 12 && SENSOR_PIN != 15,
              "Strapping pins (0, 2, 5, 12, 15) can stop the board from booting; choose another GPIO");
static_assert((EDGE_RING_SIZE & (EDGE_RING_SIZE - 1)) == 0, "EDGE_RING_SIZE must be a power of two");
static_assert(BLE_FRAME_MAX >= 20 && BLE_FRAME_MAX <= 244, "BLE_FRAME_MAX must be 20-244");

using namespace lapcore;
using namespace blecore;

// ===========================================================================
// Persistent settings (NVS)

struct Settings {
  uint8_t blockedLevel;
  uint8_t pullup;
  uint32_t debounceUs;
  uint32_t minLapMs;
  uint32_t blockWarnMs;
};

// Race-control passcode, stored only as a salted PBKDF2 key.
struct AuthSettings {
  bool set;
  uint32_t iterations;
  uint8_t salt[kAuthSaltLen];
  uint8_t key[kAuthKeyLen];
};

static const uint8_t kSettingsVersion = 1;
static Settings settings;
static AuthSettings auth;
static uint32_t bootId = 0;
static Preferences prefs;  // used from loop() only

static void defaultSettings(Settings& s) {
  s.blockedLevel = DEFAULT_BLOCKED_LEVEL;
  s.pullup = DEFAULT_PULLUP;
  s.debounceUs = DEFAULT_DEBOUNCE_US;
  s.minLapMs = DEFAULT_MIN_LAP_MS;
  s.blockWarnMs = DEFAULT_BLOCK_WARN_MS;
}

static bool settingsValid(const Settings& s) {
  return s.blockedLevel <= 1 && s.pullup <= 1 && s.debounceUs <= DEBOUNCE_US_MAX && s.minLapMs >= MIN_LAP_MS_MIN &&
         s.minLapMs <= MIN_LAP_MS_MAX && s.blockWarnMs >= BLOCK_WARN_MS_MIN && s.blockWarnMs <= BLOCK_WARN_MS_MAX;
}

static void loadSettings() {
  defaultSettings(settings);
  prefs.begin("rbtimer", true);
  Settings s;
  if (prefs.getUChar("ver", 0) == kSettingsVersion && prefs.getBytes("cfg", &s, sizeof(s)) == sizeof(s) &&
      settingsValid(s)) {
    settings = s;
  }
  prefs.end();
}

static void saveSettings() {
  prefs.begin("rbtimer", false);
  prefs.putUChar("ver", kSettingsVersion);
  prefs.putBytes("cfg", &settings, sizeof(settings));
  prefs.end();
}

static void bumpBootCounter() {
  prefs.begin("rbsys", false);
  bootId = prefs.getULong("boot", 0) + 1;
  prefs.putULong("boot", bootId);
  prefs.end();
}

static void loadAuth() {
  memset(&auth, 0, sizeof(auth));
  prefs.begin("rbble", true);
  auth.iterations = prefs.getULong("iter", 0);
  bool ok = auth.iterations > 0 && prefs.getBytes("salt", auth.salt, sizeof(auth.salt)) == sizeof(auth.salt) &&
            prefs.getBytes("key", auth.key, sizeof(auth.key)) == sizeof(auth.key);
  prefs.end();
  if (!ok) memset(&auth, 0, sizeof(auth));
  auth.set = ok;
}

static void saveAuth() {
  prefs.begin("rbble", false);
  if (auth.set) {
    prefs.putULong("iter", auth.iterations);
    prefs.putBytes("salt", auth.salt, sizeof(auth.salt));
    prefs.putBytes("key", auth.key, sizeof(auth.key));
  } else {
    prefs.clear();
  }
  prefs.end();
}

// ===========================================================================
// Sensor ISR. Registered through ESP-IDF with ESP_INTR_FLAG_IRAM so it keeps
// running (and timestamping) while flash is busy with an NVS write. It only
// touches IRAM code (esp_timer_get_time) and DRAM data.

struct EdgeRecord {
  uint32_t t;
  uint8_t level;
};

static volatile EdgeRecord edgeRing[EDGE_RING_SIZE];
static volatile uint16_t edgeHead = 0;
static volatile uint16_t edgeTail = 0;
static volatile bool edgeOverflow = false;
static portMUX_TYPE edgeMux = portMUX_INITIALIZER_UNLOCKED;

static inline uint8_t IRAM_ATTR readRaw() {
#if SENSOR_PIN < 32
  return (uint8_t)((GPIO.in >> SENSOR_PIN) & 1U);
#else
  return (uint8_t)((GPIO.in1.data >> (SENSOR_PIN - 32)) & 1U);
#endif
}

// 32-bit microsecond timestamp, the same contract as micros() on the UNO.
// LapCore extends it to 64 bits. esp_timer runs from the 40 MHz crystal.
static inline uint32_t IRAM_ATTR nowUs() { return (uint32_t)esp_timer_get_time(); }

static void IRAM_ATTR sensorIsr(void*) {
  uint32_t t = nowUs();
  uint8_t level = readRaw();
  portENTER_CRITICAL_ISR(&edgeMux);
  uint16_t next = (uint16_t)((edgeHead + 1) & (EDGE_RING_SIZE - 1));
  if (next == edgeTail) {
    edgeOverflow = true;
  } else {
    edgeRing[edgeHead].t = t;
    edgeRing[edgeHead].level = level;
    edgeHead = next;
  }
  portEXIT_CRITICAL_ISR(&edgeMux);
}

static bool popEdge(EdgeRecord& out) {
  bool ok = false;
  portENTER_CRITICAL(&edgeMux);
  if (edgeTail != edgeHead) {
    out.t = edgeRing[edgeTail].t;
    out.level = edgeRing[edgeTail].level;
    edgeTail = (uint16_t)((edgeTail + 1) & (EDGE_RING_SIZE - 1));
    ok = true;
  }
  portEXIT_CRITICAL(&edgeMux);
  return ok;
}

// ===========================================================================
// Bluetooth LE link state. Owned by loop(); the NimBLE host task (core 0)
// only posts BleEvents to bleQueue, so no state is shared between tasks.

enum class BleEventKind : uint8_t { Connect, Disconnect, Subscribe, Mtu, Frame };

struct BleEvent {
  BleEventKind kind;
  uint16_t conn;
  uint16_t len;  // frame length, MTU, or subscription bits
  uint8_t data[BLE_FRAME_MAX];
};

struct BleLink {
  bool connected;
  bool subscribed;
  uint16_t conn;
  uint16_t mtu;
  bool authed;        // this connection may send race-control commands
  bool challenge;     // nonce issued and not yet used
  char nonce[2 * kAuthNonceLen + 1];
};

static QueueHandle_t bleQueue;
static volatile uint32_t bleQueueFull = 0;  // events the host task could not post
static BleLink ble;
static char bleName[24];
static uint16_t bleTxHandle = 0;
static uint32_t bleConnects = 0;
static uint32_t bleNotifyErrors = 0;

static uint8_t bleTxStore[BLE_TX_QUEUE_BYTES];
static TxQueue bleTx(bleTxStore, sizeof(bleTxStore));
static uint8_t bleTxMsg[CMD_LINE_MAX > 512 ? CMD_LINE_MAX : 512];  // message being sent
static size_t bleTxLen = 0;
static size_t bleTxOffset = 0;
static FrameEncoder bleEncoder;

static char bleRxBuf[CMD_LINE_MAX];
static FrameAssembler bleRx(bleRxBuf, sizeof(bleRxBuf));
static AuthLimiter authLimiter;

static void postBleEvent(BleEventKind kind, uint16_t conn, uint16_t len, const uint8_t* data) {
  static BleEvent ev;  // host task only; copied into the queue
  ev.kind = kind;
  ev.conn = conn;
  ev.len = len;
  if (data) memcpy(ev.data, data, len);
  if (xQueueSend(bleQueue, &ev, 0) != pdTRUE) bleQueueFull = bleQueueFull + 1;
}

class ServerCallbacks : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer*, ble_gap_conn_desc* desc) override {
    postBleEvent(BleEventKind::Connect, desc->conn_handle, 0, nullptr);
  }
  void onDisconnect(NimBLEServer*, ble_gap_conn_desc* desc) override {
    postBleEvent(BleEventKind::Disconnect, desc->conn_handle, 0, nullptr);
  }
  void onMTUChange(uint16_t mtu, ble_gap_conn_desc* desc) override {
    postBleEvent(BleEventKind::Mtu, desc->conn_handle, mtu, nullptr);
  }
};

class RxCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic* c, ble_gap_conn_desc* desc) override {
    NimBLEAttValue v = c->getValue();
    size_t n = v.length();
    if (n > BLE_FRAME_MAX) n = 0;  // never truncate: an empty frame counts as malformed
    postBleEvent(BleEventKind::Frame, desc->conn_handle, (uint16_t)n, v.data());
  }
};

class TxCallbacks : public NimBLECharacteristicCallbacks {
  void onSubscribe(NimBLECharacteristic*, ble_gap_conn_desc* desc, uint16_t subValue) override {
    postBleEvent(BleEventKind::Subscribe, desc->conn_handle, subValue, nullptr);
  }
};

static ServerCallbacks serverCallbacks;
static RxCallbacks rxCallbacks;
static TxCallbacks txCallbacks;

// ===========================================================================
// Output. Each message is rendered once into outBuf, then written to every
// link it is meant for with that link's own sequence number inserted after
// "type", so it reads {"type":"lap","seq":12,...} as on the UNO.

enum : uint8_t { LINK_SERIAL = 1, LINK_BLE = 2, LINK_ALL = 3 };
static uint8_t replyLinks = LINK_SERIAL;  // link of the command being handled
static uint32_t seqSerial = 0;
static uint32_t seqBle = 0;
static bool diagMode = false;
static uint32_t overflowCount = 0;
static char outBuf[384];
static size_t outTypeEnd = 0;
static char bleMsgBuf[sizeof(outBuf) + 24];

static JsonWriter beginMsg(const char* type) {
  JsonWriter w(outBuf, sizeof(outBuf));
  w.beginObject();
  w.str("type", type);
  outTypeEnd = w.length();
  return w;
}

static void emit(JsonWriter& w, uint8_t links) {
  w.endObject();
  if (!w.ok()) return;  // never emit a truncated message
  const char* s = w.c_str();
  size_t len = w.length();
  char seqText[24];
  if (links & LINK_SERIAL) {
    int n = snprintf(seqText, sizeof(seqText), ",\"seq\":%lu", (unsigned long)++seqSerial);
    Serial.write((const uint8_t*)s, outTypeEnd);
    Serial.write((const uint8_t*)seqText, n);
    Serial.write((const uint8_t*)s + outTypeEnd, len - outTypeEnd);
    Serial.write('\n');
  }
  if ((links & LINK_BLE) && ble.connected && ble.subscribed) {
    // The sequence number is used even if the queue is full, so the
    // dashboard sees the gap and resynchronises.
    int n = snprintf(seqText, sizeof(seqText), ",\"seq\":%lu", (unsigned long)++seqBle);
    memcpy(bleMsgBuf, s, outTypeEnd);
    memcpy(bleMsgBuf + outTypeEnd, seqText, n);
    memcpy(bleMsgBuf + outTypeEnd + n, s + outTypeEnd, len - outTypeEnd);
    bleTx.push(bleMsgBuf, len + n);
  }
}

static void endMsg(JsonWriter& w) { emit(w, LINK_ALL); }        // events: every link
static void endReply(JsonWriter& w) { emit(w, replyLinks); }    // replies: the asking link

static LapTimer timer;
static RaceTracker race;
static uint32_t noiseWindowStartMs = 0;
static uint8_t noiseInWindow = 0;

static void sendLap(uint32_t lap, uint64_t t, uint64_t dur, bool replay) {
  JsonWriter w = beginMsg("lap");
  w.u32("sid", timer.sessionId());
  w.u32("lap", lap);
  w.u64("t", t);
  w.u64("us", dur);
  if (replay) {
    w.boolean("replay", true);
    endReply(w);
  } else {
    endMsg(w);
  }
}

static void finishHeat(const FinishInfo& f) {
  JsonWriter w = beginMsg("finish");
  w.u32("sid", timer.sessionId());
  w.u32("laps", f.laps);
  w.u64("t", f.t);
  w.u64("us", f.totalUs);
  w.str("why", finishReasonName(f.reason));
  endMsg(w);
  timer.stop();  // decided on the device, from the finishing crossing
}

static void onTimerEvent(const Event& ev, void*) {
  switch (ev.type) {
    case EventType::Beam: {
      JsonWriter w = beginMsg("beam");
      w.u32("b", ev.blocked ? 1 : 0);
      w.u64("t", ev.t);
      endMsg(w);
      break;
    }
    case EventType::FirstCrossing: {
      race.onStart(ev.t);
      JsonWriter w = beginMsg("first");
      w.u32("sid", timer.sessionId());
      w.u64("t", ev.t);
      endMsg(w);
      break;
    }
    case EventType::Lap: {
      sendLap(ev.lap, ev.t, ev.value, false);
      FinishInfo f;
      if (race.onLap(ev.lap, ev.t, f)) finishHeat(f);
      break;
    }
    case EventType::Rejected: {
      JsonWriter w = beginMsg("reject");
      w.u32("sid", timer.sessionId());
      w.u32("lap", ev.lap);
      w.u64("t", ev.t);
      w.u64("us", ev.value);
      w.str("why", "min_lap");
      endMsg(w);
      break;
    }
    case EventType::Noise: {
      if (!diagMode) break;
      uint32_t ms = millis();
      if (ms - noiseWindowStartMs >= 1000) {
        noiseWindowStartMs = ms;
        noiseInWindow = 0;
      }
      if (noiseInWindow >= DIAG_NOISE_EVENTS_PER_S) break;
      noiseInWindow++;
      JsonWriter w = beginMsg("noise");
      w.u32("b", ev.blocked ? 1 : 0);
      w.u64("t", ev.t);
      w.u64("us", ev.value);
      endMsg(w);
      break;
    }
    case EventType::BlockedWarn: {
      JsonWriter w = beginMsg("warn");
      w.str("code", "beam_blocked");
      w.u64("t", ev.t);
      w.u32("ms", (uint32_t)(ev.value / 1000));
      endMsg(w);
      break;
    }
    case EventType::BlockedClear: {
      JsonWriter w = beginMsg("warn");
      w.str("code", "beam_restored");
      w.u64("t", ev.t);
      endMsg(w);
      break;
    }
    case EventType::StateChanged: {
      JsonWriter w = beginMsg("state");
      w.str("st", stateName(timer.state()));
      w.u32("sid", timer.sessionId());
      w.u32("laps", timer.lapCount());
      w.u64("t", ev.t);
      endMsg(w);
      break;
    }
  }
}

static void sendHello(uint8_t links) {
  JsonWriter w = beginMsg("hello");
  w.str("dev", DEVICE_NAME);
  w.str("fw", FW_VERSION);
  w.u32("proto", PROTOCOL_VERSION);
  w.u32("boot", bootId);
  w.str("board", BOARD_NAME);
  w.u32("res_us", 1);
  w.u32("hist", LapTimer::kHistory);
  w.u32("race", 1);  // device-side race completion supported
  w.u32("ble", 1);   // Bluetooth LE link and ble_* / auth commands supported
  emit(w, links);
}

static void sendConfig(uint8_t links) {
  JsonWriter w = beginMsg("cfg");
  w.u32("blocked_level", settings.blockedLevel);
  w.boolean("pullup", settings.pullup != 0);
  w.u32("debounce_us", settings.debounceUs);
  w.u32("min_lap_ms", settings.minLapMs);
  w.u32("block_warn_ms", settings.blockWarnMs);
  emit(w, links);
}

static void sendHeartbeat() {
  JsonWriter w = beginMsg("hb");
  w.u64("up", timer.now());
  w.str("st", stateName(timer.state()));
  w.u32("sid", timer.sessionId());
  w.u32("laps", timer.lapCount());
  w.u32("beam", timer.beamBlocked() ? 1 : 0);
  w.u32("raw", readRaw());
  w.boolean("warn", timer.blockWarning());
  w.boolean("diag", diagMode);
  endMsg(w);
}

static void sendStatus(uint8_t links) {
  const Counters& c = timer.counters();
  JsonWriter w = beginMsg("status");
  w.u64("up", timer.now());
  w.str("st", stateName(timer.state()));
  w.u32("sid", timer.sessionId());
  w.u32("laps", timer.lapCount());
  if (timer.state() == SessionState::Running || timer.state() == SessionState::Stopped) {
    w.u64("start", timer.startTime());
  }
  w.u32("raw", readRaw());
  w.u32("beam", timer.beamBlocked() ? 1 : 0);
  w.boolean("warn", timer.blockWarning());
  w.u32("edges", c.edges);
  w.u32("det", c.detected);
  w.u32("acc", c.accepted);
  w.u32("rej", c.rejected);
  w.u32("noise", c.noise);
  w.u32("ovf", overflowCount);
  if (timer.hasCrossing()) w.u64("since_us", timer.now() - timer.lastCrossingTime());
  w.boolean("diag", diagMode);
  emit(w, links);
}

static void sendError(const char* code) {
  JsonWriter w = beginMsg("err");
  w.str("code", code);
  endReply(w);
}

static void sendAck(uint32_t id, const char* cmd, bool ok, const char* err = nullptr) {
  JsonWriter w = beginMsg("ack");
  w.u32("id", id);
  w.str("cmd", cmd);
  w.boolean("ok", ok);
  if (err) w.str("err", err);
  endReply(w);
}

// Bluetooth link status. Never contains the passcode or key.
static void sendBleStatus() {
  JsonWriter w = beginMsg("ble");
  w.str("name", bleName);
  w.str("addr", NimBLEDevice::getAddress().toString().c_str());
  w.boolean("conn", ble.connected);
  w.boolean("sub", ble.subscribed);
  w.u32("mtu", ble.connected ? ble.mtu : 0);
  w.boolean("pass_set", auth.set);
  w.boolean("authed", ble.authed);
  w.u32("lock_ms", authLimiter.lockRemainingMs(millis()));
  w.u32("enc", BLE_REQUIRE_ENCRYPTION);
  w.u32("connects", bleConnects);
  w.u32("tx_q", (uint32_t)bleTx.used());
  w.u32("tx_drop", bleTx.dropped());
  w.u32("rx_lost", bleRx.lostFrames());
  w.u32("rx_bad", bleRx.malformed() + bleQueueFull);
  w.u32("rx_big", bleRx.oversize());
  w.u32("notify_err", bleNotifyErrors);
  endReply(w);
}

// ===========================================================================
// Sensor configuration

static bool isrServiceInstalled = false;

static void applySensorSettings() {
  gpio_num_t pin = (gpio_num_t)SENSOR_PIN;
  if (isrServiceInstalled) gpio_isr_handler_remove(pin);
  gpio_config_t io = {};
  io.pin_bit_mask = 1ULL << SENSOR_PIN;
  io.mode = GPIO_MODE_INPUT;
  io.pull_up_en = settings.pullup ? GPIO_PULLUP_ENABLE : GPIO_PULLUP_DISABLE;
  io.pull_down_en = GPIO_PULLDOWN_DISABLE;
  io.intr_type = GPIO_INTR_ANYEDGE;
  gpio_config(&io);
  delayMicroseconds(50);  // let the input settle after changing the pull-up

  portENTER_CRITICAL(&edgeMux);
  edgeHead = edgeTail = 0;
  edgeOverflow = false;
  portEXIT_CRITICAL(&edgeMux);

  Config cfg;
  cfg.blockedLevel = settings.blockedLevel;
  cfg.debounceUs = settings.debounceUs;
  cfg.minLapUs = settings.minLapMs * 1000UL;
  cfg.blockWarnUs = settings.blockWarnMs * 1000UL;
  timer.configure(cfg, readRaw(), nowUs());

  if (!isrServiceInstalled) {
    gpio_install_isr_service(ESP_INTR_FLAG_IRAM);
    isrServiceInstalled = true;
  }
  gpio_isr_handler_add(pin, sensorIsr, nullptr);
}

// ===========================================================================
// Commands (USB serial and Bluetooth share this handler)

static bool sessionActive() {
  return timer.state() == SessionState::Armed || timer.state() == SessionState::Running;
}

// Race control over Bluetooth needs an authorised connection. USB needs
// physical access to the timer and is always allowed.
static bool controlAllowed(uint32_t id, const char* cmd) {
  if (replyLinks != LINK_BLE || ble.authed) return true;
  sendAck(id, cmd, false, auth.set ? "auth_required" : "auth_unset");
  return false;
}

static bool usbOnly(uint32_t id, const char* cmd) {
  if (replyLinks == LINK_SERIAL) return true;
  sendAck(id, cmd, false, "forbidden");
  return false;
}

static void handleSetConfig(const char* line, uint32_t id, const char* cmd) {
  if (sessionActive()) {
    sendAck(id, cmd, false, "busy");
    return;
  }
  Settings next = settings;
  uint32_t v;
  bool b;
  bool bad = false;
  if (jsonGetUint(line, "blocked_level", v)) {
    if (v > 1) bad = true; else next.blockedLevel = (uint8_t)v;
  }
  if (jsonGetBool(line, "pullup", b)) next.pullup = b ? 1 : 0;
  if (jsonGetUint(line, "debounce_us", v)) {
    if (v > DEBOUNCE_US_MAX) bad = true; else next.debounceUs = v;
  }
  if (jsonGetUint(line, "min_lap_ms", v)) {
    if (v < MIN_LAP_MS_MIN || v > MIN_LAP_MS_MAX) bad = true; else next.minLapMs = v;
  }
  if (jsonGetUint(line, "block_warn_ms", v)) {
    if (v < BLOCK_WARN_MS_MIN || v > BLOCK_WARN_MS_MAX) bad = true; else next.blockWarnMs = v;
  }
#if SENSOR_PIN >= 34
  if (next.pullup) bad = true;  // GPIO 34-39 have no internal pull-up
#endif
  if (bad) {
    sendAck(id, cmd, false, "bad_value");
    return;
  }
  settings = next;
  saveSettings();
  applySensorSettings();
  sendConfig(LINK_ALL);  // every connected dashboard shows the new settings
  sendAck(id, cmd, true);
}

static void handleStart(const char* line, uint32_t id, const char* cmd) {
  uint32_t sid = 0, laps = 0, ms = 0;
  if (!jsonGetUint(line, "sid", sid) || sid == 0) {
    sendAck(id, cmd, false, "bad_value");
    return;
  }
  jsonGetUint(line, "race_laps", laps);
  jsonGetUint(line, "race_ms", ms);
  if (laps > RACE_LAPS_MAX || ms > RACE_MS_MAX) {
    sendAck(id, cmd, false, "bad_value");
    return;
  }
  if (!timer.start(sid)) {
    sendAck(id, cmd, false, "busy");
    return;
  }
  RaceFormat f;
  f.targetLaps = laps;
  f.timeLimitUs = (uint64_t)ms * 1000ULL;
  race.arm(f);
  sendAck(id, cmd, true);
}

static void handleSync(const char* line, uint32_t id, const char* cmd) {
  uint32_t sid = 0, from = 1;
  jsonGetUint(line, "sid", sid);
  jsonGetUint(line, "from", from);
  if (timer.state() == SessionState::Idle || sid != timer.sessionId()) {
    sendAck(id, cmd, false, "sid_mismatch");
    return;
  }
  if (from < 1) from = 1;
  uint32_t oldest = timer.oldestAvailableLap();
  if (from < oldest) {
    JsonWriter w = beginMsg("err");
    w.str("code", "history_lost");
    w.u32("from", from);
    w.u32("oldest", oldest);
    endReply(w);
    from = oldest;
  }
  uint64_t t, dur;
  for (uint32_t lap = from; lap <= timer.lapCount(); lap++) {
    if (timer.lapRecord(lap, t, dur)) sendLap(lap, t, dur, true);
  }
  sendAck(id, cmd, true);
}

// auth_begin: issue a single-use challenge for this Bluetooth connection.
static void handleAuthBegin(uint32_t id, const char* cmd) {
  if (replyLinks != LINK_BLE) {
    sendAck(id, cmd, false, "not_needed");  // USB is always allowed
    return;
  }
  if (!auth.set) {
    sendAck(id, cmd, false, "auth_unset");
    return;
  }
  if (authLimiter.locked(millis())) {
    sendAck(id, cmd, false, "locked");
    return;
  }
  uint8_t nonce[kAuthNonceLen];
  esp_fill_random(nonce, sizeof(nonce));
  toHex(nonce, sizeof(nonce), ble.nonce);
  ble.challenge = true;
  char salt[2 * kAuthSaltLen + 1];
  toHex(auth.salt, sizeof(auth.salt), salt);
  JsonWriter w = beginMsg("auth");
  w.str("salt", salt);
  w.u32("iter", auth.iterations);
  w.str("nonce", ble.nonce);
  endReply(w);
  sendAck(id, cmd, true);
}

// auth: {"mac":"<64 hex>"} answers the challenge.
static void handleAuth(const char* line, uint32_t id, const char* cmd) {
  if (replyLinks != LINK_BLE) {
    sendAck(id, cmd, false, "not_needed");
    return;
  }
  char mac[65];
  if (!jsonGetString(line, "mac", mac, sizeof(mac))) {
    sendAck(id, cmd, false, "bad_value");
    return;
  }
  if (!ble.challenge || !auth.set) {
    sendAck(id, cmd, false, "no_challenge");
    return;
  }
  ble.challenge = false;  // single use, whatever the outcome
  if (authLimiter.locked(millis())) {
    sendAck(id, cmd, false, "locked");
    return;
  }
  char expect[65];
  authMac(auth.key, ble.nonce, expect);
  if (equalConstantTime(expect, mac)) {
    ble.authed = true;
    authLimiter.success();
    sendAck(id, cmd, true);
  } else {
    authLimiter.failure(millis());
    sendAck(id, cmd, false, "auth_failed");
  }
}

// ble_pass (USB only): {"pass":"<8-64 printable chars>"} sets the race-control
// passcode; stores salt + PBKDF2 key, never the passcode.
static void handleBlePass(const char* line, uint32_t id, const char* cmd) {
  if (!usbOnly(id, cmd)) return;
  if (sessionActive()) {
    sendAck(id, cmd, false, "busy");  // derivation blocks loop() for ~0.5 s
    return;
  }
  char pass[kPasscodeMax + 2];
  if (!jsonGetString(line, "pass", pass, sizeof(pass)) || !passcodeValid(pass)) {
    sendAck(id, cmd, false, "bad_value");
    return;
  }
  esp_fill_random(auth.salt, sizeof(auth.salt));
  auth.iterations = BLE_AUTH_ITERATIONS;
  pbkdf2Sha256((const uint8_t*)pass, strlen(pass), auth.salt, sizeof(auth.salt), auth.iterations, auth.key,
               sizeof(auth.key));
  memset(pass, 0, sizeof(pass));
  auth.set = true;
  saveAuth();
  ble.authed = false;  // a connected client must unlock again
  ble.challenge = false;
  authLimiter.reset();
  sendAck(id, cmd, true);
  sendBleStatus();
}

static void handleBleClear(uint32_t id, const char* cmd) {
  if (!usbOnly(id, cmd)) return;
  memset(&auth, 0, sizeof(auth));
  saveAuth();
  ble.authed = false;
  ble.challenge = false;
  sendAck(id, cmd, true);
  sendBleStatus();
}

static void handleLine(char* line) {
  if (!jsonLooksValid(line)) {
    sendError("bad_json");
    return;
  }
  char cmd[16];
  if (!jsonGetString(line, "cmd", cmd, sizeof(cmd))) {
    sendError("missing_cmd");
    return;
  }
  uint32_t id = 0;
  jsonGetUint(line, "id", id);

  if (strcmp(cmd, "hello") == 0) {
    sendHello(replyLinks);
    sendConfig(replyLinks);
    sendStatus(replyLinks);
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "ping") == 0) {
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "status") == 0) {
    sendStatus(replyLinks);
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "get_config") == 0) {
    sendConfig(replyLinks);
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "sync") == 0) {
    handleSync(line, id, cmd);
  } else if (strcmp(cmd, "ble_status") == 0) {
    sendBleStatus();
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "auth_begin") == 0) {
    handleAuthBegin(id, cmd);
  } else if (strcmp(cmd, "auth") == 0) {
    handleAuth(line, id, cmd);
  } else if (strcmp(cmd, "ble_pass") == 0) {
    handleBlePass(line, id, cmd);
  } else if (strcmp(cmd, "ble_clear") == 0) {
    handleBleClear(id, cmd);
  } else if (strcmp(cmd, "start") == 0) {
    if (controlAllowed(id, cmd)) handleStart(line, id, cmd);
  } else if (strcmp(cmd, "stop") == 0) {
    if (controlAllowed(id, cmd)) {
      bool ok = timer.stop();
      sendAck(id, cmd, ok, ok ? nullptr : "bad_state");
    }
  } else if (strcmp(cmd, "reset") == 0) {
    if (controlAllowed(id, cmd)) {
      timer.reset();
      race.clear();
      sendAck(id, cmd, true);
    }
  } else if (strcmp(cmd, "set_config") == 0) {
    if (controlAllowed(id, cmd)) handleSetConfig(line, id, cmd);
  } else if (strcmp(cmd, "diag") == 0) {
    if (!controlAllowed(id, cmd)) return;
    bool on;
    if (!jsonGetBool(line, "on", on)) {
      sendAck(id, cmd, false, "bad_value");
    } else {
      diagMode = on;
      sendAck(id, cmd, true);
      if (on) sendStatus(replyLinks);
    }
  } else if (strcmp(cmd, "clear_counters") == 0) {
    if (!controlAllowed(id, cmd)) return;
    timer.clearCounters();
    overflowCount = 0;
    sendAck(id, cmd, true);
    sendStatus(replyLinks);
  } else {
    sendAck(id, cmd, false, "unknown_cmd");
  }
}

// ---------------------------------------------------------------- USB serial

static char lineBuf[CMD_LINE_MAX];
static uint16_t lineLen = 0;
static bool discardingLine = false;

static void readSerial() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\n') {
      replyLinks = LINK_SERIAL;
      if (discardingLine) {
        discardingLine = false;
        sendError("line_too_long");
      } else if (lineLen > 0) {
        lineBuf[lineLen] = '\0';
        handleLine(lineBuf);
      }
      lineLen = 0;
    } else if (c == '\r' || discardingLine) {
      // ignore
    } else if (lineLen >= CMD_LINE_MAX - 1) {
      discardingLine = true;
      lineLen = 0;
    } else {
      lineBuf[lineLen++] = c;
    }
  }
}

// ---------------------------------------------------------------- Bluetooth

static void bleLinkReset() {
  bleTx.clear();
  bleTxLen = 0;
  bleTxOffset = 0;
  bleEncoder.reset();
  bleRx.reset();
  ble.subscribed = false;
  ble.authed = false;
  ble.challenge = false;
  ble.mtu = 23;
}

static void processBleEvents() {
  static BleEvent ev;
  while (xQueueReceive(bleQueue, &ev, 0) == pdTRUE) {
    switch (ev.kind) {
      case BleEventKind::Connect:
        bleLinkReset();
        ble.connected = true;
        ble.conn = ev.conn;
        bleConnects++;
        break;
      case BleEventKind::Disconnect:
        if (ble.connected && ev.conn == ble.conn) {
          bleLinkReset();
          ble.connected = false;
        }
        break;
      case BleEventKind::Subscribe:
        if (ble.connected && ev.conn == ble.conn) {
          bool on = (ev.len & 1) != 0;  // notifications bit of the CCCD
          if (!on) bleTx.clear(), bleTxLen = 0, bleTxOffset = 0;
          ble.subscribed = on;
        }
        break;
      case BleEventKind::Mtu:
        if (ble.connected && ev.conn == ble.conn) ble.mtu = ev.len;
        break;
      case BleEventKind::Frame: {
        if (!ble.connected || ev.conn != ble.conn) break;
        uint32_t bigBefore = bleRx.oversize();
        FrameResult r = bleRx.push(ev.data, ev.len);
        replyLinks = LINK_BLE;
        if (r == FrameResult::Complete) {
          handleLine(bleRxBuf);
        } else if (bleRx.oversize() != bigBefore) {
          sendError("line_too_long");
        }
        replyLinks = LINK_SERIAL;
        break;
      }
    }
  }
}

// Hands queued messages to the stack, one ATT payload (MTU - 3) per frame.
// When the stack has no buffer free, the frame is built again next pass.
static void pumpBle() {
  if (!ble.connected || !ble.subscribed || bleTxHandle == 0) return;
  size_t maxFrame = ble.mtu > 3 ? (size_t)ble.mtu - 3 : kDefaultAttPayload;
  if (maxFrame < kDefaultAttPayload) maxFrame = kDefaultAttPayload;
  if (maxFrame > BLE_FRAME_MAX) maxFrame = BLE_FRAME_MAX;
  uint8_t frame[BLE_FRAME_MAX];
  for (uint8_t i = 0; i < BLE_NOTIFY_BURST; i++) {
    if (bleTxLen == 0) {
      if (bleTx.empty()) return;
      bleTxLen = bleTx.copyFront(0, bleTxMsg, sizeof(bleTxMsg));
      bleTxOffset = 0;
      if (bleTxLen != bleTx.frontLength()) {  // cannot happen: messages are < sizeof(bleTxMsg)
        bleTx.pop();
        bleTxLen = 0;
        continue;
      }
    }
    size_t used = 0;
    size_t n = bleEncoder.build(bleTxMsg, bleTxLen, bleTxOffset, maxFrame, frame, used);
    os_mbuf* om = ble_hs_mbuf_from_flat(frame, n);
    if (!om) return;  // out of buffers: retry next pass
    int rc = ble_gattc_notify_custom(ble.conn, bleTxHandle, om);  // consumes om
    if (rc == BLE_HS_ENOMEM || rc == BLE_HS_EBUSY) return;
    if (rc != 0) {
      // Connection gone (the disconnect event is on its way): drop the backlog.
      bleNotifyErrors++;
      bleTx.clear();
      bleTxLen = 0;
      bleTxOffset = 0;
      return;
    }
    bleEncoder.commit();
    bleTxOffset += used;
    if (bleTxOffset >= bleTxLen) {
      bleTx.pop();
      bleTxLen = 0;
      bleTxOffset = 0;
    }
  }
}

static void startBle() {
  uint8_t mac[6];
  esp_read_mac(mac, ESP_MAC_BT);
  snprintf(bleName, sizeof(bleName), "%s-%02X%02X", BLE_NAME_PREFIX, mac[4], mac[5]);

  NimBLEDevice::init(bleName);
  NimBLEDevice::setPower(ESP_PWR_LVL_P9);
  NimBLEDevice::setMTU(BLE_PREFERRED_MTU);
#if BLE_REQUIRE_ENCRYPTION
  NimBLEDevice::setSecurityAuth(true, false, true);  // bonding, no MITM (no display), LE Secure Connections
  const uint32_t enc = NIMBLE_PROPERTY::WRITE_ENC;
#else
  const uint32_t enc = 0;
#endif

  NimBLEServer* server = NimBLEDevice::createServer();
  server->setCallbacks(&serverCallbacks, false);
  server->advertiseOnDisconnect(true);
  NimBLEService* svc = server->createService(BLE_SERVICE_UUID);
  NimBLECharacteristic* rx =
      svc->createCharacteristic(BLE_RX_CHAR_UUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR | enc);
  rx->setCallbacks(&rxCallbacks);
  NimBLECharacteristic* tx = svc->createCharacteristic(BLE_TX_CHAR_UUID, NIMBLE_PROPERTY::NOTIFY);
  tx->setCallbacks(&txCallbacks);
  svc->start();

  // Service UUID in the advertisement (21 of 31 bytes); the name goes in the
  // scan response. Browsers filter on either.
  NimBLEAdvertising* adv = NimBLEDevice::getAdvertising();
  NimBLEAdvertisementData advData;
  advData.setFlags(BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP);
  advData.setCompleteServices(NimBLEUUID(BLE_SERVICE_UUID));
  NimBLEAdvertisementData scanData;
  scanData.setName(bleName);
  adv->setAdvertisementData(advData);
  adv->setScanResponseData(scanData);
  adv->start();  // also starts the GATT server, which assigns handles
  bleTxHandle = tx->getHandle();
}

// ===========================================================================

static uint32_t lastHeartbeatMs = 0;
static uint32_t lastDiagMs = 0;

void setup() {
  Serial.setRxBufferSize(1024);
  Serial.begin(115200);

  memset(&ble, 0, sizeof(ble));
  bleLinkReset();
  bleQueue = xQueueCreate(BLE_RX_QUEUE_LEN, sizeof(BleEvent));

  bumpBootCounter();
  loadSettings();
  loadAuth();

  timer.setSink(onTimerEvent, nullptr);
  applySensorSettings();
  sendHello(LINK_ALL);
  sendConfig(LINK_ALL);

  startBle();
}

void loop() {
  EdgeRecord e;
  while (popEdge(e)) timer.onEdge(e.t, e.level);

  if (edgeOverflow) {
    portENTER_CRITICAL(&edgeMux);
    edgeOverflow = false;
    portEXIT_CRITICAL(&edgeMux);
    overflowCount++;
    JsonWriter w = beginMsg("warn");
    w.str("code", "edge_overflow");
    endMsg(w);
  }

  // Snapshot "no edges pending" together with the pin level and time, so a
  // debounce decision is never made ahead of an edge still in flight.
  portENTER_CRITICAL(&edgeMux);
  // An edge latched in the GPIO interrupt status but not yet serviced also
  // counts as pending (the UNO build checks EIFR for the same reason).
#if SENSOR_PIN < 32
  bool latched = (GPIO.status >> SENSOR_PIN) & 1U;
#else
  bool latched = (GPIO.status1.intr_st >> (SENSOR_PIN - 32)) & 1U;
#endif
  bool pending = edgeHead != edgeTail || latched;
  uint8_t raw = readRaw();
  uint32_t now = nowUs();
  portEXIT_CRITICAL(&edgeMux);
  timer.poll(now, raw, pending);

  readSerial();
  processBleEvents();

  uint32_t ms = millis();
  if (ms - lastHeartbeatMs >= HEARTBEAT_INTERVAL_MS) {
    lastHeartbeatMs = ms;
    sendHeartbeat();
  }
  if (diagMode && ms - lastDiagMs >= DIAG_INTERVAL_MS) {
    lastDiagMs = ms;
    sendStatus(LINK_ALL);
  }
  pumpBle();
}
