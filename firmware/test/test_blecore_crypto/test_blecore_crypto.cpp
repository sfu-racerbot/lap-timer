// BleCore unit tests, part 1: SHA-256/HMAC, PBKDF2 and the Bluetooth
// race-control challenge (cross-checked against Node's crypto module and the
// dashboard's WebCrypto implementation, dashboard/tests/bleAuth.test.ts).
//
// Runs in the simavr ATmega328P emulator (pio test -e simavr) because BleCore
// is portable C++; the ESP32 build compiles the same sources. The ATmega has
// only 2 KB of RAM, so result buffers are shared statics and test inputs are
// generated in small chunks rather than held in large arrays.
#include <Arduino.h>
#include <string.h>
#ifdef __AVR__
#include <avr/sleep.h>
#endif
#include <unity.h>

#include "BleAuth.h"
#include "Sha256.h"

using namespace blecore;

void setUp() {}
void tearDown() {}

static uint8_t digest[32];
static char hex[65];
static char sig[65];

// Expected digests live in flash on the ATmega: as RAM string literals they
// would leave too little stack for SHA-256 (2 KB of RAM in total).
#ifdef __AVR__
#include <avr/pgmspace.h>
#else
#define PROGMEM
#define strcpy_P strcpy
#endif
static char expectBuf[65];
#define EXPECT_HEX(lit, actual)                      \
  do {                                               \
    static const char e_[] PROGMEM = lit;            \
    strcpy_P(expectBuf, e_);                         \
    TEST_ASSERT_EQUAL_STRING(expectBuf, (actual));   \
  } while (0)

static const char* digestHex() {
  toHex(digest, sizeof(digest), hex);
  return hex;
}

void test_sha256_abc() {
  Sha256 h;
  h.update("abc", 3);
  h.finish(digest);
  EXPECT_HEX("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", digestHex());
}

// Feeds the 200-byte pattern 'a'..'z' repeating, `chunk` bytes per update().
static void feedPattern(Sha256& h, uint8_t chunk) {
  char buf[16];
  for (uint8_t pos = 0; pos < 200;) {
    uint8_t n = (uint8_t)(200 - pos < chunk ? 200 - pos : chunk);
    for (uint8_t i = 0; i < n; i++) buf[i] = (char)('a' + (pos + i) % 26);
    h.update(buf, n);
    pos = (uint8_t)(pos + n);
  }
}

void test_sha256_multiblock_split_updates() {
  // 200 bytes span four blocks; different update sizes must agree.
  Sha256 h;
  feedPattern(h, 1);
  h.finish(digest);
  uint8_t first[8];
  memcpy(first, digest, sizeof(first));
  feedPattern(h, 13);
  h.finish(digest);
  TEST_ASSERT_EQUAL_MEMORY(first, digest, sizeof(first));
  feedPattern(h, 16);
  h.finish(digest);
  TEST_ASSERT_EQUAL_MEMORY(first, digest, sizeof(first));
}

void test_hmac_rfc4231_case1() {
  uint8_t key[20];
  memset(key, 0x0b, sizeof(key));
  HmacSha256 m(key, sizeof(key));
  m.update("Hi There", 8);
  m.finish(digest);
  EXPECT_HEX("b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7", digestHex());
}

void test_hmac_long_key_is_hashed() {
  char key[100];
  memset(key, 'x', sizeof(key));
  HmacSha256 m(key, sizeof(key));
  m.update("long key", 8);
  m.finish(digest);
  EXPECT_HEX("dbba33ec73d9bbf8081439398dd2e059f977d92e49329eee188d0ffe55d3bfbb", digestHex());
}

// RFC 7914 section 11 / RFC 8018 PBKDF2-HMAC-SHA256, P="passwd", S="salt", c=1.
void test_pbkdf2_rfc7914_vector_two_blocks() {
  static uint8_t out[64];  // static: keep the stack free for SHA-256
  pbkdf2Sha256((const uint8_t*)"passwd", 6, (const uint8_t*)"salt", 4, 1, out, sizeof(out));
  toHex(out, 32, hex);
  EXPECT_HEX("55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc", hex);
  toHex(out + 32, 32, hex);
  EXPECT_HEX("49ca9cccf179b645991664b39d77ef317c71b845b1e30bd509112041d3a19783", hex);
}

void test_pbkdf2_iterations_are_chained() {
  pbkdf2Sha256((const uint8_t*)"password", 8, (const uint8_t*)"salt", 4, 2, digest, sizeof(digest));
  EXPECT_HEX("ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43", digestHex());
}

static const uint8_t kSalt[16] = {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15};
static const char kNonce[] = "00112233445566778899aabbccddeeff";

// Same vector as dashboard/tests/bleAuth.test.ts: device and browser must agree.
void test_auth_mac_matches_dashboard_vector() {
  pbkdf2Sha256((const uint8_t*)"race-control-42", 15, kSalt, sizeof(kSalt), 3, digest, sizeof(digest));
  EXPECT_HEX("44bed166d0a6371d5074e6d3357847a13b4f18b8ace916e88e4b4ebcc08ce1d5", digestHex());
  authMac(digest, kNonce, sig);
  EXPECT_HEX("4e909f6a79d80c886bee82861fa763dacf900f345e9bc328916c083aa51398fa", sig);
}

