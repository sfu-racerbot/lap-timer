#include "LapCore.h"

#include <string.h>

namespace lapcore {

const char* stateName(SessionState s) {
  switch (s) {
    case SessionState::Idle: return "idle";
    case SessionState::Armed: return "armed";
    case SessionState::Running: return "running";
    case SessionState::Stopped: return "stopped";
  }
  return "idle";
}

LapTimer::LapTimer()
    : sink_(nullptr),
      ctx_(nullptr),
      haveTime_(false),
      lastLow_(0),
      lastExt_(0),
      stableBlocked_(false),
      candActive_(false),
      candBlocked_(false),
      candSince_(0),
      blockedSince_(0),
      warned_(false),
      state_(SessionState::Idle),
      sessionId_(0),
      lapCount_(0),
      startT_(0),
      lastCross_(0),
      haveCrossing_(false),
      lastDetected_(0) {
  cfg_.blockedLevel = 0;
  cfg_.debounceUs = 1000;
  cfg_.minLapUs = 3000000UL;
  cfg_.blockWarnUs = 2000000UL;
  memset(history_, 0, sizeof(history_));
  memset(&counters_, 0, sizeof(counters_));
}

void LapTimer::setSink(EventSink sink, void* ctx) {
  sink_ = sink;
  ctx_ = ctx;
}

uint64_t LapTimer::extend(uint32_t t) {
  if (!haveTime_) {
    haveTime_ = true;
    lastLow_ = t;
    lastExt_ = t;
    return lastExt_;
  }
  // Signed distance from the newest value seen. Values slightly in the past
  // (an edge captured just before the last poll) map backwards without moving
  // the reference; forward values, including across rollover, advance it.
  int32_t d = (int32_t)(t - lastLow_);
  if (d >= 0) {
    lastLow_ = t;
    lastExt_ += (uint32_t)d;
    return lastExt_;
  }
  uint32_t back = (uint32_t)(-(int64_t)d);
  return back > lastExt_ ? 0 : lastExt_ - back;
}

void LapTimer::configure(const Config& cfg, uint8_t rawLevel, uint32_t nowUs) {
  cfg_ = cfg;
  uint64_t now = extend(nowUs);
  bool blocked = (rawLevel == cfg_.blockedLevel);
  candActive_ = false;
  warned_ = false;
  if (blocked != stableBlocked_) {
    stableBlocked_ = blocked;
    if (blocked) blockedSince_ = now;
    emit(EventType::Beam, now, 0, 0, blocked);
  } else if (blocked) {
    blockedSince_ = now;
  }
}

void LapTimer::onEdge(uint32_t tUs, uint8_t rawLevel) {
  counters_.edges++;
  processLevel(extend(tUs), rawLevel == cfg_.blockedLevel);
}

void LapTimer::poll(uint32_t nowUs, uint8_t rawLevel, bool edgePending) {
  uint64_t now = extend(nowUs);
  if (edgePending) return;  // older edges still queued; decide after them

  settle(now);
  // Safety net for an edge the ISR missed (e.g. ring overflow): if the pin
  // disagrees with what we believe, treat it as a level change happening now.
  bool blocked = (rawLevel == cfg_.blockedLevel);
  bool believed = candActive_ ? candBlocked_ : stableBlocked_;
  if (blocked != believed) {
    processLevel(now, blocked);
    settle(now);
  }

  if (stableBlocked_ && !warned_ && now - blockedSince_ >= cfg_.blockWarnUs) {
    warned_ = true;
    emit(EventType::BlockedWarn, blockedSince_, now - blockedSince_, 0, true);
  }
}

void LapTimer::processLevel(uint64_t t, bool blocked) {
  settle(t);
  if (candActive_) {
    if (blocked == candBlocked_) return;  // repeated level report; keep the earliest
    // Level reverted before the debounce time elapsed: a glitch.
    candActive_ = false;
    counters_.noise++;
    emit(EventType::Noise, candSince_, t - candSince_, 0, candBlocked_);
    return;
  }
  if (blocked == stableBlocked_) return;
  candActive_ = true;
  candBlocked_ = blocked;
  candSince_ = t;
  settle(t);  // debounce of 0 commits immediately
}

void LapTimer::settle(uint64_t now) {
  if (candActive_ && now - candSince_ >= cfg_.debounceUs) {
    candActive_ = false;
    commit(candBlocked_, candSince_);
  }
}

void LapTimer::commit(bool blocked, uint64_t t) {
  stableBlocked_ = blocked;
  emit(EventType::Beam, t, 0, 0, blocked);
  if (blocked) {
    blockedSince_ = t;
    warned_ = false;
    counters_.detected++;
    haveCrossing_ = true;
    lastDetected_ = t;
    handleCrossing(t);
  } else if (warned_) {
    warned_ = false;
    emit(EventType::BlockedClear, t);
  }
}

void LapTimer::handleCrossing(uint64_t t) {
  if (state_ == SessionState::Armed) {
    startT_ = t;
    lastCross_ = t;
    lapCount_ = 0;
    history_[0] = t;
    counters_.accepted++;
    emit(EventType::FirstCrossing, t);
    setState(SessionState::Running, t);
  } else if (state_ == SessionState::Running) {
    uint64_t dt = t - lastCross_;
    if (dt < cfg_.minLapUs) {
      counters_.rejected++;
      emit(EventType::Rejected, t, dt, lapCount_ + 1, true, RejectReason::MinLap);
      return;
    }
    lapCount_++;
    history_[lapCount_ % kHistory] = t;
    lastCross_ = t;
    counters_.accepted++;
    emit(EventType::Lap, t, dt, lapCount_);
  }
  // Idle / stopped: counted as detected only (useful for alignment).
}

bool LapTimer::start(uint32_t sessionId) {
  if (state_ != SessionState::Idle && state_ != SessionState::Stopped) return false;
  sessionId_ = sessionId;
  lapCount_ = 0;
  startT_ = 0;
  lastCross_ = 0;
  memset(history_, 0, sizeof(history_));
  setState(SessionState::Armed, lastExt_);
  return true;
}

bool LapTimer::stop() {
  if (state_ != SessionState::Armed && state_ != SessionState::Running) return false;
  setState(SessionState::Stopped, lastExt_);
  return true;
}

void LapTimer::reset() {
  sessionId_ = 0;
  lapCount_ = 0;
  startT_ = 0;
  lastCross_ = 0;
  memset(history_, 0, sizeof(history_));
  if (state_ != SessionState::Idle) setState(SessionState::Idle, lastExt_);
}

void LapTimer::clearCounters() {
  memset(&counters_, 0, sizeof(counters_));
  haveCrossing_ = false;
}

uint32_t LapTimer::oldestAvailableLap() const {
  // Lap n needs crossings n-1 and n in the ring.
  if (lapCount_ < kHistory) return 1;
  return lapCount_ - kHistory + 2;
}

bool LapTimer::lapRecord(uint32_t lap, uint64_t& t, uint64_t& duration) const {
  if (lap == 0 || lap > lapCount_ || lap < oldestAvailableLap()) return false;
  t = history_[lap % kHistory];
  duration = t - history_[(lap - 1) % kHistory];
  return true;
}

void LapTimer::setState(SessionState s, uint64_t t) {
  state_ = s;
  emit(EventType::StateChanged, t);
}

void LapTimer::emit(EventType type, uint64_t t, uint64_t value, uint32_t lap, bool blocked,
                    RejectReason reason) {
  if (!sink_) return;
  Event ev;
  ev.type = type;
  ev.reason = reason;
  ev.blocked = blocked;
  ev.lap = lap;
  ev.t = t;
  ev.value = value;
  sink_(ev, ctx_);
}

}  // namespace lapcore
