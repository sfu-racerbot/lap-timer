// SFU Racerbot lap timer firmware — ESP32 (esp32dev, classic ESP32-WROOM-32).
//
// Timing is identical to the UNO build: the sensor ISR only timestamps edges,
// and the shared LapCore library does debouncing, polarity, the minimum lap
// interval and lap counting from those timestamps. Network delays therefore
// never affect a measured time.
//
//   core 1  Arduino loop(): edge processing, USB serial protocol, commands
//   core 0  net task:       Wi-Fi station, signed HTTP(S) sync with the
//                           backend, outbox delivery, command polling
//
// USB serial speaks exactly the UNO protocol (docs/SERIAL_PROTOCOL.md) plus
// the ESP32 additions (race fields, finish, net_* commands), so the existing
// dashboard works over USB as a diagnostic and fallback link. The network
// contract is docs/NETWORK_API.md.

#include <Arduino.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <driver/gpio.h>
#include <esp_random.h>
#include <esp_timer.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>
#include <soc/gpio_struct.h>
#include <string.h>
#include <time.h>

#include "CommandParser.h"
#include "Esp32Config.h"
#include "LapCore.h"
#include "NetProtocol.h"
#include "Outbox.h"
#include "Sha256.h"
#include "RaceCore.h"

#if __has_include("RootCA.h")
#include "RootCA.h"  // defines ROOT_CA_PEM; see include/RootCA.example.h
#define HAVE_ROOT_CA 1
#else
#define HAVE_ROOT_CA 0
#endif

static_assert(SENSOR_PIN >= 0 && SENSOR_PIN <= 39, "SENSOR_PIN must be a GPIO number 0-39");
static_assert(!(SENSOR_PIN >= 6 && SENSOR_PIN <= 11), "GPIO 6-11 are connected to the SPI flash");
static_assert(SENSOR_PIN != 0 && SENSOR_PIN != 2 && SENSOR_PIN != 5 && SENSOR_PIN != 12 && SENSOR_PIN != 15,
              "Strapping pins (0, 2, 5, 12, 15) can stop the board from booting; choose another GPIO");
static_assert((EDGE_RING_SIZE & (EDGE_RING_SIZE - 1)) == 0, "EDGE_RING_SIZE must be a power of two");

using namespace lapcore;
using namespace netcore;

// ===========================================================================
// Persistent settings (NVS)

struct Settings {
  uint8_t blockedLevel;
  uint8_t pullup;
  uint32_t debounceUs;
  uint32_t minLapMs;
  uint32_t blockWarnMs;
};

struct NetSettings {
  bool on;
  char ssid[33];
  char pass[65];
  char url[161];  // base URL, e.g. https://example.org/lap-timer or http://192.168.1.20:8787
  char dev[33];   // device id registered with the backend
  char key[97];   // shared HMAC secret (recommend 64 hex chars)
};

static const uint8_t kSettingsVersion = 1;
static Settings settings;
static NetSettings netCfg;  // guarded by netMutex
static uint32_t netCfgVersion = 0;
static uint32_t bootId = 0;

static Preferences prefs;
static SemaphoreHandle_t nvsMutex;  // Preferences is not re-entrant across tasks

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
  xSemaphoreTake(nvsMutex, portMAX_DELAY);
  prefs.begin("rbtimer", true);
  Settings s;
  if (prefs.getUChar("ver", 0) == kSettingsVersion && prefs.getBytes("cfg", &s, sizeof(s)) == sizeof(s) &&
      settingsValid(s)) {
    settings = s;
  }
  prefs.end();
  xSemaphoreGive(nvsMutex);
}

static void saveSettings() {
  xSemaphoreTake(nvsMutex, portMAX_DELAY);
  prefs.begin("rbtimer", false);
  prefs.putUChar("ver", kSettingsVersion);
  prefs.putBytes("cfg", &settings, sizeof(settings));
  prefs.end();
  xSemaphoreGive(nvsMutex);
}

static void bumpBootCounter() {
  xSemaphoreTake(nvsMutex, portMAX_DELAY);
  prefs.begin("rbsys", false);
  bootId = prefs.getULong("boot", 0) + 1;
  prefs.putULong("boot", bootId);
  prefs.end();
  xSemaphoreGive(nvsMutex);
}

