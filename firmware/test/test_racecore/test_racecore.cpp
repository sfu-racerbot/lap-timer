// RaceCore unit tests: heat completion by lap count and by time limit, driven
// through the real LapTimer so the finish uses device crossing timestamps.
// Run with: pio test -e simavr
#include <Arduino.h>
#include <string.h>
#include <unity.h>
#ifdef __AVR__
#include <avr/sleep.h>
#endif

#include "LapCore.h"
#include "RaceCore.h"

using namespace lapcore;

static LapTimer timer;
static RaceTracker race;
static FinishInfo fin;
static uint8_t finishes;
static uint32_t lapsSeen;

static void sink(const Event& ev, void*) {
  if (ev.type == EventType::FirstCrossing) race.onStart(ev.t);
  if (ev.type == EventType::Lap) {
    lapsSeen++;
    FinishInfo f;
    if (race.onLap(ev.lap, ev.t, f)) {
      fin = f;
      finishes++;
      timer.stop();  // as the ESP32 firmware does
    }
  }
}

static void crossing(uint32_t at) {
  timer.onEdge(at, 0);
  timer.poll(at + 10000, 0, false);
  timer.onEdge(at + 20000, 1);
  timer.poll(at + 25000, 1, false);
}

void setUp() {
  timer = LapTimer();
  timer.setSink(sink, nullptr);
  Config c;
  c.blockedLevel = 0;
  c.debounceUs = 1000;
  c.minLapUs = 3000000UL;
  c.blockWarnUs = 2000000UL;
  timer.configure(c, 1, 0);
  race.clear();
  memset(&fin, 0, sizeof(fin));
  finishes = 0;
  lapsSeen = 0;
}

void tearDown() {}

void test_target_laps_finishes_on_lap_n_and_stops_timer() {
  RaceFormat f = {3, 0};
  race.arm(f);
  timer.start(5);
  crossing(1000000);   // start
  crossing(11000000);  // lap 1
  crossing(21500000);  // lap 2
  TEST_ASSERT_EQUAL(0, finishes);
  crossing(31250000);  // lap 3 -> finish
  TEST_ASSERT_EQUAL(1, finishes);
  TEST_ASSERT_EQUAL(FinishReason::Laps, fin.reason);
  TEST_ASSERT_EQUAL_UINT32(3, fin.laps);
  TEST_ASSERT_EQUAL_UINT32(30250000UL, (uint32_t)fin.totalUs);
  TEST_ASSERT_EQUAL_UINT32(31250000UL, (uint32_t)fin.t);
  TEST_ASSERT_EQUAL(SessionState::Stopped, timer.state());
  crossing(41000000);  // after the finish: no more laps
  TEST_ASSERT_EQUAL_UINT32(3, lapsSeen);
  TEST_ASSERT_EQUAL(1, finishes);
}

void test_time_limit_finishes_on_first_lap_after_limit() {
  RaceFormat f = {0, 25000000ULL};  // 25 s
  race.arm(f);
  timer.start(6);
  crossing(1000000);   // start at 1 s
  crossing(11000000);  // 10 s elapsed
  crossing(21000000);  // 20 s
  TEST_ASSERT_EQUAL(0, finishes);
  crossing(31000000);  // 30 s >= 25 s -> finish on lap 3
  TEST_ASSERT_EQUAL(1, finishes);
  TEST_ASSERT_EQUAL(FinishReason::Time, fin.reason);
  TEST_ASSERT_EQUAL_UINT32(3, fin.laps);
  TEST_ASSERT_EQUAL_UINT32(30000000UL, (uint32_t)fin.totalUs);
}

void test_time_limit_exact_boundary_finishes() {
  RaceFormat f = {0, 10000000ULL};
  race.arm(f);
  timer.start(7);
  crossing(1000000);
  crossing(11000000);  // exactly 10 s
  TEST_ASSERT_EQUAL(1, finishes);
  TEST_ASSERT_EQUAL_UINT32(1, fin.laps);
}

void test_whichever_comes_first() {
  RaceFormat f = {10, 15000000ULL};
  race.arm(f);
  timer.start(8);
  crossing(0 + 1000000);
  crossing(9000000);
  crossing(17000000);  // 16 s elapsed, lap 2 < 10 laps -> time finish
  TEST_ASSERT_EQUAL(1, finishes);
  TEST_ASSERT_EQUAL(FinishReason::Time, fin.reason);
  TEST_ASSERT_EQUAL_UINT32(2, fin.laps);
}

void test_open_session_never_finishes() {
  timer.start(9);
  for (uint8_t i = 0; i < 6; i++) crossing(1000000UL + i * 5000000UL);
  TEST_ASSERT_EQUAL(0, finishes);
  TEST_ASSERT_FALSE(race.active());
  TEST_ASSERT_EQUAL(SessionState::Running, timer.state());
}

void test_rejected_crossings_do_not_count_toward_finish() {
  RaceFormat f = {2, 0};
  race.arm(f);
  timer.start(10);
  crossing(1000000);
  crossing(2000000);  // < min lap: rejected
  crossing(6000000);  // lap 1
  TEST_ASSERT_EQUAL(0, finishes);
  crossing(11000000);  // lap 2 -> finish
  TEST_ASSERT_EQUAL(1, finishes);
  TEST_ASSERT_EQUAL_UINT32(10000000UL, (uint32_t)fin.totalUs);
}

void test_rearm_forgets_previous_result() {
  RaceFormat f = {1, 0};
  race.arm(f);
  timer.start(11);
  crossing(1000000);
  crossing(5000000);
  TEST_ASSERT_TRUE(race.finished());
  race.arm(f);
  TEST_ASSERT_FALSE(race.finished());
  TEST_ASSERT_TRUE(timer.start(12));
  crossing(10000000);
  crossing(14500000);
  TEST_ASSERT_EQUAL(2, finishes);
  TEST_ASSERT_EQUAL_UINT32(4500000UL, (uint32_t)fin.totalUs);
}

void test_reason_names() {
  TEST_ASSERT_EQUAL_STRING("laps", finishReasonName(FinishReason::Laps));
  TEST_ASSERT_EQUAL_STRING("time", finishReasonName(FinishReason::Time));
  TEST_ASSERT_EQUAL_STRING("none", finishReasonName(FinishReason::None));
}

void setup() {
  delay(100);
  UNITY_BEGIN();
  RUN_TEST(test_target_laps_finishes_on_lap_n_and_stops_timer);
  RUN_TEST(test_time_limit_finishes_on_first_lap_after_limit);
  RUN_TEST(test_time_limit_exact_boundary_finishes);
  RUN_TEST(test_whichever_comes_first);
  RUN_TEST(test_open_session_never_finishes);
  RUN_TEST(test_rejected_crossings_do_not_count_toward_finish);
  RUN_TEST(test_rearm_forgets_previous_result);
  RUN_TEST(test_reason_names);
  UNITY_END();
#ifdef __AVR__
  Serial.flush();
  cli();
  sleep_enable();
  sleep_cpu();
#endif
}

void loop() {}
