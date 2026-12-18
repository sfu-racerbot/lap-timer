import { beforeEach, describe, expect, it } from 'vitest';
import { TimerHub, type Subscriber } from '../src/hub.ts';
import { MemoryStore } from '../src/store.ts';
import type { BrowserMessage, SyncBody } from '../src/types.ts';

let clock = 1_765_900_000_000;
const now = () => clock;

function body(over: Partial<SyncBody> = {}): SyncBody {
  return {
    proto: 1,
    dev: 'lt-01',
    fw: '2.0.0-esp32',
    board: 'esp32',
    boot: 7,
    res_us: 1,
    hist: 16,
    epoch: 0,
    cmd_done: 0,
    status: { up: 1, st: 'idle', sid: 0, laps: 0, raw: 1, beam: 0, warn: false, edges: 0, det: 0, acc: 0, rej: 0, noise: 0, ovf: 0, diag: false },
    cfg: { blocked_level: 0, pullup: true, debounce_us: 1000, min_lap_ms: 3000, block_warn_ms: 2000 },
    events: [],
    ...over,
  };
}

class Viewer implements Subscriber {
  msgs: BrowserMessage[] = [];
  constructor(readonly client: string) {}
  send(m: BrowserMessage) {
    this.msgs.push(m);
  }
  of(type: string) {
    return this.msgs.filter((m) => m.type === type);
  }
}

let store: MemoryStore;
let hub: TimerHub;

beforeEach(async () => {
  clock = 1_765_900_000_000;
  store = new MemoryStore();
  hub = await TimerHub.create({ devices: [{ id: 'lt-01', secret: 's'.repeat(32) }], store, now, epoch: 42 });
});

const lap = (eid: number, lapNo: number, sid = 9, boot = 7) => ({
  type: 'lap', eid, boot, sid, lap: lapNo, t: 1_000_000 * (lapNo + 1), us: 1_000_000,
});

describe('TimerHub device sync', () => {
  it('applies events once and acknowledges the highest eid (duplicate batches are harmless)', async () => {
    const events = [
      { type: 'state', eid: 1, boot: 7, st: 'armed', sid: 9, laps: 0, t: 5 },
      { type: 'first', eid: 2, boot: 7, sid: 9, t: 1_000_000 },
      lap(3, 1),
      lap(4, 2),
    ];
    const r1 = await hub.sync('lt-01', body({ events }));
    expect(r1.header).toMatchObject({ ok: true, ack_boot: 7, ack_eid: 4, epoch: 42 });
    // The same batch again (response lost on the way back): acked, not reapplied.
    const r2 = await hub.sync('lt-01', body({ events }));
    expect(r2.header).toMatchObject({ ack_boot: 7, ack_eid: 4 });
    const s = hub.sessionBySid('lt-01', 9)!;
    expect(s.laps.map((l) => l.lap)).toEqual([1, 2]);
    expect(s.status).toBe('running');
    expect(s.startT).toBe(1_000_000);
    expect(store.state?.timers['lt-01'].acked['7']).toBe(4);
  });

  it('keeps separate watermarks per boot (events buffered before a reboot still count)', async () => {
    await hub.sync('lt-01', body({ boot: 7, events: [lap(1, 1), lap(2, 2)] }));
    // After a reboot the device delivers old-boot events first, then new ones.
    await hub.sync('lt-01', body({ boot: 8, events: [lap(3, 3, 9, 7)] }));
    const r = await hub.sync('lt-01', body({ boot: 8, events: [{ type: 'state', eid: 1, boot: 8, st: 'idle', sid: 0, laps: 0, t: 1 }] }));
    expect(r.header).toMatchObject({ ack_boot: 8, ack_eid: 1 });
    expect(hub.sessionBySid('lt-01', 9)!.laps).toHaveLength(3);
  });

  it('notes a gap when the device outbox overflowed', async () => {
    await hub.sync('lt-01', body({ events: [{ type: 'state', eid: 1, boot: 7, st: 'armed', sid: 9, laps: 0, t: 1 }, lap(2, 1)] }));
    await hub.sync('lt-01', body({ events: [lap(6, 4)] }));
    expect(hub.sessionBySid('lt-01', 9)!.notes.join(' ')).toMatch(/dropped 3 buffered event/);
  });

  it('marks an active session interrupted when the timer reboots', async () => {
    await hub.sync('lt-01', body({ events: [{ type: 'state', eid: 1, boot: 7, st: 'running', sid: 9, laps: 0, t: 1 }, lap(2, 1)] }));
    await hub.sync('lt-01', body({ boot: 8 }));
    const s = hub.sessionBySid('lt-01', 9)!;
    expect(s.status).toBe('interrupted');
    expect(s.laps).toHaveLength(1);
  });

  it('validates sync bodies', () => {
    expect(TimerHub.validateSyncBody(body())).toBeNull();
    expect(TimerHub.validateSyncBody({ ...body(), boot: -1 })).toBe('bad_body');
    expect(TimerHub.validateSyncBody({ ...body(), events: [{ type: 'lap', eid: 0, boot: 1 }] })).toBe('bad_event');
    expect(TimerHub.validateSyncBody({ ...body(), events: new Array(65).fill(lap(1, 1)) })).toBe('too_many_events');
    expect(TimerHub.validateSyncBody(null)).toBe('bad_body');
  });

  it('asks for faster polling while someone watches or a session runs', async () => {
    expect((await hub.sync('lt-01', body())).header.poll_ms).toBe(5000);
    const v = new Viewer('client-aaaaaaaa');
    hub.subscribe('lt-01', v);
    expect((await hub.sync('lt-01', body())).header.poll_ms).toBe(1000);
    expect((await hub.sync('lt-01', body({ status: { ...body().status, diag: true } }))).header.poll_ms).toBe(250);
  });
});

