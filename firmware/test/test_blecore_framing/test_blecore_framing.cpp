// BleCore unit tests, part 2: Bluetooth LE message fragmentation and
// reassembly (default 20-byte ATT payload, larger MTUs, lost, duplicated,
// malformed and oversize frames), the notification queue and the JSON writer.
//
// Runs in the simavr ATmega328P emulator (pio test -e simavr); the ESP32
// build compiles the same sources. The dashboard mirrors the framing in
// dashboard/src/protocol/bleFraming.ts and tests it the same way.
#include <Arduino.h>
#include <string.h>
#ifdef __AVR__
#include <avr/sleep.h>
#endif
#include <unity.h>

#include "BleFraming.h"
#include "JsonWriter.h"
#include "TxQueue.h"

using namespace blecore;

void setUp() {}
void tearDown() {}

static const char kLap[] =
    "{\"type\":\"lap\",\"seq\":42,\"sid\":3735928559,\"lap\":7,\"t\":42961523310,\"us\":12345678}";

// Sized for kLap at 20-byte frames: the ATmega used for these tests has 2 KB of RAM.
static uint8_t frames[6][20];
static size_t frameLen[6];
static char rxBuf[96];

// Splits `msg` with the given ATT payload size; returns the frame count.
static uint8_t encodeAll(FrameEncoder& enc, const char* msg, size_t maxFrame) {
  size_t len = strlen(msg), off = 0, used;
  uint8_t n = 0;
  while (off < len && n < 6) {
    frameLen[n] = enc.build((const uint8_t*)msg, len, off, maxFrame, frames[n], used);
    enc.commit();
    off += used;
    n++;
  }
  return n;
}

void test_default_mtu_splits_into_20_byte_frames() {
  FrameEncoder enc;
  uint8_t n = encodeAll(enc, kLap, kDefaultAttPayload);
  size_t len = strlen(kLap);
  TEST_ASSERT_EQUAL_UINT8((len + 18) / 19, n);  // 19 payload bytes per frame
  for (uint8_t i = 0; i < n; i++) {
    TEST_ASSERT_TRUE(frameLen[i] <= kDefaultAttPayload);
    TEST_ASSERT_EQUAL_UINT8(i, frames[i][0] & kFrameCounterMask);
    TEST_ASSERT_EQUAL(i == 0, (frames[i][0] & kFrameStart) != 0);
    TEST_ASSERT_EQUAL(i == n - 1, (frames[i][0] & kFrameEnd) != 0);
  }
  FrameAssembler a(rxBuf, sizeof(rxBuf));
  for (uint8_t i = 0; i + 1 < n; i++) TEST_ASSERT_EQUAL(FrameResult::Pending, a.push(frames[i], frameLen[i]));
  TEST_ASSERT_EQUAL(FrameResult::Complete, a.push(frames[n - 1], frameLen[n - 1]));
  TEST_ASSERT_EQUAL_STRING(kLap, a.message());
  TEST_ASSERT_EQUAL(len, a.length());
}

void test_single_frame_message_with_large_mtu() {
  FrameEncoder enc;
  static uint8_t big[96];
  size_t used;
  size_t len = strlen(kLap);
  size_t n = enc.build((const uint8_t*)kLap, len, 0, sizeof(big), big, used);  // e.g. MTU 99
  TEST_ASSERT_EQUAL(len + 1, n);
  TEST_ASSERT_EQUAL_HEX8(kFrameStart | kFrameEnd, big[0]);
  FrameAssembler a(rxBuf, sizeof(rxBuf));
  TEST_ASSERT_EQUAL(FrameResult::Complete, a.push(big, n));
  TEST_ASSERT_EQUAL_STRING(kLap, a.message());
}

void test_counter_wraps_after_64_frames() {
  FrameEncoder enc;
  FrameAssembler a(rxBuf, sizeof(rxBuf));
  uint8_t f[4];
  size_t used;
  for (uint16_t i = 0; i < 200; i++) {
    size_t n = enc.build((const uint8_t*)"{}", 2, 0, 20, f, used);
    enc.commit();
    TEST_ASSERT_EQUAL(FrameResult::Complete, a.push(f, n));
  }
  TEST_ASSERT_EQUAL_UINT32(0, a.lostFrames());
  TEST_ASSERT_EQUAL_UINT8(200 % 64, enc.counter());
}

