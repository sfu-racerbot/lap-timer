import { describe, expect, it } from 'vitest';
import { TimingEngine } from '../src/engine/engine';
import type { Session } from '../src/engine/session';
import type { Command } from '../src/protocol/types';
import { describeFormat, detectFinish, groupRaces, isRaceFormat, rankHeats, type HeatInput } from '../src/race/race';
import { ManualClock, VirtualDevice } from '../src/sim/virtualDevice';

const laps = (...secs: number[]) => {
  let t = 1_000_000;
  return secs.map((s, i) => {
    t += s * 1e6;
    return { lap: i + 1, us: s * 1e6, t };
  });
};

describe('race formats', () => {
  it('describes formats', () => {
    expect(describeFormat({ laps: 5, timeLimitMs: 0 })).toBe('5 laps');
    expect(describeFormat({ laps: 0, timeLimitMs: 120_000 })).toBe('2 min');
    expect(describeFormat({ laps: 10, timeLimitMs: 90_000 })).toBe('10 laps or 90 s, whichever first');
    expect(describeFormat({ laps: 0, timeLimitMs: 0 })).toBe('Open session (best lap)');
    expect(isRaceFormat({ laps: 0, timeLimitMs: 0 })).toBe(false);
  });

  it('detects a lap-count finish on lap N (same rule as the firmware)', () => {
    expect(detectFinish({ laps: 3, timeLimitMs: 0 }, laps(10, 9))).toBeNull();
    expect(detectFinish({ laps: 3, timeLimitMs: 0 }, laps(10, 9, 9.5))).toMatchObject({ laps: 3, us: 28.5e6, why: 'laps' });
  });

  it('detects a time-limit finish on the first lap completed at or after the limit', () => {
    const f = { laps: 0, timeLimitMs: 25_000 };
    expect(detectFinish(f, laps(10, 10))).toBeNull();
    expect(detectFinish(f, laps(10, 10, 10))).toMatchObject({ laps: 3, us: 30e6, why: 'time' });
    expect(detectFinish({ laps: 0, timeLimitMs: 20_000 }, laps(10, 10))).toMatchObject({ laps: 2, why: 'time' });
  });

  it('cannot decide a finish across a missing lap', () => {
    const l = laps(10, 9, 9).filter((x) => x.lap !== 2);
    expect(detectFinish({ laps: 3, timeLimitMs: 0 }, l)).toBeNull();
  });
});

describe('rankHeats', () => {
  const heat = (id: string, secs: number[], finish?: HeatInput['finish']): HeatInput => ({ id, driver: id, laps: laps(...secs), finish });

  it('ranks finishers by total time, DNFs unranked after them', () => {
    const r = rankHeats({ laps: 3, timeLimitMs: 0 }, [
      heat('A', [10, 10, 10]),
      heat('B', [9, 9, 9.5]),
      heat('C', [8, 8]), // fast but stopped after 2 laps
    ]);
    expect(r.standings.map((s) => [s.id, s.rank, s.finished])).toEqual([
      ['B', 1, true],
      ['A', 2, true],
      ['C', null, false],
    ]);
    expect(r.winners).toEqual(['B']);
    expect(r.standings[1].gapUs).toBe(2.5e6);
  });

  it('counts only laps up to the finish (extra crossings before the stop are ignored)', () => {
    const r = rankHeats({ laps: 2, timeLimitMs: 0 }, [heat('A', [10, 10, 1])]);
    expect(r.standings[0]).toMatchObject({ laps: 2, totalUs: 20e6, bestLapUs: 10e6 });
  });

  it('time-limit races rank more laps first, then lower time', () => {
    const r = rankHeats({ laps: 0, timeLimitMs: 30_000 }, [
      heat('A', [11, 11, 11]), // 3 laps, 33 s
      heat('B', [8, 8, 8, 8]), // 4 laps, 32 s
      heat('C', [10, 10, 10.5]), // 3 laps, 30.5 s
    ]);
    expect(r.standings.map((s) => s.id)).toEqual(['B', 'C', 'A']);
    expect(r.standings[1].gapUs).toBeNull(); // different lap count: no time gap
  });

  it('prefers the device-reported finish', () => {
    const r = rankHeats({ laps: 2, timeLimitMs: 0 }, [
      heat('A', [10, 10], { laps: 2, us: 20_000_004, t: 0, why: 'laps' }),
    ]);
    expect(r.standings[0].totalUs).toBe(20_000_004);
  });

  it('reports exact ties as shared rank and multiple winners', () => {
    const r = rankHeats({ laps: 2, timeLimitMs: 0 }, [heat('A', [10, 10]), heat('B', [9, 11]), heat('C', [12, 12])]);
    expect(r.standings.map((s) => s.rank)).toEqual([1, 1, 3]);
    expect(r.winners.sort()).toEqual(['A', 'B']);
    expect(r.standings[0].tied).toBe(true);
  });

  it('open sessions rank by best lap', () => {
    const r = rankHeats({ laps: 0, timeLimitMs: 0 }, [heat('A', [10, 8.5, 9]), heat('B', [8.7]), heat('C', [])]);
    expect(r.standings.map((s) => [s.id, s.rank])).toEqual([
      ['A', 1],
      ['B', 2],
      ['C', null],
    ]);
  });

  it('groups heats by race name (case-insensitive) and format', () => {
    const g = groupRaces([
      { race: { name: 'Final', laps: 3, timeLimitMs: 0 } },
      { race: { name: 'final ', laps: 3, timeLimitMs: 0 } },
      { race: { name: 'Final', laps: 5, timeLimitMs: 0 } },
      { race: undefined },
    ]);
    expect(g.map((x) => x.heats.length)).toEqual([2, 1]);
  });
});

