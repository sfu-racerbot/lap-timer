#include "TxQueue.h"

namespace blecore {

TxQueue::TxQueue(uint8_t* storage, size_t capacity) : buf_(storage), cap_(capacity), dropped_(0) { clear(); }

void TxQueue::clear() {
  head_ = 0;
  used_ = 0;
  count_ = 0;
}

bool TxQueue::push(const char* msg, size_t len) {
  if (len == 0 || len > 0xFFFF || used_ + len + 2 > cap_ || count_ == 0xFFFF) {
    dropped_++;
    return false;
  }
  size_t tail = (head_ + used_) % cap_;
  buf_[tail] = (uint8_t)(len >> 8);
  buf_[(tail + 1) % cap_] = (uint8_t)(len & 0xFF);
  for (size_t i = 0; i < len; i++) buf_[(tail + 2 + i) % cap_] = (uint8_t)msg[i];
  used_ += len + 2;
  count_++;
  return true;
}

size_t TxQueue::frontLength() const {
  if (count_ == 0) return 0;
  return ((size_t)at(0) << 8) | at(1);
}

size_t TxQueue::copyFront(size_t offset, uint8_t* out, size_t n) const {
  size_t len = frontLength();
  if (offset >= len) return 0;
  if (n > len - offset) n = len - offset;
  for (size_t i = 0; i < n; i++) out[i] = at(2 + offset + i);
  return n;
}

void TxQueue::pop() {
  if (count_ == 0) return;
  size_t len = frontLength();
  head_ = (head_ + len + 2) % cap_;
  used_ -= len + 2;
  count_--;
  if (count_ == 0) head_ = 0;
}

}  // namespace blecore