static void loadNetSettings() {
  memset(&netCfg, 0, sizeof(netCfg));
  xSemaphoreTake(nvsMutex, portMAX_DELAY);
  prefs.begin("rbnet", true);
  netCfg.on = prefs.getBool("on", false);
  prefs.getString("ssid", netCfg.ssid, sizeof(netCfg.ssid));
  prefs.getString("pass", netCfg.pass, sizeof(netCfg.pass));
  prefs.getString("url", netCfg.url, sizeof(netCfg.url));
  prefs.getString("dev", netCfg.dev, sizeof(netCfg.dev));
  prefs.getString("key", netCfg.key, sizeof(netCfg.key));
  prefs.end();
  xSemaphoreGive(nvsMutex);
}

static void saveNetSettings(const NetSettings& n) {
  xSemaphoreTake(nvsMutex, portMAX_DELAY);
  prefs.begin("rbnet", false);
  prefs.putBool("on", n.on);
  prefs.putString("ssid", n.ssid);
  prefs.putString("pass", n.pass);
  prefs.putString("url", n.url);
  prefs.putString("dev", n.dev);
  prefs.putString("key", n.key);
  prefs.end();
  xSemaphoreGive(nvsMutex);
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
// Shared state between the timing loop (core 1) and the net task (core 0)

static OutEvent outboxStore[OUTBOX_CAPACITY];
static Outbox outbox(outboxStore, OUTBOX_CAPACITY);
static SemaphoreHandle_t outboxMutex;
static volatile bool outboxDirty = false;

static SemaphoreHandle_t netMutex;  // guards netCfg, netStatus, statusJson

struct NetStatus {
  char wifi[14];  // off, unconfigured, connecting, connected, no_tls_ca
  char ip[16];
  int32_t rssi;
  uint32_t syncOk;
  uint32_t syncFail;
  uint32_t lastOkMs;
  char lastErr[28];
  uint32_t pollMs;
  bool timeKnown;
};
static NetStatus netStatus;

// Status snapshot, pre-rendered by the timing loop for the net task.
static char statusJson[512];

struct NetCommand {
  char line[CMD_LINE_MAX];
};
static QueueHandle_t netCmdQueue;

static void pushEvent(const OutEvent& ev) {
  xSemaphoreTake(outboxMutex, portMAX_DELAY);
  outbox.push(ev);
  outboxDirty = true;
  xSemaphoreGive(outboxMutex);
}

static OutEvent blankEvent(OutType type) {
  OutEvent e;
  memset(&e, 0, sizeof(e));
  e.type = type;
  return e;
}

// ===========================================================================
// Serial output. Each message is rendered into a buffer and written whole.

static uint32_t txSeq = 0;
static bool diagMode = false;
static uint32_t overflowCount = 0;
static char outBuf[384];

enum class Origin : uint8_t { Serial, Net };
static Origin origin = Origin::Serial;  // source of the command being handled

static JsonWriter beginMsg(const char* type) {
  JsonWriter w(outBuf, sizeof(outBuf));
  w.beginObject();
  w.str("type", type);
  w.u32("seq", ++txSeq);
  return w;
}

static void endMsg(JsonWriter& w) {
  w.endObject();
  if (!w.ok()) return;  // never emit a truncated line
  Serial.write((const uint8_t*)w.c_str(), w.length());
  Serial.write('\n');
}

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
  if (replay) w.boolean("replay", true);
  endMsg(w);
}

static void queueLap(uint32_t lap, uint64_t t, uint64_t dur, bool replay) {
  OutEvent e = blankEvent(OutType::Lap);
  e.sid = timer.sessionId();
  e.lap = lap;
  e.t = t;
  e.us = dur;
  e.flag = replay ? 1 : 0;
  pushEvent(e);
}

static void finishHeat(const FinishInfo& f) {
  const char* why = finishReasonName(f.reason);
  JsonWriter w = beginMsg("finish");
  w.u32("sid", timer.sessionId());
  w.u32("laps", f.laps);
  w.u64("t", f.t);
  w.u64("us", f.totalUs);
  w.str("why", why);
  endMsg(w);
  OutEvent e = blankEvent(OutType::Finish);
  e.sid = timer.sessionId();
  e.lap = f.laps;
  e.t = f.t;
  e.us = f.totalUs;
  strncpy(e.code, why, sizeof(e.code) - 1);
  pushEvent(e);
  timer.stop();  // decided on the device, from the finishing crossing
}

static void queueWarn(const char* code, bool hasT, uint64_t t, bool hasMs, uint64_t ms) {
  OutEvent e = blankEvent(OutType::Warn);
  strncpy(e.code, code, sizeof(e.code) - 1);
  e.hasT = hasT;
  e.t = t;
  e.hasMs = hasMs;
  e.us = ms;
  pushEvent(e);
}

