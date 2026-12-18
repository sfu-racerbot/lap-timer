// LapCore unit tests. Run with: pio test -e simavr
#include <Arduino.h>
#ifdef __AVR__
#include <avr/sleep.h>
#endif
#include <unity.h>

#include "LapCore.h"

using namespace lapcore;

static const uint8_t BLOCKED = 0;  // default blockedLevel
static const uint8_t CLEAR = 1;

struct Capture {
  uint8_t laps, firsts, rejects, noise, warns, clears;
  Event lastLap;
};

static Capture cap;
static LapTimer* timer;
static LapTimer timerStorage;

static void sink(const Event& ev, void*) {
  switch (ev.type) {
    case EventType::Lap: cap.laps++; cap.lastLap = ev; break;
    case EventType::FirstCrossing: cap.firsts++; break;
    case EventType::Rejected: cap.rejects++; break;
    case EventType::Noise: cap.noise++; break;
    case EventType::BlockedWarn: cap.warns++; break;
    case EventType::BlockedClear: cap.clears++; break;
    default: break;
  }
}

static Config defaultConfig() {
  Config c;
  c.blockedLevel = BLOCKED;
  c.debounceUs = 1000;
  c.minLapUs = 3000000UL;
  c.blockWarnUs = 2000000UL;
  return c;
}

static void assertU64(uint64_t expected, uint64_t actual) {
  TEST_ASSERT_EQUAL_UINT32_MESSAGE((uint32_t)(expected >> 32), (uint32_t)(actual >> 32), "high word");
  TEST_ASSERT_EQUAL_UINT32_MESSAGE((uint32_t)expected, (uint32_t)actual, "low word");
}

void setUp() {
  memset(&cap, 0, sizeof(cap));
  timerStorage = LapTimer();
  timer = &timerStorage;
  timer->setSink(sink, nullptr);
  timer->configure(defaultConfig(), CLEAR, 0);
}

void tearDown() {}

// A clean vehicle pass: beam blocked at `at` for `widthUs`, with loop polls.
static void crossing(uint32_t at, uint32_t widthUs = 20000) {
  timer->onEdge(at, BLOCKED);
  timer->poll(at + widthUs / 2, BLOCKED, false);
  timer->onEdge(at + widthUs, CLEAR);
  timer->poll(at + widthUs + 2000, CLEAR, false);
}

void test_first_crossing_starts_session() {
  TEST_ASSERT_TRUE(timer->start(42));
  TEST_ASSERT_EQUAL(SessionState::Armed, timer->state());
  crossing(1000000);
  TEST_ASSERT_EQUAL(SessionState::Running, timer->state());
  TEST_ASSERT_EQUAL_UINT8(1, cap.firsts);
  TEST_ASSERT_EQUAL_UINT8(0, cap.laps);
  TEST_ASSERT_EQUAL_UINT32(0, timer->lapCount());
  assertU64(1000000, timer->startTime());  // leading edge, not debounce time
  TEST_ASSERT_EQUAL_UINT32(42, timer->sessionId());
}

void test_crossing_ignored_when_idle() {
  crossing(1000000);
  TEST_ASSERT_EQUAL(SessionState::Idle, timer->state());
  TEST_ASSERT_EQUAL_UINT32(1, timer->counters().detected);
  TEST_ASSERT_EQUAL_UINT32(0, timer->counters().accepted);
}

void test_lap_duration_is_exact() {
  timer->start(1);
  crossing(1000000);
  crossing(13456789);
  TEST_ASSERT_EQUAL_UINT8(1, cap.laps);
  TEST_ASSERT_EQUAL_UINT32(1, cap.lastLap.lap);
  assertU64(12456789, cap.lastLap.value);
  assertU64(13456789, cap.lastLap.t);
}

void test_multiple_consecutive_laps() {
  const uint32_t durations[] = {10000000UL, 9876543UL, 11000004UL, 9500000UL, 10250000UL};
  timer->start(7);
  uint32_t t = 500000;
  crossing(t);
  for (uint8_t i = 0; i < 5; i++) {
    t += durations[i];
    crossing(t);
    assertU64(durations[i], cap.lastLap.value);
    TEST_ASSERT_EQUAL_UINT32(i + 1, cap.lastLap.lap);
  }
  TEST_ASSERT_EQUAL_UINT32(5, timer->lapCount());
  uint64_t lt, dur;
  TEST_ASSERT_TRUE(timer->lapRecord(3, lt, dur));
  assertU64(durations[2], dur);
  TEST_ASSERT_FALSE(timer->lapRecord(6, lt, dur));
}

void test_duplicate_crossing_rejected() {
  // Body and rear wing separated by a gap: two blocks 60 ms apart.
  timer->start(1);
  crossing(1000000);
  crossing(1000000 + 60000, 15000);
  TEST_ASSERT_EQUAL_UINT8(1, cap.rejects);
  TEST_ASSERT_EQUAL_UINT32(0, timer->lapCount());
  // Next real lap is measured from the accepted crossing.
  crossing(11000000);
  assertU64(10000000, cap.lastLap.value);
}

