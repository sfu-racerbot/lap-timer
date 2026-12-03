// SFU Racerbot lap timer firmware (ELEGOO UNO R3 / ATmega328P).
//
// The sensor ISR only timestamps edges into a ring buffer. Everything else —
// debouncing, lap logic, serial I/O — runs in loop(). Protocol: newline-
// delimited JSON at 115200 baud, documented in docs/SERIAL_PROTOCOL.md.

#include <Arduino.h>
#include <EEPROM.h>
#include <string.h>

#include "CommandParser.h"
#include "FirmwareConfig.h"
#include "LapCore.h"

using namespace lapcore;

// ---------------------------------------------------------------------------
// Persistent settings

struct Settings {
  uint8_t blockedLevel;
  uint8_t pullup;
  uint32_t debounceUs;
  uint32_t minLapMs;
  uint32_t blockWarnMs;
};

struct StoredSettings {
  uint16_t magic;
  uint8_t version;
  Settings s;
  uint8_t checksum;
};

static const uint16_t kSettingsMagic = 0x5242;  // "RB"
static const uint8_t kSettingsVersion = 1;
static const int kSettingsAddr = 0;
static const int kBootCounterAddr = 64;

static Settings settings;
static uint32_t bootId;

static uint8_t checksum(const Settings& s) {
  const uint8_t* p = (const uint8_t*)&s;
  uint8_t sum = 0xA5;
  for (size_t i = 0; i < sizeof(s); i++) sum = (uint8_t)((sum << 1 | sum >> 7) ^ p[i]);
  return sum;
}

static void defaultSettings(Settings& s) {
  s.blockedLevel = DEFAULT_BLOCKED_LEVEL;
  s.pullup = DEFAULT_PULLUP;
  s.debounceUs = DEFAULT_DEBOUNCE_US;
  s.minLapMs = DEFAULT_MIN_LAP_MS;
  s.blockWarnMs = DEFAULT_BLOCK_WARN_MS;
}

static void loadSettings() {
  StoredSettings st;
  EEPROM.get(kSettingsAddr, st);
  if (st.magic == kSettingsMagic && st.version == kSettingsVersion && st.checksum == checksum(st.s)) {
    settings = st.s;
  } else {
    defaultSettings(settings);
  }
}

static void saveSettings() {
  StoredSettings st;
  st.magic = kSettingsMagic;
  st.version = kSettingsVersion;
  st.s = settings;
  st.checksum = checksum(settings);
  EEPROM.put(kSettingsAddr, st);  // put() only rewrites bytes that changed
}

// Boot counter: lets the dashboard detect an Arduino reset (including the
// auto-reset that happens when the serial port is opened).
static void bumpBootCounter() {
  uint32_t n;
  EEPROM.get(kBootCounterAddr, n);
  if (n == 0xFFFFFFFFUL) n = 0;  // erased EEPROM
  n++;
  EEPROM.put(kBootCounterAddr, n);
  bootId = n;
}

// ---------------------------------------------------------------------------
// Sensor ISR: timestamp + level into a ring buffer, nothing else.

struct EdgeRecord {
  uint32_t t;
  uint8_t level;
};

static volatile EdgeRecord edgeRing[EDGE_RING_SIZE];
static volatile uint8_t edgeHead = 0;
static volatile uint8_t edgeTail = 0;
static volatile bool edgeOverflow = false;

static inline uint8_t readRaw() { return (PIND & _BV(PD2)) ? 1 : 0; }

static void sensorIsr() {
  uint8_t level = readRaw();
  uint32_t t = micros();
  uint8_t next = (uint8_t)((edgeHead + 1) & (EDGE_RING_SIZE - 1));
  if (next == edgeTail) {
    edgeOverflow = true;
    return;
  }
  edgeRing[edgeHead].t = t;
  edgeRing[edgeHead].level = level;
  edgeHead = next;
}

static bool popEdge(EdgeRecord& out) {
  bool ok = false;
  noInterrupts();
  if (edgeTail != edgeHead) {
    out.t = edgeRing[edgeTail].t;
    out.level = edgeRing[edgeTail].level;
    edgeTail = (uint8_t)((edgeTail + 1) & (EDGE_RING_SIZE - 1));
    ok = true;
  }
  interrupts();
  return ok;
}

// ---------------------------------------------------------------------------
// JSON output helpers (write straight to Serial; no buffers, no heap)

static uint32_t txSeq = 0;
static bool diagMode = false;
static uint32_t overflowCount = 0;