static void onTimerEvent(const Event& ev, void*) {
  switch (ev.type) {
    case EventType::Beam: {
      JsonWriter w = beginMsg("beam");
      w.u32("b", ev.blocked ? 1 : 0);
      w.u64("t", ev.t);
      endMsg(w);
      if (diagMode) {
        OutEvent e = blankEvent(OutType::Beam);
        e.flag = ev.blocked ? 1 : 0;
        e.t = ev.t;
        pushEvent(e);
      }
      break;
    }
    case EventType::FirstCrossing: {
      race.onStart(ev.t);
      JsonWriter w = beginMsg("first");
      w.u32("sid", timer.sessionId());
      w.u64("t", ev.t);
      endMsg(w);
      OutEvent e = blankEvent(OutType::First);
      e.sid = timer.sessionId();
      e.t = ev.t;
      pushEvent(e);
      break;
    }
    case EventType::Lap: {
      sendLap(ev.lap, ev.t, ev.value, false);
      queueLap(ev.lap, ev.t, ev.value, false);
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
      OutEvent e = blankEvent(OutType::Reject);
      e.sid = timer.sessionId();
      e.lap = ev.lap;
      e.t = ev.t;
      e.us = ev.value;
      pushEvent(e);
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
      queueWarn("beam_blocked", true, ev.t, true, ev.value / 1000);
      break;
    }
    case EventType::BlockedClear: {
      JsonWriter w = beginMsg("warn");
      w.str("code", "beam_restored");
      w.u64("t", ev.t);
      endMsg(w);
      queueWarn("beam_restored", true, ev.t, false, 0);
      break;
    }
    case EventType::StateChanged: {
      JsonWriter w = beginMsg("state");
      w.str("st", stateName(timer.state()));
      w.u32("sid", timer.sessionId());
      w.u32("laps", timer.lapCount());
      w.u64("t", ev.t);
      endMsg(w);
      OutEvent e = blankEvent(OutType::State);
      e.flag = (uint8_t)timer.state();
      e.sid = timer.sessionId();
      e.lap = timer.lapCount();
      e.t = ev.t;
      pushEvent(e);
      break;
    }
  }
}

static void sendHello() {
  JsonWriter w = beginMsg("hello");
  w.str("dev", DEVICE_NAME);
  w.str("fw", FW_VERSION);
  w.u32("proto", PROTOCOL_VERSION);
  w.u32("boot", bootId);
  w.str("board", BOARD_NAME);
  w.u32("res_us", 1);
  w.u32("hist", LapTimer::kHistory);
  w.u32("race", 1);  // device-side race completion supported
  w.u32("net", 1);   // net_* commands supported
  endMsg(w);
}

static void writeConfigFields(JsonWriter& w) {
  w.u32("blocked_level", settings.blockedLevel);
  w.boolean("pullup", settings.pullup != 0);
  w.u32("debounce_us", settings.debounceUs);
  w.u32("min_lap_ms", settings.minLapMs);
  w.u32("block_warn_ms", settings.blockWarnMs);
}

static void sendConfig() {
  JsonWriter w = beginMsg("cfg");
  writeConfigFields(w);
  endMsg(w);
}