void test_persistent_obstruction_single_crossing_and_warning() {
  timer->start(1);
  crossing(1000000);
  // Vehicle stops in the beam at t=5 s for 10 s.
  timer->onEdge(5000000, BLOCKED);
  for (uint32_t t = 5000000; t <= 15000000; t += 100000) timer->poll(t, BLOCKED, false);
  TEST_ASSERT_EQUAL_UINT8(1, cap.laps);  // the block itself completes lap 1
  TEST_ASSERT_EQUAL_UINT8(1, cap.warns);
  TEST_ASSERT_TRUE(timer->blockWarning());
  TEST_ASSERT_TRUE(timer->beamBlocked());
  timer->onEdge(15000000, CLEAR);
  timer->poll(15005000, CLEAR, false);
  TEST_ASSERT_EQUAL_UINT8(1, cap.clears);
  TEST_ASSERT_FALSE(timer->blockWarning());
  TEST_ASSERT_EQUAL_UINT8(1, cap.laps);
  crossing(20000000);
  TEST_ASSERT_EQUAL_UINT8(2, cap.laps);
  assertU64(15000000, cap.lastLap.value);
}

void test_noise_pulses_rejected() {
  timer->start(1);
  for (uint32_t i = 0; i < 5; i++) {
    uint32_t t = 1000000 + i * 10000;
    timer->onEdge(t, BLOCKED);
    timer->onEdge(t + 200, CLEAR);  // 200 us pulse < 1 ms debounce
    timer->poll(t + 5000, CLEAR, false);
  }
  TEST_ASSERT_EQUAL_UINT8(5, cap.noise);
  TEST_ASSERT_EQUAL_UINT32(5, timer->counters().noise);
  TEST_ASSERT_EQUAL_UINT32(0, timer->counters().detected);
  TEST_ASSERT_EQUAL(SessionState::Armed, timer->state());
}

void test_brief_dropout_during_block_does_not_split_crossing() {
  timer->start(1);
  timer->onEdge(1000000, BLOCKED);
  timer->poll(1002000, BLOCKED, false);
  timer->onEdge(1010000, CLEAR);  // 300 us gap in the car body
  timer->onEdge(1010300, BLOCKED);
  timer->poll(1015000, BLOCKED, false);
  timer->onEdge(1030000, CLEAR);
  timer->poll(1035000, CLEAR, false);
  TEST_ASSERT_EQUAL_UINT32(1, timer->counters().detected);
  TEST_ASSERT_EQUAL_UINT8(1, cap.firsts);
}

void test_min_lap_interval_boundary() {
  timer->start(1);
  crossing(1000000);
  crossing(1000000 + 2999000);  // 2.999 s < 3 s
  TEST_ASSERT_EQUAL_UINT8(1, cap.rejects);
  crossing(1000000 + 3000000);  // exactly 3 s is accepted
  TEST_ASSERT_EQUAL_UINT8(1, cap.laps);
  assertU64(3000000, cap.lastLap.value);
}

void test_timer_rollover() {
  // micros() wraps at 2^32 us (~71.6 min). Start just before the wrap.
  timerStorage = LapTimer();
  timer->setSink(sink, nullptr);
  timer->configure(defaultConfig(), CLEAR, 0xFFF00000UL);
  timer->start(1);
  crossing(0xFFF80000UL);                 // before wrap
  uint32_t second = 0xFFF80000UL + 5000000UL;  // wraps to 0x004BB40
  crossing(second);
  TEST_ASSERT_EQUAL_UINT8(1, cap.laps);
  assertU64(5000000, cap.lastLap.value);
  assertU64(0x100000000ULL + second, cap.lastLap.t);  // extended past 32 bits
}

void test_extended_time_over_long_session() {
  // Polls every 10 minutes across three rollovers keep a 64-bit timeline.
  timer->start(1);
  crossing(1000000);
  uint32_t t = 1000000;
  for (uint8_t i = 0; i < 24; i++) {  // 24 x 10 min = 4 h
    t += 600000000UL;
    timer->poll(t, CLEAR, false);
  }
  crossing(t + 1000000);
  assertU64(24ULL * 600000000ULL + 1000000ULL, cap.lastLap.value);
}

void test_session_stop_preserves_results() {
  timer->start(1);
  crossing(1000000);
  crossing(11000000);
  crossing(21000000);
  TEST_ASSERT_TRUE(timer->stop());
  TEST_ASSERT_EQUAL(SessionState::Stopped, timer->state());
  crossing(31000000);
  TEST_ASSERT_EQUAL_UINT32(2, timer->lapCount());
  uint64_t lt, dur;
  TEST_ASSERT_TRUE(timer->lapRecord(2, lt, dur));
  assertU64(10000000, dur);
  TEST_ASSERT_FALSE(timer->stop());  // already stopped
}

