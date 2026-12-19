// TxQueue — bounded FIFO of whole outgoing messages for the Bluetooth link.
// Portable C++ (no heap, no Arduino), unit-tested under simavr.
//
// The timing loop renders a message and pushes it here; the notification
// pump drains it frame by frame as fast as the Bluetooth stack accepts
// notifications. A message is queued whole or not at all: when there is no
// room it is dropped and counted, never truncated. Every message carries the
// link's sequence number, so the dashboard notices the gap and asks for the
// missing laps with `sync`.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace blecore {

class TxQueue {
 public:
  // `storage` (capacity bytes) must outlive the queue. Each message uses
  // its length plus 2 bytes.
  TxQueue(uint8_t* storage, size_t capacity);

  bool push(const char* msg, size_t len);  // false (and dropped()++) if it does not fit
  bool empty() const { return count_ == 0; }
  uint16_t count() const { return count_; }
  size_t used() const { return used_; }
  size_t capacity() const { return cap_; }

  size_t frontLength() const;  // 0 when empty
  // Copies up to `n` bytes of the oldest message, starting at `offset`.
  size_t copyFront(size_t offset, uint8_t* out, size_t n) const;
  void pop();
  void clear();

  uint32_t dropped() const { return dropped_; }
  void clearDropped() { dropped_ = 0; }

 private:
  uint8_t at(size_t i) const { return buf_[(head_ + i) % cap_]; }

  uint8_t* buf_;
  size_t cap_;
  size_t head_;
  size_t used_;
  uint16_t count_;
  uint32_t dropped_;
};

}  // namespace blecore
