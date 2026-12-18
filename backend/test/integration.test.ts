// End-to-end: dashboard (AppController + RemoteTransport + TimingEngine)
// <-> reference backend (HTTP app + TimerHub) <-> virtual ESP32 (timing core +
// signed sync protocol). Everything runs in-process; no hardware.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../../dashboard/src/sim/virtualDevice';
import { AppController } from '../../dashboard/src/store/controller';
import { createApp } from '../src/app.ts';
import { TimerHub } from '../src/hub.ts';
import { MemoryStore } from '../src/store.ts';
import { VirtualTimer } from '../tools/virtualTimer.ts';

const SECRET = 'f'.repeat(64);
const API = 'http://backend/api/v1';

let store: MemoryStore;
let hub: TimerHub;
let app: ReturnType<typeof createApp>;
let deviceClock: ManualClock;
let timer: VirtualTimer;
let controllers: AppController[] = [];
let sinceSync = 0;

const appFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
  app.fetch(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch;

async function makeBackend(epoch: number) {
  hub = await TimerHub.create({ devices: [{ id: 'lt-01', secret: SECRET }], store, epoch });
  app = createApp({ hub, operatorToken: 'operator-token', keepAliveMs: 60_000 });
}

/** Advances the device clock, stepping it, and syncs every `pollMs` of device time. */
async function run(ms: number, pollMs = 500): Promise<void> {
  for (let t = 0; t < ms; t += 25) {
    deviceClock.advance(25);
    timer.step();
    sinceSync += 25;
    if (sinceSync >= pollMs) {
      sinceSync = 0;
      await timer.sync();
      await new Promise((r) => setTimeout(r, 0)); // let SSE deliver
    }
  }
}

async function until(cond: () => boolean, what: string, maxDeviceMs = 30_000): Promise<void> {
  for (let t = 0; t < maxDeviceMs; t += 100) {
    if (cond()) return;
    await run(100, 100);
    await new Promise((r) => setTimeout(r, 5)); // real time for client reconnect backoff
  }
  throw new Error(`timed out waiting for: ${what}`);
}

function newController(): AppController {
  const c = new AppController();
  c.fetchImpl = appFetch;
  c.setPrefs({ apiBase: API, timerId: 'lt-01' });
  c.setRemoteToken('operator-token');
  controllers.push(c);
  return c;
}

/** One vehicle pass, then `lapMs` of track time. */
async function lap(lapMs: number, opts: { pollMs?: number } = {}) {
  timer.device.vehiclePass();
  await run(lapMs, opts.pollMs);
}

beforeEach(async () => {
  store = new MemoryStore();
  await makeBackend(11);
  deviceClock = new ManualClock(0);
  sinceSync = 0;
  timer = new VirtualTimer({ id: 'lt-01', secret: SECRET, baseUrl: 'http://backend', fetch: (r) => app.fetch(r), clock: deviceClock });
  await run(1000); // boot (bootloader delay) and first syncs
});

afterEach(async () => {
  for (const c of controllers) c.dispose();
  controllers = [];
});

describe('network timer end to end', () => {
  it('times a race heat: start from the website, device-side finish, winner on the server', async () => {
    const web = newController();
    web.setPrefs({ name: 'Heat 1', driver: 'Car A', raceMode: true, raceName: 'Sprint', raceLaps: 3, raceTimeLimitS: 0 });
    await web.connectRemote();
    await until(() => web.engine.link.status === 'connected' && !!web.engine.link.device, 'dashboard connected');
    expect(web.engine.link.device).toMatchObject({ board: 'esp32-simulated', race: 1, res_us: 1 });

    let started = false;
    void web.startSession().then(() => (started = true));
    await until(() => started, 'start acknowledged');
    expect(web.engine.session?.status).toBe('armed');
    expect(web.getSnapshot().toasts.filter((t) => t.kind === 'error')).toEqual([]);

    await lap(10_000); // start crossing
    await lap(9_500); // lap 1
    await lap(9_000); // lap 2
    timer.device.vehiclePass(); // lap 3 = finish
    await until(() => web.engine.session?.status === 'stopped', 'heat finished and stopped');

    const s = web.engine.session!;
    expect(s.laps.map((l) => l.lap)).toEqual([1, 2, 3]);
    expect(s.finish).toMatchObject({ laps: 3, why: 'laps' });
    expect(s.finish!.us).toBe(s.laps.reduce((a, l) => a + l.us, 0));
    // Lap times are the device's crossing differences, in whole microseconds.
    // Lap 1 runs from the start crossing to the next: the 10 s run, then 9.5 s and 9 s.
    const expected = [10_000_000, 9_500_000, 9_000_000];
    s.laps.forEach((l, i) => expect(Math.abs(l.us - expected[i])).toBeLessThan(100_000));

    // The server holds the same result, with the website's metadata.
    const srv = hub.sessionBySid('lt-01', s.sid)!;
    expect(srv).toMatchObject({ name: 'Heat 1', driver: 'Car A', status: 'stopped', race: { name: 'Sprint', laps: 3 } });
    expect(srv.laps).toEqual(s.laps);
    expect(srv.finish).toEqual(s.finish);

    // Crossings after the finish are not counted.
    await lap(8_000);
    expect(hub.sessionBySid('lt-01', s.sid)!.laps).toHaveLength(3);

    const races = await (await appFetch(`${API}/timers/lt-01/races`)).json();
    expect(races[0]).toMatchObject({ name: 'Sprint', heats: 1, winners: [srv.id] });
  });

  it('never duplicates a lap when a response is lost, and delivers laps buffered while offline', async () => {
    const web = newController();
    web.setPrefs({ name: 'Practice', driver: 'Car B', raceMode: false });
    await web.connectRemote();
    await until(() => !!web.engine.link.device, 'connected');
    let started = false;
    void web.startSession().then(() => (started = true));
    await until(() => started, 'started');

    await lap(6_000);
    timer.loseNextResponse = true; // server stores the lap, the reply never arrives
    await lap(6_000);
    await lap(6_000);
    expect(timer.failures).toBeGreaterThan(0);

    timer.offline = true; // Wi-Fi gone: laps keep being timed and buffered
    await lap(6_000);
    await lap(6_000);
    await lap(6_000);
    expect(timer.outbox.filter((e) => e.type === 'lap')).toHaveLength(3);
    timer.offline = false;
    await until(() => (web.engine.session?.laps.length ?? 0) === 5, 'buffered laps delivered');

    const sid = web.engine.session!.sid;
    expect(hub.sessionBySid('lt-01', sid)!.laps.map((l) => l.lap)).toEqual([1, 2, 3, 4, 5]);
    expect(web.engine.session!.laps.map((l) => l.lap)).toEqual([1, 2, 3, 4, 5]);
    // Laps timed while offline keep their exact device durations (~6 s each).
    for (const l of web.engine.session!.laps) expect(Math.abs(l.us - 6_000_000)).toBeLessThan(200_000);
    expect(timer.outbox).toEqual([]);
  });

  it('lets a second browser watch a session it did not start', async () => {
    const operator = newController();
    operator.setPrefs({ name: 'Heat 2', driver: 'Car C' });
    await operator.connectRemote();
    await until(() => !!operator.engine.link.device, 'operator connected');
    let started = false;
    void operator.startSession().then(() => (started = true));
    await until(() => started, 'started');
    await lap(5_000);
    await lap(5_000);

    const viewer = newController();
    viewer.setRemoteToken(''); // read-only viewer (no operator token needed to watch)
    await viewer.connectRemote();
    await until(() => viewer.engine.session?.name === 'Heat 2', 'viewer adopted the session');
    await lap(5_000);
    await until(() => (viewer.engine.session?.laps.length ?? 0) === 2, 'viewer sees new laps');
    expect(viewer.engine.session!.laps).toEqual(operator.engine.session!.laps);

    // The viewer cannot control the timer without the operator token.
    await viewer.stopSession();
    const errors = viewer.getSnapshot().toasts.filter((t) => t.kind === 'error').map((t) => t.text);
    expect(errors.join(' ')).toMatch(/operator token/);
  });

  it('keeps timing through a backend restart and resynchronises', async () => {
    const web = newController();
    await web.connectRemote();
    await until(() => !!web.engine.link.device, 'connected');
    let started = false;
    void web.startSession().then(() => (started = true));
    await until(() => started, 'started');
    await lap(5_000);
    await lap(5_000);

    app.closeStreams(); // the old process goes away with its connections
    await makeBackend(12); // new process: state reloaded from the store, new epoch
    await lap(5_000);
    await lap(5_000);
    const sid = web.engine.session!.sid;
    await until(() => hub.sessionBySid('lt-01', sid)?.laps.length === 3, 'laps after restart stored');
    expect(hub.sessionBySid('lt-01', sid)!.laps.map((l) => l.lap)).toEqual([1, 2, 3]);

    // The dashboard's stream reconnects by itself (with backoff) to the new process.
    await until(() => hub.timerList()[0].viewers === 1, 'dashboard stream reconnected');
    expect(web.engine.session!.status).toBe('running');

    // Commands still work under the new epoch.
    let stopped = false;
    void web.stopSession().then(() => (stopped = true));
    await until(() => stopped && hub.sessionBySid('lt-01', sid)?.status === 'stopped', 'stopped after restart');
  });

  it('imports server history into the browser', async () => {
    const web = newController();
    await web.connectRemote();
    await until(() => !!web.engine.link.device, 'connected');
    let started = false;
    void web.startSession().then(() => (started = true));
    await until(() => started, 'started');
    await lap(5_000);
    await lap(5_000);

    const other = newController();
    other.setRemoteToken('');
    await other.connectRemote();
    await until(() => !!other.engine.link.device, 'second browser connected');
    await other.importServerHistory();
    expect(other.getSnapshot().history.some((h) => h.sid === web.engine.session!.sid && h.source === 'remote')).toBe(true);
  });
});