static void printU64(uint64_t v) {
  if (v <= 0xFFFFFFFFULL) {
    Serial.print((uint32_t)v);
    return;
  }
  char buf[21];
  char* p = buf + sizeof(buf) - 1;
  *p = '\0';
  do {
    *--p = (char)('0' + (uint8_t)(v % 10));
    v /= 10;
  } while (v);
  Serial.print(p);
}

static void jBegin(const __FlashStringHelper* type) {
  Serial.print(F("{\"type\":\""));
  Serial.print(type);
  Serial.print(F("\",\"seq\":"));
  Serial.print(++txSeq);
}
static void jKey(const __FlashStringHelper* key) {
  Serial.print(F(",\""));
  Serial.print(key);
  Serial.print(F("\":"));
}
static void jU32(const __FlashStringHelper* key, uint32_t v) {
  jKey(key);
  Serial.print(v);
}
static void jU64(const __FlashStringHelper* key, uint64_t v) {
  jKey(key);
  printU64(v);
}
static void jBool(const __FlashStringHelper* key, bool v) {
  jKey(key);
  Serial.print(v ? F("true") : F("false"));
}
static void jStr(const __FlashStringHelper* key, const char* v) {
  jKey(key);
  Serial.print('"');
  Serial.print(v);
  Serial.print('"');
}
static void jStrF(const __FlashStringHelper* key, const __FlashStringHelper* v) {
  jKey(key);
  Serial.print('"');
  Serial.print(v);
  Serial.print('"');
}
static void jEnd() { Serial.print(F("}\n")); }

// ---------------------------------------------------------------------------
// Timer and event output

static LapTimer timer;
static uint32_t noiseWindowStartMs = 0;
static uint8_t noiseInWindow = 0;

static void sendLap(uint32_t lap, uint64_t t, uint64_t dur, bool replay) {
  jBegin(F("lap"));
  jU32(F("sid"), timer.sessionId());
  jU32(F("lap"), lap);
  jU64(F("t"), t);
  jU64(F("us"), dur);
  if (replay) jBool(F("replay"), true);
  jEnd();
}

static void onTimerEvent(const Event& ev, void*) {
  switch (ev.type) {
    case EventType::Beam:
      jBegin(F("beam"));
      jU32(F("b"), ev.blocked ? 1 : 0);
      jU64(F("t"), ev.t);
      jEnd();
      break;
    case EventType::FirstCrossing:
      jBegin(F("first"));
      jU32(F("sid"), timer.sessionId());
      jU64(F("t"), ev.t);
      jEnd();
      break;
    case EventType::Lap:
      sendLap(ev.lap, ev.t, ev.value, false);
      break;
    case EventType::Rejected:
      jBegin(F("reject"));
      jU32(F("sid"), timer.sessionId());
      jU32(F("lap"), ev.lap);
      jU64(F("t"), ev.t);
      jU64(F("us"), ev.value);
      jStrF(F("why"), F("min_lap"));
      jEnd();
      break;
    case EventType::Noise: {
      if (!diagMode) break;
      uint32_t ms = millis();
      if (ms - noiseWindowStartMs >= 1000) {
        noiseWindowStartMs = ms;
        noiseInWindow = 0;
      }
      if (noiseInWindow >= DIAG_NOISE_EVENTS_PER_S) break;
      noiseInWindow++;
      jBegin(F("noise"));
      jU32(F("b"), ev.blocked ? 1 : 0);
      jU64(F("t"), ev.t);
      jU64(F("us"), ev.value);
      jEnd();
      break;
    }
    case EventType::BlockedWarn:
      jBegin(F("warn"));
      jStrF(F("code"), F("beam_blocked"));
      jU64(F("t"), ev.t);
      jU32(F("ms"), (uint32_t)(ev.value / 1000));
      jEnd();
      break;
    case EventType::BlockedClear:
      jBegin(F("warn"));
      jStrF(F("code"), F("beam_restored"));
      jU64(F("t"), ev.t);
      jEnd();
      break;
    case EventType::StateChanged:
      jBegin(F("state"));
      jStr(F("st"), stateName(timer.state()));
      jU32(F("sid"), timer.sessionId());
      jU32(F("laps"), timer.lapCount());
      jU64(F("t"), ev.t);
      jEnd();
      break;
  }
}

