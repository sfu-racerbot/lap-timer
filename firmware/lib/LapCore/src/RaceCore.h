// RaceCore — decides when a timed heat is complete. Hardware-independent.
//
// A single beam cannot tell vehicles apart, so a "race" here is one vehicle
// running one heat; several heats are ranked afterwards (dashboard/backend,
// see docs/RACE_FORMATS.md). The device decides completion itself, from its
// own crossing timestamps, so the finish never depends on network latency.
//
// Format (both fields optional, 0 = off):
//   targetLaps   heat finishes on the crossing that completes lap N
//   timeLimitUs  heat finishes on the first lap completed at or after the
//                limit, measured from the start crossing
// With both set, whichever happens first finishes the heat. With neither, the
// session is open-ended (practice) and never finishes by itself.
#pragma once

#include <stdint.h>

namespace lapcore {

struct RaceFormat {
  uint32_t targetLaps;
  uint64_t timeLimitUs;
};

enum class FinishReason : uint8_t { None = 0, Laps = 1, Time = 2 };

struct FinishInfo {
  FinishReason reason;
  uint32_t laps;     // laps completed, including the finishing lap
  uint64_t t;        // finishing crossing (device us)
  uint64_t totalUs;  // finishing crossing minus start crossing
};

class RaceTracker {
 public:
  RaceTracker() { clear(); }

  void arm(const RaceFormat& f);  // new heat; forgets any previous result
  void clear();                   // no race format (open session)

  void onStart(uint64_t t);  // first crossing
  // Returns true exactly once: on the lap that finishes the heat.
  bool onLap(uint32_t lap, uint64_t t, FinishInfo& out);

  bool active() const { return fmt_.targetLaps != 0 || fmt_.timeLimitUs != 0; }
  bool finished() const { return finished_; }
  const RaceFormat& format() const { return fmt_; }

 private:
  RaceFormat fmt_;
  bool started_;
  bool finished_;
  uint64_t startT_;
};

const char* finishReasonName(FinishReason r);

}  // namespace lapcore
