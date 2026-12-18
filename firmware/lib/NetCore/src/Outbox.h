// Outbox — bounded FIFO of timing events waiting to be delivered to the
// backend. Hardware-independent (no heap, no Arduino), tested under simavr.
//
// Every event gets an identity (boot, eid): `boot` is the device boot counter
// and `eid` increases by one per event within that boot. The backend accepts
// an event only if its eid is above the highest one it already stored for that
// boot, so a batch that is retried after a lost response is never applied
// twice (docs/NETWORK_API.md, "Delivery and deduplication").
//
// When the outbox is full, the oldest *non-result* event (state, ack, warn,
// beam) is dropped first; laps, first crossings and finishes are dropped only
// if nothing else is left. Drops are counted and reported.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace netcore {

enum class OutType : uint8_t {
  None = 0,
  First = 1,   // sid, t
  Lap = 2,     // sid, lap, t, us, flag = replay
  Reject = 3,  // sid, lap, t, us (interval)
  State = 4,   // sid, lap = laps, t, flag = state (0 idle,1 armed,2 running,3 stopped)
  Ack = 5,     // id, code = cmd, err, flag = ok
  Warn = 6,    // code, t (if hasT), us = ms (if hasMs)
  Finish = 7,  // sid, lap = laps, us = total, code = why
  Err = 8,     // code, lap = from, id = oldest (history_lost only)
  Beam = 9,    // flag = blocked, t
};

struct OutEvent {
  uint32_t boot;
  uint32_t eid;
  uint32_t sid;
  uint32_t lap;
  uint32_t id;
  uint64_t t;
  uint64_t us;
  OutType type;
  uint8_t flag;
  uint8_t hasT;
  uint8_t hasMs;
  char code[16];
  char err[14];
};

// True for events that carry timing results and must survive overflow longest.
bool isResultEvent(OutType t);

class Outbox {
 public:
  // `storage` must hold `capacity` events and outlive the Outbox.
  Outbox(OutEvent* storage, uint16_t capacity);

  // Assigns boot/eid and appends. Returns the eid given to the event.
  uint32_t push(const OutEvent& ev);

  uint16_t size() const { return count_; }
  uint16_t capacity() const { return cap_; }
  bool empty() const { return count_ == 0; }
  const OutEvent& at(uint16_t i) const;  // 0 = oldest

  // Number of leading events (from the oldest) that share the oldest event's
  // boot, capped at `max`. A delivery batch never mixes boots.
  uint16_t batchSize(uint16_t max) const;

  // Removes every event with this boot and eid <= `eid`. Returns how many.
  uint16_t ack(uint32_t boot, uint32_t eid);

  void setBoot(uint32_t boot);  // boot used for new events; restarts eid at 1
  uint32_t boot() const { return boot_; }
  uint32_t dropped() const { return dropped_; }
  uint32_t lastEid() const { return nextEid_ - 1; }
  void clear();

  // Persistence image (for NVS). Layout: magic, version, count, then events.
  size_t imageSize() const;
  size_t writeImage(uint8_t* out, size_t len) const;  // 0 if `len` too small
  // Restores events from an older boot. Fails (returns false, outbox
  // unchanged) on a bad magic/version/size. Events beyond capacity are dropped
  // oldest first.
  bool readImage(const uint8_t* in, size_t len);

 private:
  uint16_t index(uint16_t i) const { return (uint16_t)((head_ + i) % cap_); }
  void removeAt(uint16_t i);

  OutEvent* buf_;
  uint16_t cap_;
  uint16_t head_;
  uint16_t count_;
  uint32_t boot_;
  uint32_t nextEid_;
  uint32_t dropped_;
};

}  // namespace netcore