static void sendHello() {
  jBegin(F("hello"));
  jStrF(F("dev"), F(DEVICE_NAME));
  jStrF(F("fw"), F(FW_VERSION));
  jU32(F("proto"), PROTOCOL_VERSION);
  jU32(F("boot"), bootId);
  jStrF(F("board"), F("uno"));
  jU32(F("res_us"), 4);  // micros() resolution at 16 MHz
  jU32(F("hist"), LapTimer::kHistory);
  jEnd();
}

static void sendConfig() {
  jBegin(F("cfg"));
  jU32(F("blocked_level"), settings.blockedLevel);
  jBool(F("pullup"), settings.pullup != 0);
  jU32(F("debounce_us"), settings.debounceUs);
  jU32(F("min_lap_ms"), settings.minLapMs);
  jU32(F("block_warn_ms"), settings.blockWarnMs);
  jEnd();
}

static void sendHeartbeat() {
  jBegin(F("hb"));
  jU64(F("up"), timer.now());
  jStr(F("st"), stateName(timer.state()));
  jU32(F("sid"), timer.sessionId());
  jU32(F("laps"), timer.lapCount());
  jU32(F("beam"), timer.beamBlocked() ? 1 : 0);
  jU32(F("raw"), readRaw());
  jBool(F("warn"), timer.blockWarning());
  jBool(F("diag"), diagMode);
  jEnd();
}

static void sendStatus() {
  const Counters& c = timer.counters();
  jBegin(F("status"));
  jU64(F("up"), timer.now());
  jStr(F("st"), stateName(timer.state()));
  jU32(F("sid"), timer.sessionId());
  jU32(F("laps"), timer.lapCount());
  if (timer.state() == SessionState::Running || timer.state() == SessionState::Stopped) {
    jU64(F("start"), timer.startTime());
  }
  jU32(F("raw"), readRaw());
  jU32(F("beam"), timer.beamBlocked() ? 1 : 0);
  jBool(F("warn"), timer.blockWarning());
  jU32(F("edges"), c.edges);
  jU32(F("det"), c.detected);
  jU32(F("acc"), c.accepted);
  jU32(F("rej"), c.rejected);
  jU32(F("noise"), c.noise);
  jU32(F("ovf"), overflowCount);
  if (timer.hasCrossing()) jU64(F("since_us"), timer.now() - timer.lastCrossingTime());
  jBool(F("diag"), diagMode);
  jEnd();
}

static void sendError(const __FlashStringHelper* code) {
  jBegin(F("err"));
  jStrF(F("code"), code);
  jEnd();
}

static void sendAck(uint32_t id, const char* cmd, bool ok, const __FlashStringHelper* err = nullptr) {
  jBegin(F("ack"));
  jU32(F("id"), id);
  jStr(F("cmd"), cmd);
  jBool(F("ok"), ok);
  if (err) jStrF(F("err"), err);
  jEnd();
}

// ---------------------------------------------------------------------------
// Sensor configuration

static void applySensorSettings() {
  detachInterrupt(digitalPinToInterrupt(SENSOR_PIN));
  pinMode(SENSOR_PIN, settings.pullup ? INPUT_PULLUP : INPUT);
  delayMicroseconds(50);  // let the input settle after changing the pull-up
  noInterrupts();
  edgeHead = edgeTail = 0;
  edgeOverflow = false;
  interrupts();

  Config cfg;
  cfg.blockedLevel = settings.blockedLevel;
  cfg.debounceUs = settings.debounceUs;
  cfg.minLapUs = settings.minLapMs * 1000UL;
  cfg.blockWarnUs = settings.blockWarnMs * 1000UL;
  timer.configure(cfg, readRaw(), micros());

  EIFR = _BV(INTF0);  // discard any edge latched while reconfiguring
  attachInterrupt(digitalPinToInterrupt(SENSOR_PIN), sensorIsr, CHANGE);
}

// ---------------------------------------------------------------------------
// Commands

static bool sessionActive() {
  return timer.state() == SessionState::Armed || timer.state() == SessionState::Running;
}