void test_auth_mac_rejects_wrong_passcode_and_nonce() {
  pbkdf2Sha256((const uint8_t*)"race-control-42", 15, kSalt, sizeof(kSalt), 3, digest, sizeof(digest));
  authMac(digest, kNonce, sig);
  pbkdf2Sha256((const uint8_t*)"race-control-43", 15, kSalt, sizeof(kSalt), 3, digest, sizeof(digest));
  authMac(digest, kNonce, hex);
  TEST_ASSERT_FALSE(equalConstantTime(sig, hex));
  pbkdf2Sha256((const uint8_t*)"race-control-42", 15, kSalt, sizeof(kSalt), 3, digest, sizeof(digest));
  authMac(digest, "00112233445566778899aabbccddeef0", hex);
  TEST_ASSERT_FALSE(equalConstantTime(sig, hex));
  authMac(digest, kNonce, hex);
  TEST_ASSERT_TRUE(equalConstantTime(sig, hex));
  TEST_ASSERT_FALSE(equalConstantTime("ab", "abc"));
}

void test_passcode_rules() {
  TEST_ASSERT_TRUE(passcodeValid("race-control-42"));
  TEST_ASSERT_TRUE(passcodeValid("12345678"));
  TEST_ASSERT_FALSE(passcodeValid("1234567"));  // too short
  TEST_ASSERT_FALSE(passcodeValid("has\"quote1"));
  TEST_ASSERT_FALSE(passcodeValid("back\\slash1"));
  TEST_ASSERT_FALSE(passcodeValid("tab\there12"));
  static char longPass[66];
  memset(longPass, 'p', 64);
  longPass[64] = '\0';
  TEST_ASSERT_TRUE(passcodeValid(longPass));  // 64
  longPass[64] = 'p';
  longPass[65] = '\0';
  TEST_ASSERT_FALSE(passcodeValid(longPass));  // 65
}

void test_auth_limiter_locks_out_and_backs_off() {
  AuthLimiter l;
  for (uint8_t i = 0; i < AuthLimiter::kFreeAttempts; i++) {
    TEST_ASSERT_FALSE(l.locked(1000));
    l.failure(1000);
  }
  TEST_ASSERT_FALSE(l.locked(1000));  // the free attempts never lock
  l.failure(1000);                    // 6th failure: 30 s
  TEST_ASSERT_TRUE(l.locked(1000));
  TEST_ASSERT_EQUAL_UINT32(30000UL, l.lockRemainingMs(1000));
  TEST_ASSERT_TRUE(l.locked(30999));
  TEST_ASSERT_FALSE(l.locked(31000));
  l.failure(31000);  // 7th: 60 s
  TEST_ASSERT_EQUAL_UINT32(60000UL, l.lockRemainingMs(31000));
  for (uint8_t i = 0; i < 10; i++) l.failure(100000);
  TEST_ASSERT_EQUAL_UINT32(AuthLimiter::kMaxLockMs, l.lockRemainingMs(100000));  // capped at 10 min
  l.success();
  // A lock that spans the millis() rollover (49.7 days) still lasts 30 s.
  const uint32_t nearWrap = 4294960000UL;
  for (uint8_t i = 0; i <= AuthLimiter::kFreeAttempts; i++) l.failure(nearWrap);
  TEST_ASSERT_TRUE(l.locked((uint32_t)(nearWrap + 20000UL)));   // wrapped to 12704
  TEST_ASSERT_FALSE(l.locked((uint32_t)(nearWrap + 30000UL)));  // wrapped to 22704
  l.success();
  TEST_ASSERT_FALSE(l.locked(100000));
  TEST_ASSERT_EQUAL_UINT16(0, l.failures());
}

void setup() {
  delay(100);
  UNITY_BEGIN();
  RUN_TEST(test_sha256_abc);
  RUN_TEST(test_sha256_multiblock_split_updates);
  RUN_TEST(test_hmac_rfc4231_case1);
  RUN_TEST(test_hmac_long_key_is_hashed);
  RUN_TEST(test_pbkdf2_rfc7914_vector_two_blocks);
  RUN_TEST(test_pbkdf2_iterations_are_chained);
  RUN_TEST(test_auth_mac_matches_dashboard_vector);
  RUN_TEST(test_auth_mac_rejects_wrong_passcode_and_nonce);
  RUN_TEST(test_passcode_rules);
  RUN_TEST(test_auth_limiter_locks_out_and_backs_off);
  UNITY_END();
#ifdef __AVR__
  // Sleeping with interrupts disabled makes simavr exit cleanly.
  Serial.flush();
  cli();
  sleep_enable();
  sleep_cpu();
#endif
}

void loop() {}
