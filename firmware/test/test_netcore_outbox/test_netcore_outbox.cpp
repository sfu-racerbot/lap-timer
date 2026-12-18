// NetCore unit tests, part 2: the delivery outbox (ordering, acks,
// overflow policy, persistence image).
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

static OutEvent store[6];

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

void test_outbox_assigns_boot_and_sequential_eids() {
  Outbox ob(store, 6);
  ob.setBoot(4);
  TEST_ASSERT_EQUAL_UINT32(1, ob.push(ev(OutType::First)));
  TEST_ASSERT_EQUAL_UINT32(2, ob.push(ev(OutType::Lap, 1)));
  TEST_ASSERT_EQUAL(2, ob.size());
  TEST_ASSERT_EQUAL_UINT32(4, ob.at(1).boot);
  TEST_ASSERT_EQUAL_UINT32(2, ob.at(1).eid);
}

void test_outbox_ack_removes_only_acknowledged() {
  Outbox ob(store, 6);
  ob.setBoot(1);
  for (uint8_t i = 1; i <= 4; i++) ob.push(ev(OutType::Lap, i));
  TEST_ASSERT_EQUAL(2, ob.ack(1, 2));
  TEST_ASSERT_EQUAL(2, ob.size());
  TEST_ASSERT_EQUAL_UINT32(3, ob.at(0).eid);
  // A duplicate ack (retried response) is harmless.
  TEST_ASSERT_EQUAL(0, ob.ack(1, 2));
  // An ack for another boot removes nothing.
  TEST_ASSERT_EQUAL(0, ob.ack(2, 99));
  TEST_ASSERT_EQUAL(2, ob.size());
}

void test_outbox_overflow_drops_non_results_first() {
  Outbox ob(store, 6);
  ob.setBoot(1);
  ob.push(ev(OutType::State));
  ob.push(ev(OutType::Lap, 1));
  ob.push(ev(OutType::Ack));
  ob.push(ev(OutType::Lap, 2));
  ob.push(ev(OutType::Lap, 3));
  ob.push(ev(OutType::Lap, 4));
  ob.push(ev(OutType::Lap, 5));  // drops the State event
  ob.push(ev(OutType::Lap, 6));  // drops the Ack event
  TEST_ASSERT_EQUAL(6, ob.size());
  TEST_ASSERT_EQUAL_UINT32(2, ob.dropped());
  for (uint8_t i = 0; i < 6; i++) {
    TEST_ASSERT_EQUAL(OutType::Lap, ob.at(i).type);
    TEST_ASSERT_EQUAL_UINT32(i + 1, ob.at(i).lap);
  }
  ob.push(ev(OutType::Lap, 7));  // only results left: oldest lap goes
  TEST_ASSERT_EQUAL_UINT32(2, ob.at(0).lap);
  TEST_ASSERT_EQUAL_UINT32(7, ob.at(5).lap);
  TEST_ASSERT_EQUAL_UINT32(3, ob.dropped());
}

void test_outbox_batches_never_mix_boots_and_survive_persistence() {
  static uint8_t image[2 + 1 + 2 + 2 * sizeof(OutEvent)];
  Outbox before(store, 6);
  before.setBoot(3);
  before.push(ev(OutType::Lap, 1));
  before.push(ev(OutType::Lap, 2));
  size_t n = before.writeImage(image, sizeof(image));
  TEST_ASSERT_EQUAL(before.imageSize(), n);

  static OutEvent store2[3];
  Outbox after(store2, 3);
  TEST_ASSERT_TRUE(after.readImage(image, n));
  after.setBoot(4);  // rebooted
  after.push(ev(OutType::Lap, 9));
  TEST_ASSERT_EQUAL(3, after.size());
  TEST_ASSERT_EQUAL(2, after.batchSize(16));  // only boot 3 events
  TEST_ASSERT_EQUAL_UINT32(3, after.at(0).boot);
  TEST_ASSERT_EQUAL(2, after.ack(3, 2));
  TEST_ASSERT_EQUAL(1, after.batchSize(16));
  TEST_ASSERT_EQUAL_UINT32(4, after.at(0).boot);
  TEST_ASSERT_EQUAL_UINT32(1, after.at(0).eid);
}

void test_outbox_rejects_corrupt_image() {
  uint8_t bad[5] = {0x00, 0x00, 1, 0, 0};
  Outbox ob(store, 6);
  ob.setBoot(1);
  ob.push(ev(OutType::Lap, 1));
  TEST_ASSERT_FALSE(ob.readImage(bad, sizeof(bad)));
  TEST_ASSERT_EQUAL(1, ob.size());
  uint8_t shortImg[2] = {0x42, 0x4F};
  TEST_ASSERT_FALSE(ob.readImage(shortImg, sizeof(shortImg)));
}

void setup() {
  delay(100);
  UNITY_BEGIN();
  RUN_TEST(test_outbox_assigns_boot_and_sequential_eids);
  RUN_TEST(test_outbox_ack_removes_only_acknowledged);
  RUN_TEST(test_outbox_overflow_drops_non_results_first);
  RUN_TEST(test_outbox_batches_never_mix_boots_and_survive_persistence);
  RUN_TEST(test_outbox_rejects_corrupt_image);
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
