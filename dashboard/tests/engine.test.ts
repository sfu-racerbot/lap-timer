import { beforeEach, describe, expect, it } from 'vitest';
import { csvFileName, sessionsToCsv } from '../src/engine/csv';
import { TimingEngine, firstMissingLap } from '../src/engine/engine';
import { formatDelta, formatLapTime } from '../src/engine/format';
import type { Session } from '../src/engine/session';
import { computeStats, driverBestUs } from '../src/engine/stats';
import type { Command } from '../src/protocol/types';

let now = 0;
let sent: Command[];
let engine: TimingEngine;
let seq: number;

function rx(type: string, fields: Record<string, unknown> = {}, s = ++seq) {
  engine.receiveChunk(JSON.stringify({ type, seq: s, ...fields }) + '\n');
}
function hello(boot: number) {
  seq = 1;
  rx('hello', { dev: 'x', fw: '1.0.0', proto: 1, boot, board: 'uno', res_us: 4, hist: 16 }, 1);
}
function session(sid = 77): Session {
  return {
    id: 'a', sid, name: 'Test', driver: 'D', source: 'serial', createdAt: 0, boot: 5,
    status: 'armed', startT: null, laps: [], rejected: 0, notes: [],
  };
}
const hb = (fields: Record<string, unknown>) =>
  rx('hb', { up: 1_000_000, st: 'idle', sid: 0, laps: 0, beam: 0, raw: 1, warn: false, diag: false, ...fields });

beforeEach(() => {
  now = 1000;
  sent = [];
  seq = 0;
  engine = new TimingEngine({ send: (c) => sent.push(c), now: () => now, wall: () => 0 });
  engine.attach('serial', 'test');
  hello(5);
});

describe('TimingEngine', () => {
  it('runs a session from device events, using device timestamps', () => {
    engine.setSession(session());
    rx('state', { st: 'armed', sid: 77, laps: 0, t: 10 });
    rx('first', { sid: 77, t: 1_000_000 });
    now = 999_999; // browser arrival time must not matter
    rx('lap', { sid: 77, lap: 1, t: 11_000_000, us: 10_000_000 });
    rx('lap', { sid: 77, lap: 2, t: 20_500_000, us: 9_500_000 });
    const s = engine.session!;
    expect(s.status).toBe('running');
    expect(s.startT).toBe(1_000_000);
    expect(s.laps.map((l) => l.us)).toEqual([10_000_000, 9_500_000]);
    rx('state', { st: 'stopped', sid: 77, laps: 2, t: 30_000_000 });
    expect(s.status).toBe('stopped');
    expect(s.laps).toHaveLength(2);
  });

  it('ignores duplicate serial messages and duplicate laps', () => {
    engine.setSession(session());
    rx('first', { sid: 77, t: 1 });
    rx('lap', { sid: 77, lap: 1, t: 10, us: 9 }, 10);
    rx('lap', { sid: 77, lap: 1, t: 10, us: 9 }, 10); // same seq
    seq = 10;
    rx('lap', { sid: 77, lap: 1, t: 10, us: 9, replay: true }); // replayed lap
    expect(engine.session!.laps).toHaveLength(1);
    expect(engine.link.rx.duplicates).toBe(2);
  });

  it('ignores laps from another session id', () => {
    engine.setSession(session());
    rx('lap', { sid: 99, lap: 1, t: 10, us: 9 });
    expect(engine.session!.laps).toHaveLength(0);
  });

  it('counts malformed lines without disturbing state', () => {
    engine.receiveChunk('garbage\n{"type":"lap"}\n');
    expect(engine.link.rx.parseErrors).toBe(2);
    expect(engine.errors.length).toBeGreaterThan(0);
  });

  it('requests a sync when a lap is skipped (sequence gap / missed message)', () => {
    engine.setSession(session());
    rx('first', { sid: 77, t: 1 });
    rx('lap', { sid: 77, lap: 1, t: 10, us: 9 });
    seq += 3; // messages lost
    rx('lap', { sid: 77, lap: 3, t: 30, us: 10 });
    expect(engine.link.rx.gaps).toBe(1);
    expect(sent).toContainEqual({ cmd: 'sync', sid: 77, from: 2 });
    rx('lap', { sid: 77, lap: 2, t: 20, us: 10, replay: true });
    expect(engine.session!.laps.map((l) => l.lap)).toEqual([1, 2, 3]);
  });

  it('marks the session interrupted on device reset (new boot id) but keeps laps', () => {
    engine.setSession(session());
    rx('first', { sid: 77, t: 1 });
    rx('lap', { sid: 77, lap: 1, t: 10, us: 9 });
    hello(6);
    expect(engine.session!.status).toBe('interrupted');
    expect(engine.session!.laps).toHaveLength(1);
    expect(engine.session!.notes.join()).toMatch(/reset/i);
  });

  it('detects a reset without hello from sequence + uptime going backwards', () => {
    engine.setSession({ ...session(), status: 'running' });
    hb({ up: 50_000_000, st: 'running', sid: 77 });
    seq = 0;
    hb({ up: 300_000, st: 'idle', sid: 0 });
    expect(engine.session!.status).toBe('interrupted');
  });

  it('connection loss: keeps the session, resumes and resyncs if the device kept running', () => {
    engine.setSession(session());
    rx('first', { sid: 77, t: 1 });
    rx('lap', { sid: 77, lap: 1, t: 10, us: 9 });
    engine.detach('cable pulled', true);
    expect(engine.link.status).toBe('disconnected');
    expect(engine.session!.status).toBe('running');
    // Reconnect to the same boot (no auto-reset); device has 3 laps.
    engine.attach('serial', 'test');
    seq = 40;
    rx('hello', { dev: 'x', fw: '1.0.0', proto: 1, boot: 5, board: 'uno', res_us: 4, hist: 16 });
    now += 5000;
    hb({ st: 'running', sid: 77, laps: 3 });
    expect(engine.session!.status).toBe('running');
    expect(sent).toContainEqual({ cmd: 'sync', sid: 77, from: 2 });
  });

  it('connection loss followed by an Arduino auto-reset interrupts the session', () => {
    engine.setSession({ ...session(), status: 'running' });
    engine.detach('cable pulled', true);
    engine.attach('serial', 'test');
    hello(6);
    expect(engine.session!.status).toBe('interrupted');
  });

  it('flags a stale link after 3.5 s without data', () => {
    now += 4000;
    engine.tick();
    expect(engine.link.stale).toBe(true);
    hb({});
    expect(engine.link.stale).toBe(false);
  });

  it('tracks beam warnings', () => {
    rx('warn', { code: 'beam_blocked', t: 5, ms: 2000 });
    expect(engine.link.blockWarn).toBe(true);
    rx('warn', { code: 'beam_restored', t: 9 });
    expect(engine.link.blockWarn).toBe(false);
  });

  it('estimates device time from heartbeats for the live timer', () => {
    now = 10_000;
    hb({ up: 5_000_000 });
    now = 10_500;
    expect(engine.clock.deviceNowUs(now)).toBe(5_500_000);
  });

  it('firstMissingLap finds gaps', () => {
    const s = session();
    s.laps = [{ lap: 1, t: 0, us: 1 }, { lap: 3, t: 0, us: 1 }];
    expect(firstMissingLap(s)).toBe(2);
  });
});