void test_lost_middle_frame_drops_only_that_message() {
  FrameEncoder enc;
  uint8_t n = encodeAll(enc, kLap, 20);
  TEST_ASSERT_TRUE(n >= 3);
  FrameAssembler a(rxBuf, sizeof(rxBuf));
  for (uint8_t i = 0; i < n; i++) {
    if (i == 1) continue;  // lost notification
    FrameResult r = a.push(frames[i], frameLen[i]);
    TEST_ASSERT_TRUE(r != FrameResult::Complete);
  }
  TEST_ASSERT_EQUAL_UINT32(1, a.lostFrames());
  // The next message is received intact.
  n = encodeAll(enc, "{\"type\":\"hb\",\"seq\":43}", 20);
  for (uint8_t i = 0; i + 1 < n; i++) a.push(frames[i], frameLen[i]);
  TEST_ASSERT_EQUAL(FrameResult::Complete, a.push(frames[n - 1], frameLen[n - 1]));
  TEST_ASSERT_EQUAL_STRING("{\"type\":\"hb\",\"seq\":43}", a.message());
}

void test_lost_end_frame_then_next_start_recovers() {
  FrameEncoder enc;
  uint8_t n = encodeAll(enc, kLap, 20);
  FrameAssembler a(rxBuf, sizeof(rxBuf));
  for (uint8_t i = 0; i + 1 < n; i++) a.push(frames[i], frameLen[i]);  // END lost
  uint8_t m = encodeAll(enc, "{\"a\":1}", 20);
  TEST_ASSERT_EQUAL_UINT8(1, m);
  TEST_ASSERT_EQUAL(FrameResult::Complete, a.push(frames[0], frameLen[0]));
  TEST_ASSERT_EQUAL_STRING("{\"a\":1}", a.message());
  TEST_ASSERT_EQUAL_UINT32(1, a.lostFrames());
}

void test_duplicated_frame_is_detected() {
  FrameEncoder enc;
  uint8_t n = encodeAll(enc, kLap, 20);
  FrameAssembler a(rxBuf, sizeof(rxBuf));
  a.push(frames[0], frameLen[0]);
  a.push(frames[1], frameLen[1]);
  a.push(frames[1], frameLen[1]);  // duplicate: counter goes backwards
  for (uint8_t i = 2; i < n; i++) TEST_ASSERT_TRUE(a.push(frames[i], frameLen[i]) != FrameResult::Complete);
  // Never a corrupted message: a doubled fragment cannot complete one.
  TEST_ASSERT_EQUAL_UINT32(1, a.lostFrames());
}

void test_malformed_frames_are_ignored() {
  FrameAssembler a(rxBuf, sizeof(rxBuf));
  TEST_ASSERT_EQUAL(FrameResult::Ignored, a.push(frames[0], 0));  // empty
  uint8_t cont[3] = {0x05, 'x', 'y'};                            // continuation without START
  TEST_ASSERT_EQUAL(FrameResult::Ignored, a.push(cont, 3));
  TEST_ASSERT_EQUAL_UINT32(2, a.malformed());
  uint8_t ok[4] = {(uint8_t)(kFrameStart | kFrameEnd | 0x06), '{', '}', 0};
  TEST_ASSERT_EQUAL(FrameResult::Complete, a.push(ok, 3));
  TEST_ASSERT_EQUAL_STRING("{}", a.message());
}

void test_oversize_message_is_dropped_whole() {
  static char small[16];
  FrameAssembler a(small, sizeof(small));
  FrameEncoder enc;
  uint8_t n = encodeAll(enc, kLap, 20);
  for (uint8_t i = 0; i < n; i++) TEST_ASSERT_EQUAL(FrameResult::Ignored, a.push(frames[i], frameLen[i]));
  TEST_ASSERT_EQUAL_UINT32(1, a.oversize());
  TEST_ASSERT_EQUAL_UINT32(0, a.malformed());  // the tail is not double counted
  uint8_t m = encodeAll(enc, "{\"b\":2}", 20);
  TEST_ASSERT_EQUAL(FrameResult::Complete, a.push(frames[m - 1], frameLen[m - 1]));
  TEST_ASSERT_EQUAL_STRING("{\"b\":2}", a.message());
}

void test_reset_starts_a_new_connection() {
  FrameEncoder enc;
  FrameAssembler a(rxBuf, sizeof(rxBuf));
  uint8_t n = encodeAll(enc, kLap, 20);
  a.push(frames[0], frameLen[0]);
  a.reset();
  enc.reset();
  n = encodeAll(enc, "{\"c\":3}", 20);
  TEST_ASSERT_EQUAL(FrameResult::Complete, a.push(frames[n - 1], frameLen[n - 1]));
  TEST_ASSERT_EQUAL_UINT32(0, a.lostFrames());
}

