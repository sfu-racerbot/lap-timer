// Mirrors firmware/test/test_lapcore for the TypeScript port used by simulation.
import { beforeEach, describe, expect, it } from 'vitest';
import { LapCore, type CoreEvent } from '../src/sim/lapCore';

const BLOCKED = 0;
const CLEAR = 1;
const U32 = 2 ** 32;

let events: CoreEvent[];
let core: LapCore;

function crossing(at: number, width = 20000) {
  core.onEdge(at % U32, BLOCKED);
  core.poll((at + width / 2) % U32, BLOCKED, false);
  core.onEdge((at + width) % U32, CLEAR);
  core.poll((at + width + 2000) % U32, CLEAR, false);
}
const laps = () => events.filter((e) => e.type === 'lap') as Extract<CoreEvent, { type: 'lap' }>[];
const count = (t: CoreEvent['type']) => events.filter((e) => e.type === t).length;

beforeEach(() => {
  events = [];
  core = new LapCore((e) => events.push(e));
  core.configure({ blockedLevel: 0, debounceUs: 1000, minLapUs: 3_000_000, blockWarnUs: 2_000_000 }, CLEAR, 0);
});

describe('LapCore (simulation port)', () => {
  it('first crossing starts the session at the leading edge', () => {
    core.start(42);
    crossing(1_000_000);
    expect(core.state).toBe('running');
    expect(core.startT).toBe(1_000_000);
    expect(count('first')).toBe(1);
    expect(laps()).toHaveLength(0);
  });

  it('computes exact lap durations over consecutive laps', () => {
    const d = [10_000_000, 9_876_543, 11_000_004];
    core.start(1);
    let t = 500_000;
    crossing(t);
    for (const x of d) crossing((t += x));
    expect(laps().map((l) => l.us)).toEqual(d);
    expect(core.lapCount).toBe(3);
  });

  it('rejects duplicate crossings and noise', () => {
    core.start(1);
    crossing(1_000_000);
    crossing(1_060_000, 15_000); // bounce
    core.onEdge(2_000_000, BLOCKED);
    core.onEdge(2_000_200, CLEAR); // 200 us glitch
    core.poll(2_005_000, CLEAR, false);
    expect(count('reject')).toBe(1);
    expect(core.counters.noise).toBe(1);
    expect(core.lapCount).toBe(0);
  });

  it('persistent obstruction gives one crossing and a warning', () => {
    core.start(1);
    crossing(1_000_000);
    core.onEdge(5_000_000, BLOCKED);
    for (let t = 5_000_000; t <= 15_000_000; t += 100_000) core.poll(t, BLOCKED, false);
    expect(laps()).toHaveLength(1);
    expect(count('blocked_warn')).toBe(1);
    core.onEdge(15_000_000, CLEAR);
    core.poll(15_005_000, CLEAR, false);
    expect(count('blocked_clear')).toBe(1);
  });

  it('enforces the minimum lap interval boundary', () => {
    core.start(1);
    crossing(1_000_000);
    crossing(3_999_000);
    crossing(4_000_000);
    expect(count('reject')).toBe(1);
    expect(laps()[0].us).toBe(3_000_000);
  });

  it('handles micros() rollover', () => {
    core = new LapCore((e) => events.push(e));
    core.configure({ blockedLevel: 0, debounceUs: 1000, minLapUs: 3_000_000, blockWarnUs: 2_000_000 }, CLEAR, 0xfff00000);
    core.start(1);
    crossing(0xfff80000);
    crossing(0xfff80000 + 5_000_000);
    expect(laps()[0].us).toBe(5_000_000);
    expect(laps()[0].t).toBe(0xfff80000 + 5_000_000);
  });

  it('stop preserves laps, reset clears them', () => {
    core.start(1);
    crossing(1_000_000);
    crossing(11_000_000);
    core.stop();
    crossing(21_000_000);
    expect(core.lapCount).toBe(1);
    expect(core.lapRecord(1)?.us).toBe(10_000_000);
    core.reset();
    expect(core.state).toBe('idle');
    expect(core.lapRecord(1)).toBeNull();
  });
});
