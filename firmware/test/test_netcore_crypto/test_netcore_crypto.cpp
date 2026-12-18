// NetCore unit tests, part 1: SHA-256/HMAC and request signing (cross-checked
// against the backend's Node implementation).
//
// Runs in the simavr ATmega328P emulator (pio test -e simavr) because NetCore
// is portable C++; the ESP32 build compiles the same sources. The ATmega has
// only 2 KB of RAM, so result buffers are shared statics and test inputs are
// generated in small chunks rather than held in large arrays.
#include <Arduino.h>
#include <string.h>
#ifdef __AVR__
#include <avr/sleep.h>
#endif
#include <unity.h>

#include "NetProtocol.h"
#include "Sha256.h"

using namespace netcore;

void setUp() {}
void tearDown() {}

static uint8_t digest[32];
static char hex[65];
static char sig[65];

static const char* digestHex() {
  toHex(digest, sizeof(digest), hex);
  return hex;
}

void test_sha256_abc() {
  Sha256 h;
  h.update("abc", 3);
  h.finish(digest);
  TEST_ASSERT_EQUAL_STRING("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", digestHex());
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
  TEST_ASSERT_EQUAL_STRING("b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7", digestHex());
}

void test_hmac_long_key_is_hashed() {
  char key[100];
  memset(key, 'x', sizeof(key));
  HmacSha256 m(key, sizeof(key));
  m.update("long key", 8);
  m.finish(digest);
  TEST_ASSERT_EQUAL_STRING("dbba33ec73d9bbf8081439398dd2e059f977d92e49329eee188d0ffe55d3bfbb", digestHex());
}

// Same vector as backend/test/auth.test.ts: firmware and backend must agree.
void test_sign_request_matches_backend_vector() {
  const char* body = "{\"dev\":\"lt-01\",\"events\":[]}";
  signRequest("test-device-secret", "POST", "/api/v1/device/sync", 1765900000UL, body, strlen(body), sig);
  TEST_ASSERT_EQUAL_STRING("43b093e815d022140c0859efe7227dc1a1d06c9d8d74659dfce60cc3bb579288", sig);
  const char* resp = "{\"type\":\"sync\",\"ok\":true}\n";
  signResponse("test-device-secret", sig, resp, strlen(resp), hex);
  TEST_ASSERT_EQUAL_STRING("36605f1a718157bb4a67d89d07676fcdd4b418d9bf14b92c9e3871d4c9dbd29f", hex);
}

void test_signature_changes_with_body_and_time() {
  signRequest("k", "POST", "/p", 100, "x", 1, sig);
  signRequest("k", "POST", "/p", 101, "x", 1, hex);
  TEST_ASSERT_FALSE(equalConstantTime(sig, hex));
  signRequest("k", "POST", "/p", 100, "y", 1, hex);
  TEST_ASSERT_FALSE(equalConstantTime(sig, hex));
  signRequest("k", "POST", "/p", 100, "x", 1, hex);
  TEST_ASSERT_TRUE(equalConstantTime(sig, hex));
  TEST_ASSERT_FALSE(equalConstantTime("ab", "abc"));
}

void setup() {
  delay(100);
  UNITY_BEGIN();
  RUN_TEST(test_sha256_abc);
  RUN_TEST(test_sha256_multiblock_split_updates);
  RUN_TEST(test_hmac_rfc4231_case1);
  RUN_TEST(test_hmac_long_key_is_hashed);
  RUN_TEST(test_sign_request_matches_backend_vector);
  RUN_TEST(test_signature_changes_with_body_and_time);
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
