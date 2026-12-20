#include "BleFraming.h"

#include <string.h>

namespace blecore {

size_t FrameEncoder::build(const uint8_t* msg, size_t len, size_t offset, size_t maxFrame, uint8_t* out,
                           size_t& payloadUsed) const {
  payloadUsed = 0;
  if (maxFrame < 2 || offset >= len) return 0;
  size_t n = len - offset;
  if (n > maxFrame - 1) n = maxFrame - 1;
  uint8_t h = counter_;
  if (offset == 0) h |= kFrameStart;
  if (offset + n == len) h |= kFrameEnd;
  out[0] = h;
  memcpy(out + 1, msg + offset, n);
  payloadUsed = n;
  return n + 1;
}

FrameAssembler::FrameAssembler(char* buf, size_t cap) : buf_(buf), cap_(cap) {
  lost_ = malformed_ = oversize_ = 0;
  reset();
}

void FrameAssembler::reset() {
  len_ = 0;
  if (cap_) buf_[0] = '\0';
  haveCounter_ = false;
  expect_ = 0;
  inMessage_ = false;
  skipping_ = false;
}

FrameResult FrameAssembler::push(const uint8_t* frame, size_t len) {
  if (len == 0) {
    malformed_++;
    return FrameResult::Ignored;
  }
  uint8_t h = frame[0];
  uint8_t counter = h & kFrameCounterMask;
  bool start = (h & kFrameStart) != 0;
  bool end = (h & kFrameEnd) != 0;

  bool gap = haveCounter_ && counter != expect_;
  haveCounter_ = true;
  expect_ = (uint8_t)((counter + 1) & kFrameCounterMask);
  if (gap) {
    // Frames were lost: whatever was being assembled is incomplete.
    lost_++;
    inMessage_ = false;
    skipping_ = false;
    len_ = 0;
  }

  if (start) {
    if (inMessage_) malformed_++;  // previous message never ended
    inMessage_ = true;
    skipping_ = false;
    len_ = 0;
  } else if (!inMessage_) {
    // Continuation of a message we are not assembling: the tail of a
    // damaged or oversize message. Counted once, through the gap or the
    // oversize counter, or here when it is genuinely out of place.
    if (!gap && !skipping_) malformed_++;
    if (end) skipping_ = false;
    return FrameResult::Ignored;
  }

  size_t n = len - 1;
  if (len_ + n + 1 > cap_) {
    oversize_++;
    inMessage_ = false;
    skipping_ = !end;
    len_ = 0;
    buf_[0] = '\0';
    return FrameResult::Ignored;
  }
  memcpy(buf_ + len_, frame + 1, n);
  len_ += n;
  buf_[len_] = '\0';
  if (!end) return FrameResult::Pending;
  inMessage_ = false;
  return FrameResult::Complete;
}

}  // namespace blecore
