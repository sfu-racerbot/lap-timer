// NetCore unit tests, part 3: JSON encoding, sync response parsing and
// reconnect backoff.
//
// Runs in the simavr ATmega328P emulator (pio test -e simavr) because NetCore
// is portable C++; the ESP32 build compiles the same sources.
#include <Arduino.h>
#include <string.h>
#ifdef __AVR__
#include <avr/sleep.h>
#endif
#include <unity.h>

#include "NetProtocol.h"
#include "Outbox.h"
#include "Sha256.h"

using namespace netcore;


void setUp() {}
void tearDown() {}

static OutEvent ev(OutType type, uint32_t lap = 0) {
  OutEvent e;
  memset(&e, 0, sizeof(e));
  e.type = type;
  e.sid = 77;
  e.lap = lap;
  e.t = 1000000ULL * lap;
  e.us = 500000;
  return e;
}

void test_encode_lap_event() {
  char buf[160];
  JsonWriter w(buf, sizeof(buf));
  OutEvent e = ev(OutType::Lap, 3);
  e.boot = 2;
  e.eid = 11;
  e.t = 4296152331ULL * 10;  // > 32 bits
  e.us = 11873216;
  encodeEvent(w, e);
  TEST_ASSERT_TRUE(w.ok());
  TEST_ASSERT_EQUAL_STRING(
      "{\"type\":\"lap\",\"eid\":11,\"boot\":2,\"sid\":77,\"lap\":3,\"t\":42961523310,\"us\":11873216}", buf);
}

void test_encode_ack_and_finish() {
  char buf[160];
  JsonWriter w(buf, sizeof(buf));
  OutEvent a = ev(OutType::Ack);
  a.id = 42;
  strcpy(a.code, "start");
  strcpy(a.err, "busy");
  a.flag = 0;
  encodeEvent(w, a);
  TEST_ASSERT_EQUAL_STRING("{\"type\":\"ack\",\"eid\":0,\"boot\":0,\"id\":42,\"cmd\":\"start\",\"ok\":false,\"err\":\"busy\"}", buf);

  w.reset();
  OutEvent f = ev(OutType::Finish, 5);
  f.t = 9000000;
  f.us = 8000000;
  strcpy(f.code, "laps");
  encodeEvent(w, f);
  TEST_ASSERT_EQUAL_STRING(
      "{\"type\":\"finish\",\"eid\":0,\"boot\":0,\"sid\":77,\"laps\":5,\"t\":9000000,\"us\":8000000,\"why\":\"laps\"}", buf);
}

void test_json_writer_escapes_and_never_overflows() {
  char buf[32];
  JsonWriter w(buf, sizeof(buf));
  w.beginObject();
  w.str("s", "a\"b\\c\n");
  w.endObject();
  TEST_ASSERT_TRUE(w.ok());
  TEST_ASSERT_EQUAL_STRING("{\"s\":\"a\\\"b\\\\c\\u000a\"}", buf);

  char tiny[10];
  JsonWriter t(tiny, sizeof(tiny));
  t.beginObject();
  t.str("key", "a long value that does not fit");
  t.endObject();
  TEST_ASSERT_FALSE(t.ok());
  TEST_ASSERT_TRUE(strlen(tiny) < sizeof(tiny));
}

void test_json_nested_array() {
  char buf[64];
  JsonWriter w(buf, sizeof(buf));
  w.beginObject();
  w.u32("a", 1);
  w.beginArray("e");
  w.beginObject();
  w.u32("x", 2);
  w.endObject();
  w.beginObject();
  w.i32("y", -3);
  w.endObject();
  w.endArray();
  w.boolean("z", true);
  w.endObject();
  TEST_ASSERT_EQUAL_STRING("{\"a\":1,\"e\":[{\"x\":2},{\"y\":-3}],\"z\":true}", buf);
}