void test_session_reset_clears_results() {
  timer->start(9);
  crossing(1000000);
  crossing(11000000);
  timer->reset();
  TEST_ASSERT_EQUAL(SessionState::Idle, timer->state());
  TEST_ASSERT_EQUAL_UINT32(0, timer->lapCount());
  TEST_ASSERT_EQUAL_UINT32(0, timer->sessionId());
  uint64_t lt, dur;
  TEST_ASSERT_FALSE(timer->lapRecord(1, lt, dur));
  TEST_ASSERT_TRUE(timer->start(10));
  crossing(30000000);
  TEST_ASSERT_EQUAL(SessionState::Running, timer->state());
}

void test_start_rejected_while_active() {
  TEST_ASSERT_TRUE(timer->start(1));
  TEST_ASSERT_FALSE(timer->start(2));
  crossing(1000000);
  TEST_ASSERT_FALSE(timer->start(3));
  timer->stop();
  TEST_ASSERT_TRUE(timer->start(4));  // new session from stopped
  TEST_ASSERT_EQUAL_UINT32(0, timer->lapCount());
}

void test_pending_edges_defer_debounce() {
  // A glitch whose falling edge is still in the ISR queue must not be
  // committed by a poll that happens after the debounce window.
  timer->start(1);
  timer->onEdge(1000000, BLOCKED);
  timer->poll(1002000, BLOCKED, true);  // edge pending
  timer->onEdge(1000300, CLEAR);        // the queued edge, older than the poll
  timer->poll(1003000, CLEAR, false);
  TEST_ASSERT_EQUAL_UINT32(0, timer->counters().detected);
  TEST_ASSERT_EQUAL_UINT32(1, timer->counters().noise);
}

void test_missed_edge_recovered_by_poll() {
  timer->start(1);
  timer->poll(1000000, BLOCKED, false);  // pin blocked but no edge reported
  timer->poll(1002000, BLOCKED, false);
  TEST_ASSERT_EQUAL(SessionState::Running, timer->state());
}

void test_history_ring_limits() {
  timer->start(1);
  uint32_t t = 1000000;
  crossing(t);
  for (uint8_t i = 0; i < 20; i++) {
    t += 4000000;
    crossing(t);
  }
  TEST_ASSERT_EQUAL_UINT32(20, timer->lapCount());
  TEST_ASSERT_EQUAL_UINT32(6, timer->oldestAvailableLap());
  uint64_t lt, dur;
  TEST_ASSERT_FALSE(timer->lapRecord(5, lt, dur));
  TEST_ASSERT_TRUE(timer->lapRecord(6, lt, dur));
  assertU64(4000000, dur);
  TEST_ASSERT_TRUE(timer->lapRecord(20, lt, dur));
}

void test_active_high_polarity() {
  Config c = defaultConfig();
  c.blockedLevel = 1;
  timer->configure(c, 0, 0);  // pin low = clear under active-high
  TEST_ASSERT_FALSE(timer->beamBlocked());
  timer->start(1);
  timer->onEdge(1000000, 1);
  timer->poll(1005000, 1, false);
  TEST_ASSERT_EQUAL(SessionState::Running, timer->state());
}

void test_zero_debounce_commits_immediately() {
  Config c = defaultConfig();
  c.debounceUs = 0;
  timer->configure(c, CLEAR, 0);
  timer->start(1);
  timer->onEdge(1000000, BLOCKED);
  TEST_ASSERT_EQUAL(SessionState::Running, timer->state());
}

void setup() {
  delay(100);
  UNITY_BEGIN();
  RUN_TEST(test_first_crossing_starts_session);
  RUN_TEST(test_crossing_ignored_when_idle);
  RUN_TEST(test_lap_duration_is_exact);
  RUN_TEST(test_multiple_consecutive_laps);
  RUN_TEST(test_duplicate_crossing_rejected);
  RUN_TEST(test_persistent_obstruction_single_crossing_and_warning);
  RUN_TEST(test_noise_pulses_rejected);
  RUN_TEST(test_brief_dropout_during_block_does_not_split_crossing);
  RUN_TEST(test_min_lap_interval_boundary);
  RUN_TEST(test_timer_rollover);
  RUN_TEST(test_extended_time_over_long_session);
  RUN_TEST(test_session_stop_preserves_results);
  RUN_TEST(test_session_reset_clears_results);
  RUN_TEST(test_start_rejected_while_active);
  RUN_TEST(test_pending_edges_defer_debounce);
  RUN_TEST(test_missed_edge_recovered_by_poll);
  RUN_TEST(test_history_ring_limits);
  RUN_TEST(test_active_high_polarity);
  RUN_TEST(test_zero_debounce_commits_immediately);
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
