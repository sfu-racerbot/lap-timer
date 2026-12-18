// CommandParser unit tests. Run with: pio test -e simavr
#include <Arduino.h>
#ifdef __AVR__
#include <avr/sleep.h>
#endif
#include <unity.h>

#include "CommandParser.h"

using namespace lapcore;

void setUp() {}
void tearDown() {}

void test_valid_command() {
  const char* line = "{\"cmd\":\"start\",\"id\":12,\"sid\":4000000000}";
  TEST_ASSERT_TRUE(jsonLooksValid(line));
  char cmd[16];
  TEST_ASSERT_TRUE(jsonGetString(line, "cmd", cmd, sizeof(cmd)));
  TEST_ASSERT_EQUAL_STRING("start", cmd);
  uint32_t v;
  TEST_ASSERT_TRUE(jsonGetUint(line, "id", v));
  TEST_ASSERT_EQUAL_UINT32(12, v);
  TEST_ASSERT_TRUE(jsonGetUint(line, "sid", v));
  TEST_ASSERT_EQUAL_UINT32(4000000000UL, v);
}

void test_whitespace_tolerated() {
  const char* line = "  { \"cmd\" : \"diag\" , \"on\" : true }\r";
  TEST_ASSERT_TRUE(jsonLooksValid(line));
  char cmd[16];
  TEST_ASSERT_TRUE(jsonGetString(line, "cmd", cmd, sizeof(cmd)));
  TEST_ASSERT_EQUAL_STRING("diag", cmd);
  bool on = false;
  TEST_ASSERT_TRUE(jsonGetBool(line, "on", on));
  TEST_ASSERT_TRUE(on);
}

void test_malformed_rejected() {
  TEST_ASSERT_FALSE(jsonLooksValid(""));
  TEST_ASSERT_FALSE(jsonLooksValid("hello"));
  TEST_ASSERT_FALSE(jsonLooksValid("{\"cmd\":\"start\""));      // truncated
  TEST_ASSERT_FALSE(jsonLooksValid("{\"cmd\":\"sta}"));          // open string
  TEST_ASSERT_FALSE(jsonLooksValid("{\"a\":{\"b\":1}}"));        // nested
  TEST_ASSERT_FALSE(jsonLooksValid("{\"a\":[1,2]}"));            // array
  TEST_ASSERT_FALSE(jsonLooksValid("{\"a\":\"x\\\"y\"}"));       // escapes
  TEST_ASSERT_FALSE(jsonLooksValid("\x01\xff{garbage"));
}

void test_number_validation() {
  uint32_t v = 99;
  TEST_ASSERT_FALSE(jsonGetUint("{\"n\":-3}", "n", v));
  TEST_ASSERT_FALSE(jsonGetUint("{\"n\":1.5}", "n", v));
  TEST_ASSERT_FALSE(jsonGetUint("{\"n\":12abc}", "n", v));
  TEST_ASSERT_FALSE(jsonGetUint("{\"n\":4294967296}", "n", v));  // overflow
  TEST_ASSERT_FALSE(jsonGetUint("{\"n\":\"5\"}", "n", v));       // string
  TEST_ASSERT_EQUAL_UINT32(99, v);
  TEST_ASSERT_TRUE(jsonGetUint("{\"n\":4294967295}", "n", v));
  TEST_ASSERT_EQUAL_UINT32(4294967295UL, v);
}

void test_key_not_confused_with_value() {
  // The string value "id" must not be matched as the key "id".
  uint32_t v;
  TEST_ASSERT_FALSE(jsonGetUint("{\"cmd\":\"id\"}", "id", v));
  TEST_ASSERT_TRUE(jsonGetUint("{\"cmd\":\"id\",\"id\":3}", "id", v));
  TEST_ASSERT_EQUAL_UINT32(3, v);
}

void test_missing_key_and_small_buffer() {
  char out[4];
  TEST_ASSERT_FALSE(jsonGetString("{\"x\":\"1\"}", "cmd", out, sizeof(out)));
  TEST_ASSERT_FALSE(jsonGetString("{\"cmd\":\"toolong\"}", "cmd", out, sizeof(out)));
  bool b;
  TEST_ASSERT_FALSE(jsonGetBool("{\"on\":yes}", "on", b));
  TEST_ASSERT_TRUE(jsonGetBool("{\"on\":0}", "on", b));
  TEST_ASSERT_FALSE(b);
}

void setup() {
  delay(100);
  UNITY_BEGIN();
  RUN_TEST(test_valid_command);
  RUN_TEST(test_whitespace_tolerated);
  RUN_TEST(test_malformed_rejected);
  RUN_TEST(test_number_validation);
  RUN_TEST(test_key_not_confused_with_value);
  RUN_TEST(test_missing_key_and_small_buffer);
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
