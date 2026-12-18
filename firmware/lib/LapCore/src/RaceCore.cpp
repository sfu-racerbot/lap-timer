#include "RaceCore.h"

namespace lapcore {

const char* finishReasonName(FinishReason r) {
  switch (r) {
    case FinishReason::Laps: return "laps";
    case FinishReason::Time: return "time";
    default: return "none";
  }
}

void RaceTracker::clear() {
  fmt_.targetLaps = 0;
  fmt_.timeLimitUs = 0;
  started_ = false;
  finished_ = false;
  startT_ = 0;
}

void RaceTracker::arm(const RaceFormat& f) {
  clear();
  fmt_ = f;
}

void RaceTracker::onStart(uint64_t t) {
  started_ = true;
  startT_ = t;
}

bool RaceTracker::onLap(uint32_t lap, uint64_t t, FinishInfo& out) {
  if (!active() || !started_ || finished_) return false;
  FinishReason why = FinishReason::None;
  if (fmt_.targetLaps != 0 && lap >= fmt_.targetLaps) {
    why = FinishReason::Laps;
  } else if (fmt_.timeLimitUs != 0 && t - startT_ >= fmt_.timeLimitUs) {
    why = FinishReason::Time;
  }
  if (why == FinishReason::None) return false;
  finished_ = true;
  out.reason = why;
  out.laps = lap;
  out.t = t;
  out.totalUs = t - startT_;
  return true;
}

}  // namespace lapcore
