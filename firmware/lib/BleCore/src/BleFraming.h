// Message fragmentation for Bluetooth LE (docs/BLUETOOTH_PROTOCOL.md, "Framing").
//
// The serial protocol's newline-delimited JSON messages are carried over two
// GATT characteristics. A single ATT write or notification carries at most
// ATT_MTU - 3 bytes: 20 with the default MTU of 23, up to 244 after MTU
// negotiation. A message is therefore split into frames:
//
//   byte 0   header  bit 7  START  first frame of a message
//                    bit 6  END    last frame of a message
//                    bits 5..0     frame counter, +1 per frame (mod 64),
//                                  per direction, restarting on each connection
//   byte 1.. payload part of the JSON message (UTF-8, no newline)
//
// A one-frame message has START and END set. The counter lets the receiver
// detect a lost frame (for example a notification the stack dropped), discard
// the damaged message and resynchronise on the next START frame, instead of
// joining the halves of two different messages. Lost messages are then
// recovered by the protocol's own sequence numbers and the `sync` command.
//
// Portable C++ (no heap, no Arduino), unit-tested under simavr, mirrored by
// dashboard/src/protocol/bleFraming.ts.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace blecore {

static const uint8_t kFrameStart = 0x80;
static const uint8_t kFrameEnd = 0x40;
static const uint8_t kFrameCounterMask = 0x3F;
// ATT payload with the default ATT_MTU of 23; the size every peer supports.
static const size_t kDefaultAttPayload = 20;

// Splits messages into frames. The counter only advances when the caller
// confirms (commit) that the Bluetooth stack accepted the frame, so a frame
// that could not be queued is simply built again later.
class FrameEncoder {
 public:
  FrameEncoder() : counter_(0) {}
  void reset() { counter_ = 0; }

  // Builds the frame for `msg[offset..]` into `out` (capacity `maxFrame`,
  // at least 2: header plus one payload byte). Returns the frame length, or 0
  // if there is nothing to send or `maxFrame` is too small. `payloadUsed`
  // receives the number of message bytes the frame carries.
  size_t build(const uint8_t* msg, size_t len, size_t offset, size_t maxFrame, uint8_t* out,
               size_t& payloadUsed) const;
  void commit() { counter_ = (uint8_t)((counter_ + 1) & kFrameCounterMask); }
  uint8_t counter() const { return counter_; }

 private:
  uint8_t counter_;
};

enum class FrameResult : uint8_t {
  Pending,   // frame accepted, message not complete yet
  Complete,  // message() holds a whole message
  Ignored,   // frame discarded (see the counters)
};

// Reassembles frames into messages. `buf` must hold the longest accepted
// message plus a terminating NUL.
class FrameAssembler {
 public:
  FrameAssembler(char* buf, size_t cap);
  void reset();  // new connection: forget the partial message and counter

  FrameResult push(const uint8_t* frame, size_t len);

  const char* message() const { return buf_; }  // NUL-terminated
  size_t length() const { return len_; }

  uint32_t lostFrames() const { return lost_; }  // counter gaps
  uint32_t malformed() const { return malformed_; }  // empty or out-of-place frames
  uint32_t oversize() const { return oversize_; }  // messages longer than the buffer
  void clearCounters() { lost_ = malformed_ = oversize_ = 0; }

 private:
  char* buf_;
  size_t cap_;
  size_t len_;
  bool haveCounter_;
  uint8_t expect_;
  bool inMessage_;
  bool skipping_;  // rest of an oversize message
  uint32_t lost_;
  uint32_t malformed_;
  uint32_t oversize_;
};

}  // namespace blecore