describe('TimerHub browser side', () => {
  it('streams cached state to new viewers and events to all viewers', async () => {
    await hub.sync('lt-01', body());
    const v = new Viewer('client-aaaaaaaa');
    hub.subscribe('lt-01', v);
    expect(v.msgs.map((m) => m.type)).toEqual(['hello', 'cfg', 'status']);
    expect(v.msgs[0]).toMatchObject({ dev: 'lt-01', boot: 7, board: 'esp32', race: 1, res_us: 1 });
    await hub.sync('lt-01', body({ events: [{ type: 'state', eid: 1, boot: 7, st: 'armed', sid: 9, laps: 0, t: 1 }, lap(2, 1)] }));
    expect(v.of('lap')[0]).toMatchObject({ sid: 9, lap: 1, us: 1_000_000 });
    expect(v.of('lap')[0]).not.toHaveProperty('eid');
  });

  it('queues commands with sanitised fields and routes the ack to the sender only', async () => {
    await hub.sync('lt-01', body());
    const a = new Viewer('client-aaaaaaaa');
    const b = new Viewer('client-bbbbbbbb');
    hub.subscribe('lt-01', a);
    hub.subscribe('lt-01', b);
    const r = hub.command('lt-01', a.client, { cmd: 'start', sid: 9, id: 5, race_laps: 3, junk: '"}' }, {
      name: 'Heat 1',
      driver: 'Car A',
      race: { name: 'Final', laps: 3, timeLimitMs: 0 },
    });
    expect(r).toEqual({ ok: true, queued: true, cseq: 1 });
    const reply = await hub.sync('lt-01', body({ epoch: 42 }));
    expect(reply.commands).toEqual([{ cmd: 'start', sid: 9, race_laps: 3, id: 1 }]);
    // Device reports it has the command: not resent.
    expect((await hub.sync('lt-01', body({ epoch: 42, cmd_done: 1 }))).commands).toEqual([]);
    await hub.sync('lt-01', body({
      epoch: 42,
      cmd_done: 1,
      events: [
        { type: 'ack', eid: 1, boot: 7, id: 1, cmd: 'start', ok: true },
        { type: 'state', eid: 2, boot: 7, st: 'armed', sid: 9, laps: 0, t: 1 },
      ],
    }));
    expect(a.of('ack')).toEqual([{ type: 'ack', id: 5, cmd: 'start', ok: true }]);
    expect(b.of('ack')).toEqual([]);
    const s = hub.sessionBySid('lt-01', 9)!;
    expect(s).toMatchObject({ name: 'Heat 1', driver: 'Car A', race: { name: 'Final', laps: 3, timeLimitMs: 0 } });
  });

  it('resends commands to a device on a different epoch (backend restarted)', async () => {
    await hub.sync('lt-01', body());
    hub.command('lt-01', 'client-aaaaaaaa', { cmd: 'stop', id: 1 });
    // Device still believes it ran cseq 50 under an older epoch.
    const r = await hub.sync('lt-01', body({ epoch: 7, cmd_done: 50 }));
    expect(r.commands).toEqual([{ cmd: 'stop', id: 1 }]);
  });

  it('refuses unknown and provisioning commands, bad fields and offline timers', async () => {
    expect(hub.command('lt-01', 'client-aaaaaaaa', { cmd: 'stop', id: 1 })).toMatchObject({ ok: false, error: 'timer_offline' });
    await hub.sync('lt-01', body());
    expect(hub.command('lt-01', 'c', { cmd: 'net_config', id: 1, key: 'x' })).toMatchObject({ ok: false, status: 400 });
    expect(hub.command('lt-01', 'c', { cmd: 'start', id: 1, sid: -1 })).toMatchObject({ ok: false, error: 'bad_field_sid' });
    expect(hub.command('lt-01', 'c', { cmd: 'diag', id: 1, on: 'yes' })).toMatchObject({ ok: false, error: 'bad_field_on' });
    expect(hub.command('lt-01', 'c', { cmd: 'start', id: 1, sid: 3 }, { name: 'x'.repeat(500) })).toMatchObject({ error: 'bad_meta' });
    expect(hub.command('nope', 'c', { cmd: 'stop', id: 1 })).toMatchObject({ ok: false, status: 404 });
    clock += 60_000; // no sync for a minute
    expect(hub.command('lt-01', 'c', { cmd: 'stop', id: 1 })).toMatchObject({ ok: false, error: 'timer_offline' });
  });

  it('expires undelivered commands with a timeout ack', async () => {
    await hub.sync('lt-01', body());
    const a = new Viewer('client-aaaaaaaa');
    hub.subscribe('lt-01', a);
    hub.command('lt-01', a.client, { cmd: 'stop', id: 3 });
    clock += 9000;
    hub.tick();
    expect(a.of('ack')).toEqual([{ type: 'ack', id: 3, cmd: 'stop', ok: false, err: 'timeout' }]);
  });

  it('fails pending commands when the device reboots', async () => {
    await hub.sync('lt-01', body());
    const a = new Viewer('client-aaaaaaaa');
    hub.subscribe('lt-01', a);
    hub.command('lt-01', a.client, { cmd: 'stop', id: 3 });
    await hub.sync('lt-01', body({ boot: 8 }));
    expect(a.of('ack')[0]).toMatchObject({ id: 3, ok: false, err: 'device_restarted' });
    expect(a.of('hello').at(-1)).toMatchObject({ boot: 8 });
  });

  it('answers hello, status and sync locally from stored results', async () => {
    await hub.sync('lt-01', body({ events: [{ type: 'state', eid: 1, boot: 7, st: 'running', sid: 9, laps: 0, t: 1 }, lap(2, 1), lap(3, 2), lap(4, 3)] }));
    const a = new Viewer('client-aaaaaaaa');
    hub.subscribe('lt-01', a);
    a.msgs = [];
    expect(hub.command('lt-01', a.client, { cmd: 'sync', sid: 9, from: 2, id: 8 })).toEqual({ ok: true, queued: false });
    expect(a.of('lap').map((m) => [m.lap, m.replay])).toEqual([[2, true], [3, true]]);
    expect(a.of('ack')).toEqual([{ type: 'ack', id: 8, cmd: 'sync', ok: true }]);
    hub.command('lt-01', a.client, { cmd: 'hello', id: 9 });
    expect(a.of('hello')).toHaveLength(1);
    hub.command('lt-01', a.client, { cmd: 'sync', sid: 1234, from: 1, id: 10 });
    expect(a.of('ack').at(-1)).toMatchObject({ id: 10, ok: false, err: 'sid_mismatch' });
  });

  it('survives a restart: results and watermarks are reloaded from the store', async () => {
    await hub.sync('lt-01', body({ events: [{ type: 'state', eid: 1, boot: 7, st: 'running', sid: 9, laps: 0, t: 1 }, lap(2, 1)] }));
    const hub2 = await TimerHub.create({ devices: [{ id: 'lt-01', secret: 's'.repeat(32) }], store, now, epoch: 43 });
    expect(hub2.sessionBySid('lt-01', 9)!.laps).toHaveLength(1);
    const r = await hub2.sync('lt-01', body({ events: [lap(2, 1)] })); // retried after the restart
    expect(r.header).toMatchObject({ ack_eid: 2 });
    expect(hub2.sessionBySid('lt-01', 9)!.laps).toHaveLength(1);
  });
});

