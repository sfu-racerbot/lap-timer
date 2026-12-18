#include "Sha256.h"

#include <string.h>

#ifdef __AVR__
// Keep the 256-byte constant table in flash on the ATmega (only 2 KB of RAM).
#include <avr/pgmspace.h>
#define K_TABLE_ATTR PROGMEM
#define K_AT(i) pgm_read_dword(&K[i])
#else
#define K_TABLE_ATTR
#define K_AT(i) K[i]
#endif

namespace netcore {

static const uint32_t K[64] K_TABLE_ATTR = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
};

static inline uint32_t rotr(uint32_t x, uint8_t n) { return (x >> n) | (x << (32 - n)); }

void Sha256::reset() {
  h_[0] = 0x6a09e667;
  h_[1] = 0xbb67ae85;
  h_[2] = 0x3c6ef372;
  h_[3] = 0xa54ff53a;
  h_[4] = 0x510e527f;
  h_[5] = 0x9b05688c;
  h_[6] = 0x1f83d9ab;
  h_[7] = 0x5be0cd19;
  bytes_ = 0;
  used_ = 0;
}

void Sha256::block(const uint8_t* p) {
  uint32_t w[16];
  for (uint8_t i = 0; i < 16; i++) {
    w[i] = ((uint32_t)p[4 * i] << 24) | ((uint32_t)p[4 * i + 1] << 16) | ((uint32_t)p[4 * i + 2] << 8) |
           (uint32_t)p[4 * i + 3];
  }
  uint32_t a = h_[0], b = h_[1], c = h_[2], d = h_[3], e = h_[4], f = h_[5], g = h_[6], h = h_[7];
  for (uint8_t i = 0; i < 64; i++) {
    uint32_t wi;
    if (i < 16) {
      wi = w[i];
    } else {
      // Rolling 16-word message schedule keeps RAM use small on AVR.
      uint32_t w15 = w[(i + 1) & 15], w2 = w[(i + 14) & 15];
      uint32_t s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >> 3);
      uint32_t s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >> 10);
      wi = w[i & 15] = w[i & 15] + s0 + w[(i + 9) & 15] + s1;
    }
    uint32_t S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
    uint32_t ch = (e & f) ^ (~e & g);
    uint32_t t1 = h + S1 + ch + K_AT(i) + wi;
    uint32_t S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
    uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
    uint32_t t2 = S0 + maj;
    h = g;
    g = f;
    f = e;
    e = d + t1;
    d = c;
    c = b;
    b = a;
    a = t1 + t2;
  }
  h_[0] += a;
  h_[1] += b;
  h_[2] += c;
  h_[3] += d;
  h_[4] += e;
  h_[5] += f;
  h_[6] += g;
  h_[7] += h;
}

void Sha256::update(const void* data, size_t len) {
  const uint8_t* p = (const uint8_t*)data;
  bytes_ += len;
  while (len > 0) {
    size_t n = kBlockLen - used_;
    if (n > len) n = len;
    memcpy(buf_ + used_, p, n);
    used_ = (uint8_t)(used_ + n);
    p += n;
    len -= n;
    if (used_ == kBlockLen) {
      block(buf_);
      used_ = 0;
    }
  }
}

void Sha256::finish(uint8_t out[kDigestLen]) {
  uint64_t bits = bytes_ * 8;
  uint8_t pad = 0x80;
  update(&pad, 1);
  pad = 0;
  while (used_ != 56) update(&pad, 1);
  uint8_t len[8];
  for (uint8_t i = 0; i < 8; i++) len[i] = (uint8_t)(bits >> (56 - 8 * i));
  update(len, 8);
  for (uint8_t i = 0; i < 8; i++) {
    out[4 * i] = (uint8_t)(h_[i] >> 24);
    out[4 * i + 1] = (uint8_t)(h_[i] >> 16);
    out[4 * i + 2] = (uint8_t)(h_[i] >> 8);
    out[4 * i + 3] = (uint8_t)h_[i];
  }
  reset();
}

// Kept out of line so its Sha256 context is only on the stack while a long
// key is being hashed (matters on the 2 KB ATmega used for unit tests).
static void __attribute__((noinline)) hashKey(const void* key, size_t keyLen, uint8_t* out) {
  Sha256 kh;
  kh.update(key, keyLen);
  kh.finish(out);
}

HmacSha256::HmacSha256(const void* key, size_t keyLen) {
  // opad_ first holds the zero-padded key, then is turned into the two pads
  // in place, so no second 64-byte buffer is needed.
  memset(opad_, 0, sizeof(opad_));
  if (keyLen > Sha256::kBlockLen) {
    hashKey(key, keyLen, opad_);
  } else {
    memcpy(opad_, key, keyLen);
  }
  for (uint8_t i = 0; i < Sha256::kBlockLen; i++) opad_[i] ^= 0x36;
  inner_.update(opad_, sizeof(opad_));
  for (uint8_t i = 0; i < Sha256::kBlockLen; i++) opad_[i] ^= (uint8_t)(0x36 ^ 0x5c);
}

void HmacSha256::finish(uint8_t out[Sha256::kDigestLen]) {
  uint8_t ih[Sha256::kDigestLen];
  inner_.finish(ih);
  Sha256 outer;
  outer.update(opad_, sizeof(opad_));
  outer.update(ih, sizeof(ih));
  outer.finish(out);
  memset(opad_, 0, sizeof(opad_));
}

void toHex(const uint8_t* data, size_t len, char* out) {
  static const char digits[] = "0123456789abcdef";
  for (size_t i = 0; i < len; i++) {
    out[2 * i] = digits[data[i] >> 4];
    out[2 * i + 1] = digits[data[i] & 15];
  }
  out[2 * len] = '\0';
}

bool equalConstantTime(const char* a, const char* b) {
  size_t la = strlen(a), lb = strlen(b);
  if (la != lb) return false;
  uint8_t diff = 0;
  for (size_t i = 0; i < la; i++) diff |= (uint8_t)(a[i] ^ b[i]);
  return diff == 0;
}

}  // namespace netcore