static void writeStatusFields(JsonWriter& w) {
  const Counters& c = timer.counters();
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

static void sendStatus() {
  JsonWriter w = beginMsg("status");
  writeStatusFields(w);
  endMsg(w);
}

static void sendError(const char* code) {
  if (origin == Origin::Net) {
    OutEvent e = blankEvent(OutType::Err);
    strncpy(e.code, code, sizeof(e.code) - 1);
    pushEvent(e);
    return;
  }
  JsonWriter w = beginMsg("err");
  w.str("code", code);
  endMsg(w);
}

static void sendAck(uint32_t id, const char* cmd, bool ok, const char* err = nullptr) {
  if (origin == Origin::Net) {
    // Network commands are acknowledged through the outbox so the reply is
    // delivered (and deduplicated) like every other event.
    OutEvent e = blankEvent(OutType::Ack);
    e.id = id;
    e.flag = ok ? 1 : 0;
    strncpy(e.code, cmd, sizeof(e.code) - 1);
    if (err) strncpy(e.err, err, sizeof(e.err) - 1);
    pushEvent(e);
    return;
  }
  JsonWriter w = beginMsg("ack");
  w.u32("id", id);
  w.str("cmd", cmd);
  w.boolean("ok", ok);
  if (err) w.str("err", err);
  endMsg(w);
}

static void sendNetStatus() {
  NetStatus s;
  NetSettings n;
  xSemaphoreTake(netMutex, portMAX_DELAY);
  s = netStatus;
  n = netCfg;
  xSemaphoreGive(netMutex);
  uint16_t pending, dropped;
  xSemaphoreTake(outboxMutex, portMAX_DELAY);
  pending = outbox.size();
  dropped = (uint16_t)outbox.dropped();
  xSemaphoreGive(outboxMutex);

  JsonWriter w = beginMsg("net");
  w.boolean("on", n.on);
  w.str("wifi", s.wifi);
  w.str("ssid", n.ssid);
  w.str("ip", s.ip);
  w.i32("rssi", s.rssi);
  w.str("url", n.url);
  w.str("dev", n.dev);
  w.boolean("key_set", n.key[0] != '\0');  // the key and password are never echoed
  w.boolean("pass_set", n.pass[0] != '\0');
  w.boolean("tls_ca", HAVE_ROOT_CA != 0);
  w.u32("pending", pending);
  w.u32("dropped", dropped);
  w.u32("ok", s.syncOk);
  w.u32("fail", s.syncFail);
  if (s.lastOkMs) w.u32("since_ok_ms", millis() - s.lastOkMs);
  w.str("err", s.lastErr);
  w.u32("poll_ms", s.pollMs);
  w.boolean("time", s.timeKnown);
  endMsg(w);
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
// Commands (USB serial and network share this handler)

static bool sessionActive() {
  return timer.state() == SessionState::Armed || timer.state() == SessionState::Running;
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
  sendConfig();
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
    if (origin == Origin::Net) {
      OutEvent e = blankEvent(OutType::Err);
      strncpy(e.code, "history_lost", sizeof(e.code) - 1);
      e.hasT = 1;  // marks from/oldest as present
      e.lap = from;
      e.id = oldest;
      pushEvent(e);
    } else {
      JsonWriter w = beginMsg("err");
      w.str("code", "history_lost");
      w.u32("from", from);
      w.u32("oldest", oldest);
      endMsg(w);
    }
    from = oldest;
  }
  uint64_t t, dur;
  for (uint32_t lap = from; lap <= timer.lapCount(); lap++) {
    if (!timer.lapRecord(lap, t, dur)) continue;
    if (origin == Origin::Net) queueLap(lap, t, dur, true);
    else sendLap(lap, t, dur, true);
  }
  sendAck(id, cmd, true);
}

// net_config: any subset of ssid, pass, url, dev, key, on. Values are stored
// in NVS. Strings cannot contain '"' or '\' (the command parser does not
// support escapes). Only accepted over USB serial.
static void handleNetConfig(const char* line, uint32_t id, const char* cmd) {
  if (origin == Origin::Net) {
    sendAck(id, cmd, false, "forbidden");
    return;
  }
  NetSettings next;
  xSemaphoreTake(netMutex, portMAX_DELAY);
  next = netCfg;
  xSemaphoreGive(netMutex);
  char tmp[sizeof(next.url)];
  bool bad = false;
  bool b;
  if (strstr(line, "\"ssid\"")) {
    if (jsonGetString(line, "ssid", tmp, sizeof(next.ssid)) && tmp[0]) strcpy(next.ssid, tmp); else bad = true;
  }
  if (strstr(line, "\"pass\"")) {
    if (jsonGetString(line, "pass", tmp, sizeof(next.pass))) strcpy(next.pass, tmp); else bad = true;
  }
  if (strstr(line, "\"url\"")) {
    if (jsonGetString(line, "url", tmp, sizeof(next.url)) &&
        (strncmp(tmp, "http://", 7) == 0 || strncmp(tmp, "https://", 8) == 0)) {
      size_t n = strlen(tmp);
      while (n > 0 && tmp[n - 1] == '/') tmp[--n] = '\0';  // base URL without trailing '/'
      strcpy(next.url, tmp);
    } else {
      bad = true;
    }
  }
  if (strstr(line, "\"dev\"")) {
    if (jsonGetString(line, "dev", tmp, sizeof(next.dev)) && tmp[0]) strcpy(next.dev, tmp); else bad = true;
  }
  if (strstr(line, "\"key\"")) {
    if (jsonGetString(line, "key", tmp, sizeof(next.key)) && strlen(tmp) >= 16) strcpy(next.key, tmp); else bad = true;
  }
  if (jsonGetBool(line, "on", b)) next.on = b;
  if (bad) {
    sendAck(id, cmd, false, "bad_value");
    return;
  }
  saveNetSettings(next);
  xSemaphoreTake(netMutex, portMAX_DELAY);
  netCfg = next;
  netCfgVersion++;
  xSemaphoreGive(netMutex);
  sendAck(id, cmd, true);
  sendNetStatus();
}

static void handleNetClear(uint32_t id, const char* cmd) {
  if (origin == Origin::Net) {
    sendAck(id, cmd, false, "forbidden");
    return;
  }
  NetSettings empty;
  memset(&empty, 0, sizeof(empty));
  saveNetSettings(empty);
  xSemaphoreTake(netMutex, portMAX_DELAY);
  netCfg = empty;
  netCfgVersion++;
  xSemaphoreGive(netMutex);
  sendAck(id, cmd, true);
  sendNetStatus();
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
    if (origin == Origin::Serial) {
      sendHello();
      sendConfig();
      sendStatus();
    }
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "ping") == 0) {
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "status") == 0) {
    if (origin == Origin::Serial) sendStatus();
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "start") == 0) {
    handleStart(line, id, cmd);
  } else if (strcmp(cmd, "stop") == 0) {
    bool ok = timer.stop();
    sendAck(id, cmd, ok, ok ? nullptr : "bad_state");
  } else if (strcmp(cmd, "reset") == 0) {
    timer.reset();
    race.clear();
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "get_config") == 0) {
    if (origin == Origin::Serial) sendConfig();
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "set_config") == 0) {
    handleSetConfig(line, id, cmd);
  } else if (strcmp(cmd, "diag") == 0) {
    bool on;
    if (!jsonGetBool(line, "on", on)) {
      sendAck(id, cmd, false, "bad_value");
    } else {
      diagMode = on;
      sendAck(id, cmd, true);
      if (on && origin == Origin::Serial) sendStatus();
    }
  } else if (strcmp(cmd, "clear_counters") == 0) {
    timer.clearCounters();
    overflowCount = 0;
    sendAck(id, cmd, true);
    if (origin == Origin::Serial) sendStatus();
  } else if (strcmp(cmd, "sync") == 0) {
    handleSync(line, id, cmd);
  } else if (strcmp(cmd, "net_config") == 0) {
    handleNetConfig(line, id, cmd);
  } else if (strcmp(cmd, "net_status") == 0) {
    if (origin == Origin::Serial) sendNetStatus();
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "net_clear") == 0) {
    handleNetClear(id, cmd);
  } else {
    sendAck(id, cmd, false, "unknown_cmd");
  }
}

