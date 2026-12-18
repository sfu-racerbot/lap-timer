#include "Outbox.h"

#include <string.h>

namespace netcore {

static const uint16_t kImageMagic = 0x4F42;  // "OB"
static const uint8_t kImageVersion = 1;
static const size_t kHeader = 2 + 1 + 2;  // magic, version, count

bool isResultEvent(OutType t) {
  return t == OutType::First || t == OutType::Lap || t == OutType::Finish || t == OutType::Reject;
}

Outbox::Outbox(OutEvent* storage, uint16_t capacity)
    : buf_(storage), cap_(capacity), head_(0), count_(0), boot_(0), nextEid_(1), dropped_(0) {}

const OutEvent& Outbox::at(uint16_t i) const { return buf_[index(i)]; }

void Outbox::removeAt(uint16_t i) {
  // Shift later events down by one; the queue is small, so this is cheap.
  for (uint16_t j = i; j + 1 < count_; j++) buf_[index(j)] = buf_[index(j + 1)];
  count_--;
}

uint32_t Outbox::push(const OutEvent& ev) {
  if (cap_ == 0) {
    dropped_++;
    return 0;
  }
  if (count_ == cap_) {
    uint16_t victim = 0;
    bool found = false;
    for (uint16_t i = 0; i < count_; i++) {
      if (!isResultEvent(at(i).type)) {
        victim = i;
        found = true;
        break;
      }
    }
    if (!found) victim = 0;
    if (victim == 0) {
      head_ = (uint16_t)((head_ + 1) % cap_);
      count_--;
    } else {
      removeAt(victim);
    }
    dropped_++;
  }
  OutEvent& slot = buf_[index(count_)];
  slot = ev;
  slot.boot = boot_;
  slot.eid = nextEid_++;
  count_++;
  return slot.eid;
}

uint16_t Outbox::batchSize(uint16_t max) const {
  if (count_ == 0) return 0;
  uint32_t b = at(0).boot;
  uint16_t n = 0;
  while (n < count_ && n < max && at(n).boot == b) n++;
  return n;
}

uint16_t Outbox::ack(uint32_t boot, uint32_t eid) {
  uint16_t removed = 0;
  // Fast path: acknowledged events are normally at the front.
  while (count_ > 0 && at(0).boot == boot && at(0).eid <= eid) {
    head_ = (uint16_t)((head_ + 1) % cap_);
    count_--;
    removed++;
  }
  for (uint16_t i = 0; i < count_;) {
    if (at(i).boot == boot && at(i).eid <= eid) {
      removeAt(i);
      removed++;
    } else {
      i++;
    }
  }
  return removed;
}

void Outbox::setBoot(uint32_t boot) {
  boot_ = boot;
  nextEid_ = 1;
}

void Outbox::clear() {
  head_ = 0;
  count_ = 0;
}

size_t Outbox::imageSize() const { return kHeader + (size_t)count_ * sizeof(OutEvent); }

size_t Outbox::writeImage(uint8_t* out, size_t len) const {
  size_t need = imageSize();
  if (len < need) return 0;
  out[0] = (uint8_t)(kImageMagic & 0xFF);
  out[1] = (uint8_t)(kImageMagic >> 8);
  out[2] = kImageVersion;
  out[3] = (uint8_t)(count_ & 0xFF);
  out[4] = (uint8_t)(count_ >> 8);
  uint8_t* p = out + kHeader;
  for (uint16_t i = 0; i < count_; i++) {
    memcpy(p, &at(i), sizeof(OutEvent));
    p += sizeof(OutEvent);
  }
  return need;
}

bool Outbox::readImage(const uint8_t* in, size_t len) {
  if (len < kHeader) return false;
  uint16_t magic = (uint16_t)(in[0] | (in[1] << 8));
  uint16_t n = (uint16_t)(in[3] | (in[4] << 8));
  if (magic != kImageMagic || in[2] != kImageVersion) return false;
  if (len != kHeader + (size_t)n * sizeof(OutEvent)) return false;
  clear();
  const uint8_t* p = in + kHeader;
  uint16_t skip = n > cap_ ? (uint16_t)(n - cap_) : 0;
  for (uint16_t i = 0; i < n; i++, p += sizeof(OutEvent)) {
    if (i < skip) {
      dropped_++;
      continue;
    }
    memcpy(&buf_[index(count_)], p, sizeof(OutEvent));
    count_++;
  }
  return true;
}

}  // namespace netcore