describe('stats', () => {
  const laps = [
    { lap: 1, t: 0, us: 10_000_000 },
    { lap: 2, t: 0, us: 9_000_000 },
    { lap: 3, t: 0, us: 9_500_000 },
  ];
  it('computes best, average, last delta', () => {
    const s = computeStats(laps);
    expect(s.best?.lap).toBe(2);
    expect(s.averageUs).toBe(9_500_000);
    expect(s.lastDeltaUs).toBe(500_000);
    expect(computeStats(laps.slice(0, 2)).lastDeltaUs).toBe(-1_000_000);
    expect(computeStats([]).best).toBeNull();
  });
  it('driver PB never mixes simulated and real data', () => {
    const real = { ...session(), driver: 'Bot', laps } as Session;
    const sim = { ...session(), driver: 'bot', source: 'simulation', laps: [{ lap: 1, t: 0, us: 1 }] } as Session;
    expect(driverBestUs([real, sim], 'BOT', 'serial')).toBe(9_000_000);
  });
  it('formats milliseconds by truncation', () => {
    expect(formatLapTime(65_432_999)).toBe('1:05.432');
    expect(formatLapTime(null)).toBe('–:––.–––');
    expect(formatDelta(-1_234_567)).toBe('−1.234');
  });
});

describe('CSV export', () => {
  it('writes one row per lap with ms and exact us values', () => {
    const s: Session = {
      ...session(),
      name: 'Run, "A"',
      driver: '=HYPERLINK("x")',
      status: 'stopped',
      laps: [
        { lap: 1, t: 11_000_000, us: 10_000_123 },
        { lap: 2, t: 20_500_000, us: 9_499_877 },
      ],
    };
    const csv = sessionsToCsv([s]);
    const lines = csv.trim().split('\r\n');
    expect(lines[0]).toBe(
      'session_name,driver,source,session_started,session_status,firmware,lap,lap_time_ms,lap_time_us,crossing_timestamp_us,delta_to_best_ms,is_best',
    );
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('"Run, ""A"""');
    expect(lines[1]).toContain(`"'=HYPERLINK(""x"")"`); // formula injection neutralised
    expect(lines[1]).toContain(',1,10000.123,10000123,11000000,500.246,no');
    expect(lines[2]).toContain(',2,9499.877,9499877,20500000,0.000,yes');
  });
  it('labels simulated data in the file name and rows', () => {
    const s = { ...session(), source: 'simulation', laps: [{ lap: 1, t: 1, us: 1 }] } as Session;
    expect(csvFileName([s])).toMatch(/SIMULATED\.csv$/);
    expect(sessionsToCsv([s])).toContain('SIMULATION');
  });
});