static char lineBuf[CMD_LINE_MAX];
static uint16_t lineLen = 0;
static bool discardingLine = false;

static void readSerial() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\n') {
      if (discardingLine) {
        discardingLine = false;
        sendError("line_too_long");
      } else if (lineLen > 0) {
        lineBuf[lineLen] = '\0';
        origin = Origin::Serial;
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

static void runNetCommands() {
  NetCommand nc;
  while (xQueueReceive(netCmdQueue, &nc, 0) == pdTRUE) {
    origin = Origin::Net;
    handleLine(nc.line);
    origin = Origin::Serial;
  }
}

static void updateStatusSnapshot() {
  char buf[sizeof(statusJson)];
  JsonWriter w(buf, sizeof(buf));
  w.beginObject();
  writeStatusFields(w);
  w.endObject();
  if (!w.ok()) return;
  xSemaphoreTake(netMutex, portMAX_DELAY);
  memcpy(statusJson, buf, w.length() + 1);
  xSemaphoreGive(netMutex);
}

// ===========================================================================
// Network task (core 0)

static char syncBody[SYNC_BODY_MAX];
static char respBody[SYNC_RESPONSE_MAX + 1];
static uint8_t outboxImage[5 + OUTBOX_CAPACITY * sizeof(OutEvent)];

static void setNetError(const char* err) {
  xSemaphoreTake(netMutex, portMAX_DELAY);
  strncpy(netStatus.lastErr, err, sizeof(netStatus.lastErr) - 1);
  netStatus.lastErr[sizeof(netStatus.lastErr) - 1] = '\0';
  xSemaphoreGive(netMutex);
}

static void setWifiState(const char* s) {
  xSemaphoreTake(netMutex, portMAX_DELAY);
  strncpy(netStatus.wifi, s, sizeof(netStatus.wifi) - 1);
  netStatus.wifi[sizeof(netStatus.wifi) - 1] = '\0';
  if (WiFi.status() == WL_CONNECTED) {
    strncpy(netStatus.ip, WiFi.localIP().toString().c_str(), sizeof(netStatus.ip) - 1);
    netStatus.rssi = WiFi.RSSI();
  } else {
    netStatus.ip[0] = '\0';
    netStatus.rssi = 0;
  }
  xSemaphoreGive(netMutex);
}

// Server clock offset learnt from responses; used to sign requests even when
// the network has no NTP access (e.g. a closed trackside LAN).
static bool serverTimeKnown = false;
static int64_t serverOffsetS = 0;

static uint32_t unixNow() {
  if (serverTimeKnown) return (uint32_t)((int64_t)(millis() / 1000) + serverOffsetS);
  time_t t = time(nullptr);
  return t > 1600000000 ? (uint32_t)t : 0;
}

static void adoptServerTime(uint32_t t) {
  if (t < 1600000000UL) return;
  serverOffsetS = (int64_t)t - (int64_t)(millis() / 1000);
  serverTimeKnown = true;
}

static void persistOutboxIfDue(uint32_t& lastPersistMs) {
  if (!outboxDirty || millis() - lastPersistMs < OUTBOX_PERSIST_MS) return;
  lastPersistMs = millis();
  size_t n;
  xSemaphoreTake(outboxMutex, portMAX_DELAY);
  n = outbox.writeImage(outboxImage, sizeof(outboxImage));
  outboxDirty = false;
  xSemaphoreGive(outboxMutex);
  xSemaphoreTake(nvsMutex, portMAX_DELAY);
  prefs.begin("rbout", false);
  prefs.putBytes("img", outboxImage, n);
  prefs.end();
  xSemaphoreGive(nvsMutex);
}

static void restoreOutbox() {
  xSemaphoreTake(nvsMutex, portMAX_DELAY);
  prefs.begin("rbout", true);
  size_t n = prefs.getBytesLength("img");
  if (n > 0 && n <= sizeof(outboxImage)) n = prefs.getBytes("img", outboxImage, n);
  else n = 0;
  prefs.end();
  xSemaphoreGive(nvsMutex);
  if (n > 0) outbox.readImage(outboxImage, n);  // undelivered events from before the reboot
}

// One signed POST: status + up to SYNC_MAX_EVENTS outbox events out; ack and
// commands back. Returns true when the server accepted the request.
static bool doSync(const NetSettings& n, uint32_t& lastCseq, uint32_t& epoch, uint32_t& pollMs, bool& clockSkew) {
  clockSkew = false;
  // ---- build body
  JsonWriter w(syncBody, sizeof(syncBody));
  w.beginObject();
  w.u32("proto", PROTOCOL_VERSION);
  w.str("dev", n.dev);
  w.str("fw", FW_VERSION);
  w.str("board", BOARD_NAME);
  w.u32("boot", bootId);
  w.u32("res_us", 1);
  w.u32("hist", LapTimer::kHistory);
  w.u32("epoch", epoch);
  w.u32("cmd_done", lastCseq);
  w.i32("rssi", WiFi.RSSI());
  xSemaphoreTake(netMutex, portMAX_DELAY);
  w.rawMember("status", statusJson[0] ? statusJson : "{}");  // snapshot rendered by loop()
  xSemaphoreGive(netMutex);
  w.beginObject("cfg");
  writeConfigFields(w);
  w.endObject();

  uint16_t batch;
  xSemaphoreTake(outboxMutex, portMAX_DELAY);
  w.u32("dropped", outbox.dropped());
  batch = outbox.batchSize(SYNC_MAX_EVENTS);
  w.beginArray("events");
  for (uint16_t i = 0; i < batch; i++) {
    encodeEvent(w, outbox.at(i));
  }
  xSemaphoreGive(outboxMutex);
  w.endArray();
  w.endObject();
  if (!w.ok()) {
    setNetError("body_overflow");
    return false;
  }

  // ---- sign and send
  uint32_t ts = unixNow();
  char sig[65];
  signRequest(n.key, "POST", SYNC_PATH, ts, w.c_str(), w.length(), sig);
  char tsText[12];
  snprintf(tsText, sizeof(tsText), "%lu", (unsigned long)ts);

  static WiFiClient plainClient;
  static WiFiClientSecure secureClient;
  static HTTPClient http;
  bool https = strncmp(n.url, "https://", 8) == 0;
#if HAVE_ROOT_CA
  if (https) secureClient.setCACert(ROOT_CA_PEM);
#else
  if (https) {
    // Never fall back to an unverified TLS connection.
    setNetError("tls_ca_missing");
    return false;
  }
#endif
  String url = String(n.url) + SYNC_PATH;
  http.setReuse(true);
  http.setConnectTimeout(HTTP_CONNECT_TIMEOUT_MS);
  http.setTimeout(HTTP_TIMEOUT_MS);
  static const char* collect[] = {"X-RB-Signature"};
  bool began = https ? http.begin(secureClient, url) : http.begin(plainClient, url);
  if (!began) {
    setNetError("bad_url");
    return false;
  }
  http.collectHeaders(collect, 1);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-RB-Device", n.dev);
  http.addHeader("X-RB-Timestamp", tsText);
  http.addHeader("X-RB-Signature", sig);
  int code = http.POST((uint8_t*)w.c_str(), w.length());
  if (code <= 0) {
    setNetError(HTTPClient::errorToString(code).c_str());
    http.end();
    return false;
  }
  int len = http.getSize();
  if (len > SYNC_RESPONSE_MAX) {
    setNetError("response_too_large");
    http.end();
    return false;
  }
  String resp = http.getString();
  String respSig = http.header("X-RB-Signature");
  http.end();
  if (resp.length() > SYNC_RESPONSE_MAX) {
    setNetError("response_too_large");
    return false;
  }
  memcpy(respBody, resp.c_str(), resp.length() + 1);
  size_t respLen = resp.length();

  char* cursor = respBody;
  char headerCopy[200];

  if (code != 200) {
    // Error bodies are unauthenticated; only the server time is used, and
    // only to fix our clock for the next signature.
    char* first = nextLine(cursor);
    SyncHeader h;
    if (first && parseSyncHeader(first, h) && !h.ok) {
      if (strcmp(h.error, "clock_skew") == 0) {
        adoptServerTime(h.time);
        clockSkew = true;
      }
      char e[48];
      snprintf(e, sizeof(e), "http_%d_%s", code, h.error);
      setNetError(e);
    } else {
      char e[16];
      snprintf(e, sizeof(e), "http_%d", code);
      setNetError(e);
    }
    return false;
  }

  // ---- verify the response signature before trusting anything in it
  char expect[65];
  signResponse(n.key, sig, respBody, respLen, expect);
  if (!equalConstantTime(expect, respSig.c_str())) {
    setNetError("bad_response_sig");
    return false;
  }

  char* first = nextLine(cursor);
  SyncHeader h;
  if (!first) {
    setNetError("empty_response");
    return false;
  }
  strncpy(headerCopy, first, sizeof(headerCopy) - 1);
  headerCopy[sizeof(headerCopy) - 1] = '\0';
  if (!parseSyncHeader(headerCopy, h) || !h.ok) {
    setNetError("bad_response");
    return false;
  }
  adoptServerTime(h.time);
  if (h.epoch != epoch) {
    // Backend restarted with a new command numbering: forget ours.
    epoch = h.epoch;
    lastCseq = 0;
  }
  if (h.pollMs) {
    pollMs = h.pollMs < POLL_MS_MIN ? POLL_MS_MIN : (h.pollMs > POLL_MS_MAX ? POLL_MS_MAX : h.pollMs);
  }
  if (h.hasAck) {
    xSemaphoreTake(outboxMutex, portMAX_DELAY);
    if (outbox.ack(h.ackBoot, h.ackEid) > 0) outboxDirty = true;
    xSemaphoreGive(outboxMutex);
  }

  // ---- remaining lines are commands, in serial-protocol form, with "id"
  // set to the backend's command sequence number (cseq).
  char* cmdLine;
  while ((cmdLine = nextLine(cursor)) != nullptr) {
    uint32_t cseq = 0;
    if (!jsonGetUint(cmdLine, "id", cseq) || cseq <= lastCseq) continue;  // already run
    if (strlen(cmdLine) >= CMD_LINE_MAX) {
      lastCseq = cseq;
      continue;
    }
    NetCommand nc;
    strcpy(nc.line, cmdLine);
    if (xQueueSend(netCmdQueue, &nc, pdMS_TO_TICKS(50)) != pdTRUE) break;  // retried next sync
    lastCseq = cseq;
  }
  return true;
}

static void netTask(void*) {
  Backoff backoff(BACKOFF_BASE_MS, BACKOFF_MAX_MS);
  uint32_t seenVersion = 0xFFFFFFFFUL;
  uint32_t wifiBeganMs = 0;
  bool wifiBegun = false;
  uint32_t lastSyncMs = 0;
  uint32_t retryAtMs = 0;
  uint32_t lastPersistMs = 0;
  uint32_t lastCseq = 0;
  uint32_t epoch = 0;
  uint32_t pollMs = POLL_MS_DEFAULT;
  NetSettings n;

  for (;;) {
    persistOutboxIfDue(lastPersistMs);

    uint32_t version;
    xSemaphoreTake(netMutex, portMAX_DELAY);
    version = netCfgVersion;
    if (version != seenVersion) n = netCfg;
    xSemaphoreGive(netMutex);

    if (version != seenVersion) {
      seenVersion = version;
      if (wifiBegun) WiFi.disconnect(true);
      wifiBegun = false;
      backoff.reset();
      retryAtMs = 0;
    }

    bool configured = n.ssid[0] && n.url[0] && n.dev[0] && n.key[0];
    if (!n.on || !configured) {
      setWifiState(n.on ? "unconfigured" : "off");
      vTaskDelay(pdMS_TO_TICKS(250));
      continue;
    }

    if (!wifiBegun) {
      WiFi.mode(WIFI_STA);
      WiFi.setSleep(false);  // lower, steadier latency; the board is mains/USB powered
      WiFi.setAutoReconnect(true);
      WiFi.begin(n.ssid, n.pass);
      configTime(0, 0, "pool.ntp.org", "time.google.com");
      wifiBegun = true;
      wifiBeganMs = millis();
    }

    if (WiFi.status() != WL_CONNECTED) {
      setWifiState("connecting");
      if (millis() - wifiBeganMs > WIFI_CONNECT_TIMEOUT_MS) {
        // Restart the association; the driver's auto-reconnect can stall.
        WiFi.disconnect(true);
        vTaskDelay(pdMS_TO_TICKS(backoff.next(esp_random())));
        wifiBegun = false;
      } else {
        vTaskDelay(pdMS_TO_TICKS(100));
      }
      continue;
    }
    setWifiState("connected");

    uint32_t now = millis();
    bool pending;
    xSemaphoreTake(outboxMutex, portMAX_DELAY);
    pending = !outbox.empty();
    xSemaphoreGive(outboxMutex);
    bool due = (now - lastSyncMs >= pollMs) || (pending && now - lastSyncMs >= EVENT_FLUSH_MS);
    if (!due || (int32_t)(now - retryAtMs) < 0) {
      vTaskDelay(pdMS_TO_TICKS(10));
      continue;
    }

    lastSyncMs = now;
    bool clockSkew = false;
    bool ok = doSync(n, lastCseq, epoch, pollMs, clockSkew);
    xSemaphoreTake(netMutex, portMAX_DELAY);
    if (ok) {
      netStatus.syncOk++;
      netStatus.lastOkMs = millis();
      netStatus.lastErr[0] = '\0';
    } else {
      netStatus.syncFail++;
    }
    netStatus.pollMs = pollMs;
    netStatus.timeKnown = serverTimeKnown || time(nullptr) > 1600000000;
    xSemaphoreGive(netMutex);

    if (ok) {
      backoff.reset();
      retryAtMs = 0;
    } else if (clockSkew && backoff.attempts() < 2) {
      backoff.next(0);
      retryAtMs = millis() + 100;  // re-sign at once with the corrected clock
    } else {
      retryAtMs = millis() + backoff.next(esp_random());
    }
  }
}

// ===========================================================================

static uint32_t lastHeartbeatMs = 0;
static uint32_t lastDiagMs = 0;
static uint32_t lastSnapshotMs = 0;

void setup() {
  Serial.setRxBufferSize(1024);
  Serial.begin(115200);

  nvsMutex = xSemaphoreCreateMutex();
  netMutex = xSemaphoreCreateMutex();
  outboxMutex = xSemaphoreCreateMutex();
  netCmdQueue = xQueueCreate(NET_CMD_QUEUE_LEN, sizeof(NetCommand));

  bumpBootCounter();
  loadSettings();
  loadNetSettings();
  restoreOutbox();          // events from earlier boots keep their (boot, eid)
  outbox.setBoot(bootId);   // new events use this boot
  memset(&netStatus, 0, sizeof(netStatus));
  strcpy(netStatus.wifi, "off");
  netStatus.pollMs = POLL_MS_DEFAULT;

  timer.setSink(onTimerEvent, nullptr);
  applySensorSettings();
  sendHello();
  sendConfig();
  updateStatusSnapshot();

  xTaskCreatePinnedToCore(netTask, "net", NET_TASK_STACK, nullptr, 1, nullptr, NET_TASK_CORE);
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
    queueWarn("edge_overflow", false, 0, false, 0);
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
  runNetCommands();

  uint32_t ms = millis();
  if (ms - lastHeartbeatMs >= HEARTBEAT_INTERVAL_MS) {
    lastHeartbeatMs = ms;
    sendHeartbeat();
  }
  if (diagMode && ms - lastDiagMs >= DIAG_INTERVAL_MS) {
    lastDiagMs = ms;
    sendStatus();
  }
  if (ms - lastSnapshotMs >= 100) {
    lastSnapshotMs = ms;
    updateStatusSnapshot();
  }
}
