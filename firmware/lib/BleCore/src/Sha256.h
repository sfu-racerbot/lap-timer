// SHA-256 and HMAC-SHA256 (FIPS 180-4, RFC 2104). Portable C++ with no heap
// and no Arduino dependency, so the same code runs on the ESP32 and in the
// simavr unit tests. Used to authenticate requests between the lap timer and
// the browser dashboard over Bluetooth LE (docs/BLUETOOTH_PROTOCOL.md, "Race-control authorisation").
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace blecore {

class Sha256 {
 public:
  static const size_t kDigestLen = 32;
  static const size_t kBlockLen = 64;

  Sha256() { reset(); }
  void reset();
  void update(const void* data, size_t len);
  void finish(uint8_t out[kDigestLen]);

 private:
  void block(const uint8_t* p);
  uint32_t h_[8];
  uint8_t buf_[kBlockLen];
  uint64_t bytes_;
  uint8_t used_;
};

class HmacSha256 {
 public:
  HmacSha256(const void* key, size_t keyLen);
  void update(const void* data, size_t len) { inner_.update(data, len); }
  void finish(uint8_t out[Sha256::kDigestLen]);

 private:
  Sha256 inner_;
  uint8_t opad_[Sha256::kBlockLen];
};

// Lower-case hex. `out` must hold 2*len+1 bytes; it is NUL-terminated.
void toHex(const uint8_t* data, size_t len, char* out);

// Constant-time comparison of two NUL-terminated strings of equal length.
bool equalConstantTime(const char* a, const char* b);

}  // namespace blecore