void test_build_rejects_tiny_frames() {
  FrameEncoder enc;
  uint8_t f[2];
  size_t used = 99;
  TEST_ASSERT_EQUAL(0, enc.build((const uint8_t*)"{}", 2, 0, 1, f, used));
  TEST_ASSERT_EQUAL(0, used);
  TEST_ASSERT_EQUAL(0, enc.build((const uint8_t*)"{}", 2, 2, 20, f, used));  // nothing left
}

// ------------------------------------------------------------------ TxQueue

void test_txqueue_fifo_and_wraparound() {
  static uint8_t store[40];
  TxQueue q(store, sizeof(store));
  uint8_t out[20];
  for (uint8_t round = 0; round < 10; round++) {
    TEST_ASSERT_TRUE(q.push("abcdefghij", 10));  // 12 bytes each
    TEST_ASSERT_TRUE(q.push("0123456789", 10));
    TEST_ASSERT_EQUAL(10, q.copyFront(0, out, sizeof(out)));
    TEST_ASSERT_EQUAL_MEMORY("abcdefghij", out, 10);
    q.pop();
    TEST_ASSERT_EQUAL(4, q.copyFront(6, out, sizeof(out)));
    TEST_ASSERT_EQUAL_MEMORY("6789", out, 4);
    q.pop();
    TEST_ASSERT_TRUE(q.empty());
  }
  TEST_ASSERT_EQUAL_UINT32(0, q.dropped());
}

void test_txqueue_drops_whole_messages_when_full() {
  static uint8_t store[30];
  TxQueue q(store, sizeof(store));
  TEST_ASSERT_TRUE(q.push("0123456789", 10));
  TEST_ASSERT_TRUE(q.push("0123456789", 10));
  TEST_ASSERT_FALSE(q.push("01234567", 8));  // needs 10, 6 free
  TEST_ASSERT_EQUAL_UINT32(1, q.dropped());
  TEST_ASSERT_EQUAL(2, q.count());
  TEST_ASSERT_TRUE(q.push("0123", 4));  // still fits exactly
  TEST_ASSERT_EQUAL(30, q.used());
  TEST_ASSERT_FALSE(q.push("", 0));
  q.clear();
  TEST_ASSERT_TRUE(q.empty());
  TEST_ASSERT_EQUAL(0, q.frontLength());
}

// ------------------------------------------------------------------ JsonWriter

void test_json_writer_escapes_and_bounds() {
  static char buf[80];  // the expected text is 71 bytes
  JsonWriter w(buf, sizeof(buf));
  w.beginObject();
  w.str("type", "err");
  w.u64("t", 42961523310ULL);
  w.i32("n", -5);
  w.boolean("ok", false);
  w.str("s", "a\"b\\c\n");
  w.endObject();
  TEST_ASSERT_TRUE(w.ok());
  TEST_ASSERT_EQUAL_STRING("{\"type\":\"err\",\"t\":42961523310,\"n\":-5,\"ok\":false,\"s\":\"a\\\"b\\\\c\\u000a\"}", buf);

  static char tiny[12];
  JsonWriter t(tiny, sizeof(tiny));
  t.beginObject();
  t.str("type", "overflowing");
  t.endObject();
  TEST_ASSERT_FALSE(t.ok());  // never a truncated message
  TEST_ASSERT_TRUE(strlen(tiny) < sizeof(tiny));
}

void setup() {
  delay(100);
  UNITY_BEGIN();
  RUN_TEST(test_default_mtu_splits_into_20_byte_frames);
  RUN_TEST(test_single_frame_message_with_large_mtu);
  RUN_TEST(test_counter_wraps_after_64_frames);
  RUN_TEST(test_lost_middle_frame_drops_only_that_message);
  RUN_TEST(test_lost_end_frame_then_next_start_recovers);
  RUN_TEST(test_duplicated_frame_is_detected);
  RUN_TEST(test_malformed_frames_are_ignored);
  RUN_TEST(test_oversize_message_is_dropped_whole);
  RUN_TEST(test_reset_starts_a_new_connection);
  RUN_TEST(test_build_rejects_tiny_frames);
  RUN_TEST(test_txqueue_fifo_and_wraparound);
  RUN_TEST(test_txqueue_drops_whole_messages_when_full);
  RUN_TEST(test_json_writer_escapes_and_bounds);
  UNITY_END();
#ifdef __AVR__
  Serial.flush();
  cli();
  sleep_enable();
  sleep_cpu();
#endif
}

void loop() {}