describe('race completion through the engine', () => {
  function rig(board: 'uno' | 'esp32') {
    const clock = new ManualClock(0);
    const device = new VirtualDevice(clock, { board, random: () => 0.5 });
    const sent: Command[] = [];
    const engine = new TimingEngine({
      send: (cmd) => {
        sent.push(cmd);
        device.receive(JSON.stringify({ ...cmd, id: 900 + sent.length }) + '\n');
      },
      now: () => clock.now(),
      wall: () => 1_765_900_000_000 + clock.now(),
    });
    device.onOutput = (text) => engine.receiveChunk(text);
    engine.attach('simulation', 'test');
    const advance = (ms: number) => {
      for (let i = 0; i < ms; i += 10) {
        clock.advance(10);
        device.step();
      }
    };
    advance(700);
    device.receive('{"cmd":"hello","id":1}\n');
    const session: Session = {
      id: 's1', sid: 77, name: 'Heat', driver: 'A', source: 'simulation', createdAt: 0, status: 'armed', startT: null,
      laps: [], rejected: 0, notes: [], race: { name: 'Final', laps: 2, timeLimitMs: 0 },
    };
    engine.setSession(session);
    return { clock, device, engine, sent, advance, session };
  }

  it('ESP32: the device finishes the heat and stops itself', () => {
    const { device, engine, sent, advance, session } = rig('esp32');
    expect(engine.link.device?.race).toBe(1);
    device.receive('{"cmd":"start","sid":77,"race_laps":2,"id":2}\n');
    for (let i = 0; i < 4; i++) {
      device.vehiclePass();
      advance(5000);
    }
    expect(session.finish).toMatchObject({ laps: 2, why: 'laps' });
    expect(session.status).toBe('stopped');
    expect(session.laps).toHaveLength(2); // crossings after the finish are not laps
    expect(sent.filter((c) => c.cmd === 'stop')).toEqual([]); // no stop needed from the dashboard
  });

  it('UNO: the dashboard detects the finish from device laps and sends stop', () => {
    const { device, engine, sent, advance, session } = rig('uno');
    expect(engine.link.device?.race).toBeUndefined();
    device.receive('{"cmd":"start","sid":77,"id":2}\n');
    for (let i = 0; i < 3; i++) {
      device.vehiclePass();
      advance(5000);
    }
    expect(session.finish).toMatchObject({ laps: 2, why: 'laps' });
    expect(session.finish!.us).toBe(session.laps[0].us + session.laps[1].us);
    expect(sent.filter((c) => c.cmd === 'stop')).toHaveLength(1);
    expect(session.status).toBe('stopped');
  });
});