void test_parse_sync_header() {
  SyncHeader h;
  TEST_ASSERT_TRUE(parseSyncHeader(
      "{\"type\":\"sync\",\"ok\":true,\"epoch\":81,\"ack_boot\":3,\"ack_eid\":17,\"time\":1765900000,\"poll_ms\":1000}", h));
  TEST_ASSERT_TRUE(h.ok);
  TEST_ASSERT_TRUE(h.hasAck);
  TEST_ASSERT_EQUAL_UINT32(81, h.epoch);
  TEST_ASSERT_EQUAL_UINT32(3, h.ackBoot);
  TEST_ASSERT_EQUAL_UINT32(17, h.ackEid);
  TEST_ASSERT_EQUAL_UINT32(1765900000UL, h.time);
  TEST_ASSERT_EQUAL_UINT32(1000, h.pollMs);

  TEST_ASSERT_TRUE(parseSyncHeader("{\"type\":\"sync\",\"ok\":true,\"time\":5}", h));
  TEST_ASSERT_FALSE(h.hasAck);
}

void test_parse_error_header_and_garbage() {
  SyncHeader h;
  TEST_ASSERT_TRUE(parseSyncHeader("{\"type\":\"error\",\"error\":\"clock_skew\",\"time\":1765900123}", h));
  TEST_ASSERT_FALSE(h.ok);
  TEST_ASSERT_EQUAL_STRING("clock_skew", h.error);
  TEST_ASSERT_EQUAL_UINT32(1765900123UL, h.time);
  TEST_ASSERT_FALSE(parseSyncHeader("<html>502 Bad Gateway</html>", h));
  TEST_ASSERT_FALSE(parseSyncHeader("{\"type\":\"sync\"}", h));  // ok missing
}

void test_next_line_splits_body() {
  char body[] = "{\"type\":\"sync\",\"ok\":true}\r\n{\"cmd\":\"stop\",\"id\":5}\n\n{\"cmd\":\"reset\",\"id\":6}";
  char* cur = body;
  TEST_ASSERT_EQUAL_STRING("{\"type\":\"sync\",\"ok\":true}", nextLine(cur));
  TEST_ASSERT_EQUAL_STRING("{\"cmd\":\"stop\",\"id\":5}", nextLine(cur));
  TEST_ASSERT_EQUAL_STRING("{\"cmd\":\"reset\",\"id\":6}", nextLine(cur));
  TEST_ASSERT_NULL(nextLine(cur));
}

void test_backoff_grows_and_caps() {
  Backoff b(500, 30000);
  // Ceiling doubles per attempt: 500, 1000, 2000, ... capped at 30000.
  // The delay is drawn from [ceiling/2, ceiling].
  TEST_ASSERT_EQUAL_UINT32(250, b.next(0));     // attempt 0: [250, 500]
  TEST_ASSERT_EQUAL_UINT32(1000, b.next(500));  // attempt 1: [500, 1000], 500 + 500 % 501
  TEST_ASSERT_EQUAL_UINT32(1000, b.next(0));    // attempt 2: [1000, 2000]
  for (uint8_t i = 0; i < 20; i++) TEST_ASSERT_TRUE(b.next(0xFFFFFFFFUL) <= 30000);
  // Long since capped: every delay is in [15000, 30000].
  TEST_ASSERT_EQUAL_UINT32(15000, b.next(0));
  TEST_ASSERT_EQUAL_UINT32(30000, b.next(15000));
  b.reset();
  TEST_ASSERT_EQUAL(0, b.attempts());
  TEST_ASSERT_EQUAL_UINT32(250, b.next(0));
}

void setup() {
  delay(100);
  UNITY_BEGIN();
  RUN_TEST(test_encode_lap_event);
  RUN_TEST(test_encode_ack_and_finish);
  RUN_TEST(test_json_writer_escapes_and_never_overflows);
  RUN_TEST(test_json_nested_array);
  RUN_TEST(test_parse_sync_header);
  RUN_TEST(test_parse_error_header_and_garbage);
  RUN_TEST(test_next_line_splits_body);
  RUN_TEST(test_backoff_grows_and_caps);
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