static void handleSetConfig(const char* line, uint32_t id, const char* cmd) {
  if (sessionActive()) {
    sendAck(id, cmd, false, F("busy"));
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
  if (bad) {
    sendAck(id, cmd, false, F("bad_value"));
    return;
  }
  settings = next;
  saveSettings();
  applySensorSettings();
  sendConfig();
  sendAck(id, cmd, true);
}

static void handleSync(const char* line, uint32_t id, const char* cmd) {
  uint32_t sid = 0, from = 1;
  jsonGetUint(line, "sid", sid);
  jsonGetUint(line, "from", from);
  if (timer.state() == SessionState::Idle || sid != timer.sessionId()) {
    sendAck(id, cmd, false, F("sid_mismatch"));
    return;
  }
  if (from < 1) from = 1;
  uint32_t oldest = timer.oldestAvailableLap();
  if (from < oldest) {
    jBegin(F("err"));
    jStrF(F("code"), F("history_lost"));
    jU32(F("from"), from);
    jU32(F("oldest"), oldest);
    jEnd();
    from = oldest;
  }
  uint64_t t, dur;
  for (uint32_t lap = from; lap <= timer.lapCount(); lap++) {
    if (timer.lapRecord(lap, t, dur)) sendLap(lap, t, dur, true);
  }
  sendAck(id, cmd, true);
}

static void handleLine(char* line) {
  if (!jsonLooksValid(line)) {
    sendError(F("bad_json"));
    return;
  }
  char cmd[16];
  if (!jsonGetString(line, "cmd", cmd, sizeof(cmd))) {
    sendError(F("missing_cmd"));
    return;
  }
  uint32_t id = 0;
  jsonGetUint(line, "id", id);

  if (strcmp(cmd, "hello") == 0) {
    sendHello();
    sendConfig();
    sendStatus();
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "ping") == 0) {
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "status") == 0) {
    sendStatus();
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "start") == 0) {
    uint32_t sid = 0;
    if (!jsonGetUint(line, "sid", sid) || sid == 0) {
      sendAck(id, cmd, false, F("bad_value"));
    } else if (!timer.start(sid)) {
      sendAck(id, cmd, false, F("busy"));
    } else {
      sendAck(id, cmd, true);
    }
  } else if (strcmp(cmd, "stop") == 0) {
    bool ok = timer.stop();
    sendAck(id, cmd, ok, ok ? nullptr : F("bad_state"));
  } else if (strcmp(cmd, "reset") == 0) {
    timer.reset();
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "get_config") == 0) {
    sendConfig();
    sendAck(id, cmd, true);
  } else if (strcmp(cmd, "set_config") == 0) {
    handleSetConfig(line, id, cmd);
  } else if (strcmp(cmd, "diag") == 0) {
    bool on;
    if (!jsonGetBool(line, "on", on)) {
      sendAck(id, cmd, false, F("bad_value"));
    } else {
      diagMode = on;
      sendAck(id, cmd, true);
      if (on) sendStatus();
    }
  } else if (strcmp(cmd, "clear_counters") == 0) {
    timer.clearCounters();
    overflowCount = 0;
    sendAck(id, cmd, true);
    sendStatus();
  } else if (strcmp(cmd, "sync") == 0) {
    handleSync(line, id, cmd);
  } else {
    sendAck(id, cmd, false, F("unknown_cmd"));
  }
}

static char lineBuf[CMD_LINE_MAX];
static uint8_t lineLen = 0;
static bool discardingLine = false;

static void readSerial() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\n') {
      if (discardingLine) {
        discardingLine = false;
        sendError(F("line_too_long"));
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

// ---------------------------------------------------------------------------

static uint32_t lastHeartbeatMs = 0;
static uint32_t lastDiagMs = 0;

void setup() {
  Serial.begin(115200);
  bumpBootCounter();
  loadSettings();
  timer.setSink(onTimerEvent, nullptr);
  applySensorSettings();
  sendHello();
  sendConfig();
}

void loop() {
  EdgeRecord e;
  while (popEdge(e)) timer.onEdge(e.t, e.level);

  if (edgeOverflow) {
    noInterrupts();
    edgeOverflow = false;
    interrupts();
    overflowCount++;
    jBegin(F("warn"));
    jStrF(F("code"), F("edge_overflow"));
    jEnd();
  }

  // Snapshot "no edges pending" together with the pin level and time, so a
  // debounce decision is never made ahead of an edge still in flight.
  noInterrupts();
  bool pending = (edgeHead != edgeTail) || (EIFR & _BV(INTF0));
  uint8_t raw = readRaw();
  uint32_t now = micros();
  interrupts();
  timer.poll(now, raw, pending);

  readSerial();

  uint32_t ms = millis();
  if (ms - lastHeartbeatMs >= HEARTBEAT_INTERVAL_MS) {
    lastHeartbeatMs = ms;
    sendHeartbeat();
  }
  if (diagMode && ms - lastDiagMs >= DIAG_INTERVAL_MS) {
    lastDiagMs = ms;
    sendStatus();
  }
}
