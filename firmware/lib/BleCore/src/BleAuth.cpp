#include "BleAuth.h"

#include <string.h>

#include "Sha256.h"

namespace blecore {

void pbkdf2Sha256(const uint8_t* pass, size_t passLen, const uint8_t* salt, size_t saltLen, uint32_t iterations,
                  uint8_t* out, size_t outLen) {
  uint8_t u[Sha256::kDigestLen];
  uint8_t t[Sha256::kDigestLen];
  uint32_t block = 1;
  while (outLen > 0) {
    uint8_t be[4] = {(uint8_t)(block >> 24), (uint8_t)(block >> 16), (uint8_t)(block >> 8), (uint8_t)block};
    {
      HmacSha256 m(pass, passLen);
      m.update(salt, saltLen);
      m.update(be, sizeof(be));
      m.finish(u);
    }
    memcpy(t, u, sizeof(t));
    for (uint32_t i = 1; i < iterations; i++) {
      HmacSha256 m(pass, passLen);
      m.update(u, sizeof(u));
      m.finish(u);
      for (uint8_t j = 0; j < sizeof(t); j++) t[j] ^= u[j];
    }
    size_t n = outLen < sizeof(t) ? outLen : sizeof(t);
    memcpy(out, t, n);
    out += n;
    outLen -= n;
    block++;
  }
  memset(u, 0, sizeof(u));
  memset(t, 0, sizeof(t));
}

void authMac(const uint8_t key[kAuthKeyLen], const char* nonceHex, char out[65]) {
  static const char kLabel[] = "rb-ble-auth-v1\n";
  uint8_t d[Sha256::kDigestLen];
  HmacSha256 m(key, kAuthKeyLen);
  m.update(kLabel, sizeof(kLabel) - 1);
  m.update(nonceHex, strlen(nonceHex));
  m.finish(d);
  toHex(d, sizeof(d), out);
}

bool passcodeValid(const char* pass) {
  size_t n = 0;
  for (const char* p = pass; *p; p++, n++) {
    char c = *p;
    if (c < 0x20 || c > 0x7E || c == '"' || c == '\\') return false;
  }
  return n >= kPasscodeMin && n <= kPasscodeMax;
}

void AuthLimiter::reset() {
  failures_ = 0;
  lockedAt_ = 0;
  lockMs_ = 0;
}

uint32_t AuthLimiter::lockRemainingMs(uint32_t nowMs) const {
  if (lockMs_ == 0) return 0;
  uint32_t elapsed = nowMs - lockedAt_;
  return elapsed >= lockMs_ ? 0 : lockMs_ - elapsed;
}

void AuthLimiter::failure(uint32_t nowMs) {
  if (failures_ < 0xFFFF) failures_++;
  if (failures_ <= kFreeAttempts) return;
  uint32_t lock = kBaseLockMs;
  for (uint16_t i = kFreeAttempts + 1; i < failures_ && lock < kMaxLockMs; i++) lock *= 2;
  if (lock > kMaxLockMs) lock = kMaxLockMs;
  lockedAt_ = nowMs;
  lockMs_ = lock;
}

}  // namespace blecore