describe('TimerHub races', () => {
  it('ranks heats of the same race and names the winner', async () => {
    const heat = async (sid: number, driver: string, lapUs: number[], startEid: number, finished = true) => {
      hub.command('lt-01', 'client-aaaaaaaa', { cmd: 'start', sid, id: sid }, {
        name: `Heat ${driver}`,
        driver,
        race: { name: 'Sprint', laps: 2, timeLimitMs: 0 },
      });
      let t = 1_000_000;
      let eid = startEid;
      const events: Record<string, unknown>[] = [{ type: 'state', eid: eid++, boot: 7, st: 'armed', sid, laps: 0, t: 0 }];
      events.push({ type: 'first', eid: eid++, boot: 7, sid, t });
      lapUs.forEach((us, i) => {
        t += us;
        events.push({ type: 'lap', eid: eid++, boot: 7, sid, lap: i + 1, t, us });
      });
      const total = lapUs.reduce((a, b) => a + b, 0);
      if (finished) events.push({ type: 'finish', eid: eid++, boot: 7, sid, laps: lapUs.length, t, us: total, why: 'laps' });
      await hub.sync('lt-01', body({ events: events as never }));
      return eid;
    };
    await hub.sync('lt-01', body());
    let eid = await heat(101, 'Car A', [10_000_000, 9_500_000], 1);
    eid = await heat(102, 'Car B', [9_000_000, 9_200_000], eid);
    await heat(103, 'Car C', [9_900_000], eid, false); // stopped after 1 of 2 laps: did not finish
    const races = hub.races('lt-01')!;
    expect(races).toHaveLength(1);
    expect(races[0].name).toBe('Sprint');
    expect(races[0].winners).toEqual(['lt-01-102']);
    expect(races[0].standings.map((s) => [s.driver, s.rank])).toEqual([
      ['Car B', 1],
      ['Car A', 2],
      ['Car C', null],
    ]);
  });
});
