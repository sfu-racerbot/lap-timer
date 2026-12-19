// LapCore — hardware-independent lap timing state machine.
//
// The firmware feeds it raw sensor edges (timestamped in the ISR with micros())
// and periodic polls. It does not touch Arduino APIs, so the same code is
// exercised by the unit tests under simavr.
//
// Timestamps: callers pass raw 32-bit micros() values. LapCore extends them to
// a 64-bit microsecond timeline, so lap durations and session times stay
// correct across the ~71.6 minute micros() rollover. extend() must be called
// at least once every 2^31 us (~35 min); poll() from loop() guarantees this.
#pragma once

#include <stdint.h>

#ifndef LAPCORE_HISTORY
#define LAPCORE_HISTORY 16
#endif
#if LAPCORE_HISTORY < 2 || LAPCORE_HISTORY > 255
#error "LAPCORE_HISTORY must be 2-255"
#endif

namespace lapcore {

enum class SessionState : uint8_t { Idle = 0, Armed = 1, Running = 2, Stopped = 3 };

enum class EventType : uint8_t {
  Beam,           // stable beam state changed: blocked, t
  FirstCrossing,  // armed -> running: t = session start timestamp
  Lap,            // lap completed: lap, t, value = lap duration (us)
  Rejected,       // stable crossing rejected: reason, t, value = interval (us)
  Noise,          // pulse shorter than debounce: blocked, t, value = width (us)
  BlockedWarn,    // beam blocked longer than warning threshold: t = block start
  BlockedClear,   // beam cleared after a warning: t
  StateChanged,   // session state changed: t
};

enum class RejectReason : uint8_t { None = 0, MinLap = 1 };

struct Event {
  EventType type;
  RejectReason reason;
  bool blocked;
  uint32_t lap;
  uint64_t t;
  uint64_t value;
};

struct Config {
  uint8_t blockedLevel;  // raw pin level (0/1) meaning "beam blocked"
  uint32_t debounceUs;   // a level must hold this long to count
  uint32_t minLapUs;     // crossings closer than this to the previous one are rejected
  uint32_t blockWarnUs;  // continuous block longer than this raises a warning
};

struct Counters {
  uint32_t edges;     // raw edges reported by the ISR
  uint32_t detected;  // debounced beam-block events (any state)
  uint32_t accepted;  // crossings that started a session or completed a lap
  uint32_t rejected;  // crossings rejected by the minimum lap interval
  uint32_t noise;     // pulses shorter than the debounce time
};

typedef void (*EventSink)(const Event& ev, void* ctx);

class LapTimer {
 public:
  // Crossing timestamps kept for resync (sync command). 16 on the UNO (2 KB
  // RAM); the ESP32 build raises it with -DLAPCORE_HISTORY. Max 255.
  static const uint8_t kHistory = LAPCORE_HISTORY;

  LapTimer();

  void setSink(EventSink sink, void* ctx);

  // (Re)initialise sensor interpretation. Beam state is taken from the current
  // raw level without generating a crossing. Session data is preserved.
  void configure(const Config& cfg, uint8_t rawLevel, uint32_t nowUs);
  const Config& config() const { return cfg_; }

  // Raw edge from the ISR ring buffer, in arrival order.
  void onEdge(uint32_t tUs, uint8_t rawLevel);

  // Called every loop. edgePending must be true when the ISR has captured
  // edges that have not been passed to onEdge() yet; debounce decisions are
  // then deferred so that older edges are never overtaken.
  void poll(uint32_t nowUs, uint8_t rawLevel, bool edgePending);

  bool start(uint32_t sessionId);  // idle/stopped -> armed
  bool stop();                     // armed/running -> stopped
  void reset();                    // any -> idle, clears session data
  void clearCounters();

  uint64_t extend(uint32_t tUs);

  SessionState state() const { return state_; }
  uint32_t sessionId() const { return sessionId_; }
  uint32_t lapCount() const { return lapCount_; }
  uint64_t startTime() const { return startT_; }
  bool beamBlocked() const { return stableBlocked_; }
  bool blockWarning() const { return warned_; }
  bool hasCrossing() const { return haveCrossing_; }
  uint64_t lastCrossingTime() const { return lastDetected_; }
  uint64_t now() const { return lastExt_; }
  const Counters& counters() const { return counters_; }

  // Lap n (1-based) from the history ring. Returns false if no longer held.
  bool lapRecord(uint32_t lap, uint64_t& t, uint64_t& duration) const;
  uint32_t oldestAvailableLap() const;

 private:
  void processLevel(uint64_t t, bool blocked);
  void settle(uint64_t now);
  void commit(bool blocked, uint64_t t);
  void handleCrossing(uint64_t t);
  void setState(SessionState s, uint64_t t);
  void emit(EventType type, uint64_t t, uint64_t value = 0, uint32_t lap = 0,
            bool blocked = false, RejectReason reason = RejectReason::None);

  Config cfg_;
  EventSink sink_;
  void* ctx_;

  bool haveTime_;
  uint32_t lastLow_;
  uint64_t lastExt_;

  bool stableBlocked_;
  bool candActive_;
  bool candBlocked_;
  uint64_t candSince_;
  uint64_t blockedSince_;
  bool warned_;

  SessionState state_;
  uint32_t sessionId_;
  uint32_t lapCount_;
  uint64_t startT_;
  uint64_t lastCross_;
  uint64_t history_[kHistory];

  bool haveCrossing_;
  uint64_t lastDetected_;
  Counters counters_;
};

const char* stateName(SessionState s);

}  // namespace lapcore
