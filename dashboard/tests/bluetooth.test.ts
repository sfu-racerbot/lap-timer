// End to end over Bluetooth: AppController -> BleTransport -> simulated GATT
// peripheral (20-byte frames) -> VirtualDevice running the ESP32 firmware
// logic, on a virtual clock. Covers discovery, connection, race-control
// unlock, disconnect/reconnect with recovery of missed laps, lost, duplicated
// and malformed messages, and the browser-compatibility messages.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BLE_RECONNECT_DELAYS_MS, AppController } from '../src/store/controller';
import { ManualClock, VirtualDevice } from '../src/sim/virtualDevice';
import { VirtualBlePeripheral } from '../src/sim/virtualBlePeripheral';
import { mulberry32 } from '../src/sim/exampleSession';
import { BLE_NAME_PREFIX, BLE_SERVICE_UUID } from '../src/transport/bleUuids';
import { BleTransport, webBluetoothSupport, type BluetoothApi } from '../src/transport/webBluetooth';

const PASS = 'track-day-2026';
// setImmediate is left unfaked: it lets real asynchronous work (WebCrypto) finish.
const { setImmediate: immediate } = globalThis as unknown as { setImmediate(cb: () => void): void };
const realImmediate = () => new Promise<void>((r) => immediate(r));

let clock: ManualClock;
let device: VirtualDevice;
let peripheral: VirtualBlePeripheral;
let c: AppController;
let requested: Parameters<BluetoothApi['requestDevice']>[0][];
let store: Map<string, string>;

/** Advance virtual time: the device loop, the transport and controller timers. */
async function run(ms: number) {
  for (let t = 0; t < ms; t += 5) {
    clock.advance(5);
    device.step();
    await vi.advanceTimersByTimeAsync(5);
    if (t % 100 === 0) await realImmediate(); // lets WebCrypto finish
  }
}

async function until(cond: () => boolean, maxMs = 20000) {
  for (let t = 0; t < maxMs && !cond(); t += 5) await run(5);
  expect(cond()).toBe(true);
}

/** Runs an async controller action while virtual time keeps moving. */
async function act<T>(p: Promise<T>, maxMs = 20000): Promise<T> {
  let done = false;
  let value!: T;
  void p.then((v) => {
    done = true;
    value = v;
  });
  await until(() => done, maxMs);
  return value;
}

function api(): BluetoothApi {
  return {
    async requestDevice(opts) {
      requested.push(opts);
      return peripheral;
    },
    async getAvailability() {
      return true;
    },
  };
}

const session = () => c.getSnapshot().session;
const lapNumbers = () => (session()?.laps ?? []).map((l) => l.lap);
const toasts = () => c.getSnapshot().toasts.map((t) => t.text).join(' | ');

async function connect() {
  await act(c.connectBluetooth());
  await until(() => c.getSnapshot().link.status === 'connected' && !!c.engine.link.device);
}

async function startSession() {
  c.setPrefs({ name: 'Heat 1', driver: 'Bot' });
  await act(c.startSession());
  expect(session()?.status).toBe('armed');
}

/** One vehicle pass, then enough time for the lap to reach the dashboard. */
async function pass(gapMs: number) {
  device.vehiclePass(0, 30);
  await run(gapMs);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  store = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  clock = new ManualClock(0);
  device = new VirtualDevice(clock, { board: 'esp32', blePasscode: PASS, random: mulberry32(3), startNearRollover: true });
  await run(800); // boot
  peripheral = new VirtualBlePeripheral(device);
  requested = [];
  c = new AppController();
  c.bluetoothApi = api();
});

afterEach(async () => {
  c.dispose();
  await vi.advanceTimersByTimeAsync(10);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Bluetooth discovery and connection', () => {
  it('asks the browser for timers advertising the lap-timer service', async () => {
    await connect();
    expect(requested).toHaveLength(1);
    expect(requested[0].filters).toEqual([{ services: [BLE_SERVICE_UUID] }, { namePrefix: BLE_NAME_PREFIX }]);
    expect(requested[0].optionalServices).toEqual([BLE_SERVICE_UUID]);
    const snap = c.getSnapshot();
    expect(snap.link.mode).toBe('bluetooth');
    expect(snap.link.device?.board).toBe('esp32-simulated');
    expect(snap.link.device?.ble).toBe(1);
    expect(snap.link.config?.min_lap_ms).toBe(3000);
    expect(snap.ble.deviceName).toBe('RB-LapTimer-51A0');
    expect(snap.ble.authed).toBe(false);
  });

  it('never exceeds the default 20-byte ATT payload in either direction', async () => {
    await connect();
    await run(3000);
    expect(peripheral.sentFrames.length).toBeGreaterThan(20);
    expect(peripheral.receivedFrames.length).toBeGreaterThan(0);
    for (const f of [...peripheral.sentFrames, ...peripheral.receivedFrames]) expect(f.length).toBeLessThanOrEqual(20);
  });

  it('uses larger frames when the timer negotiated a larger MTU', async () => {
    peripheral.mtu = 185;
    await connect();
    await run(2000);
    expect(Math.max(...peripheral.sentFrames.map((f) => f.length))).toBeGreaterThan(20);
    expect(c.getSnapshot().link.rx.parseErrors).toBe(0);
  });

  it('does nothing when the chooser is cancelled', async () => {
    c.bluetoothApi = {
      requestDevice: () => Promise.reject(new DOMException('User cancelled the requestDevice() chooser.', 'NotFoundError')),
    };
    await act(c.connectBluetooth());
    expect(c.getSnapshot().link.status).toBe('disconnected');
    expect(c.getSnapshot().toasts).toHaveLength(0);
  });

  it('reports a timer that cannot be reached', async () => {
    peripheral.faults.failConnects = 1;
    await act(c.connectBluetooth());
    expect(c.getSnapshot().link.status).toBe('disconnected');
    expect(toasts()).toMatch(/Could not connect to the timer over Bluetooth/);
  });

  it('disconnects cleanly when the user asks', async () => {
    await connect();
    await act(c.disconnect());
    await run(5000);
    expect(peripheral.connected).toBe(false);
    expect(c.getSnapshot().ble.reconnecting).toBe(false);
    expect(c.getSnapshot().link.status).toBe('disconnected');
  });
});

describe('race control over Bluetooth', () => {
  it('lets anyone watch but refuses control until the passcode is proven', async () => {
    await connect();
    c.setPrefs({ name: 'Heat 1' });
    await act(c.startSession());
    expect(session()).toBeNull(); // start refused
    expect(toasts()).toMatch(/race control is locked/);
    expect(device.state).toBe('idle');

    expect(await act(c.unlock('wrong-passcode'))).toBe(false);
    expect(toasts()).toMatch(/wrong passcode/);
    expect(c.getSnapshot().ble.authed).toBe(false);

    expect(await act(c.unlock(PASS))).toBe(true);
    expect(c.getSnapshot().ble.authed).toBe(true);
    await startSession();
    expect(device.state).toBe('armed');
  });

  it('never sends the passcode itself over the link', async () => {
    await connect();
    await act(c.unlock(PASS));
    const sent = new TextDecoder().decode(Uint8Array.from(peripheral.receivedFrames.flatMap((f) => Array.from(f.subarray(1)))));
    expect(sent).toContain('"cmd":"auth"');
    expect(sent).not.toContain(PASS);
  });

  it('refuses passcode changes over Bluetooth (USB only)', async () => {
    await connect();
    await act(c.unlock(PASS));
    const ack = await act(c.send({ cmd: 'ble_pass', pass: 'new-passcode-1' }));
    expect(ack).toMatchObject({ ok: false, err: 'forbidden' });
  });

  it('explains when no passcode is set on the timer', async () => {
    device = new VirtualDevice(clock, { board: 'esp32' });
    await run(800);
    peripheral = new VirtualBlePeripheral(device);
    await connect();
    expect(await act(c.unlock(PASS))).toBe(false);
    expect(toasts()).toMatch(/no race-control passcode is set/);
  });
});

describe('timing, reconnect and recovery over Bluetooth', () => {
  beforeEach(async () => {
    await connect();
    await act(c.unlock(PASS));
    await startSession();
  });

  it('records device-measured laps', async () => {
    await pass(12_000);
    await pass(11_500);
    await pass(500);
    expect(lapNumbers()).toEqual([1, 2]);
    expect(session()!.laps.map((l) => l.us)).toEqual([12_000_000, 11_500_000]);
    expect(session()!.source).toBe('bluetooth');
  });

  it('reconnects after a drop, re-unlocks, and recovers laps completed while disconnected', async () => {
    await pass(12_000);
    await pass(12_000); // lap 1 done
    expect(lapNumbers()).toEqual([1]);

    peripheral.faults.failConnects = 2; // the first two reconnects fail
    peripheral.dropLink();
    await run(50);
    expect(c.getSnapshot().ble.reconnecting).toBe(true);
    expect(c.getSnapshot().link.status).toBe('disconnected');

    // The ESP32 keeps timing while no dashboard is connected.
    await pass(1500);
    expect(lapNumbers()).toEqual([1]);
    expect(device.lapCount).toBe(2);
    await run(BLE_RECONNECT_DELAYS_MS[0] + BLE_RECONNECT_DELAYS_MS[1] + BLE_RECONNECT_DELAYS_MS[2]);
    await pass(500); // lap 3 may arrive live or by sync

    await until(() => c.getSnapshot().link.status === 'connected' && lapNumbers().length === 3, 30_000);
    expect(lapNumbers()).toEqual([1, 2, 3]);
    expect(session()!.laps[1].us).toBe(12_050_000); // 12 s + the 50 ms run after the drop: the device time, exactly
    expect(session()!.status).toBe('running');
    expect(session()!.notes.join(' ')).toMatch(/Connection lost/);
    await until(() => c.getSnapshot().ble.authed);
    expect(c.getSnapshot().ble.reconnecting).toBe(false);
    expect(toasts()).toMatch(/Bluetooth reconnected/);

    await act(c.stopSession()); // control works again without re-typing the passcode
    await until(() => session()!.status === 'stopped');
  });

  it('recovers a lap whose notification was lost', async () => {
    await pass(12_000);
    peripheral.faults.dropNotifications = 1; // the next frame (the lap) never arrives
    await pass(3000);
    await until(() => lapNumbers().length === 1);
    expect(c.engine.link.rx.gaps).toBeGreaterThan(0);
    expect(session()!.laps[0].us).toBe(12_000_000);
  });

  it('ignores duplicated frames and duplicated events', async () => {
    await pass(12_000);
    peripheral.faults.duplicateNotifications = 40;
    await pass(12_000);
    await until(() => lapNumbers().length === 1);
    const lap = session()!.laps[0];
    // The same lap event again (as a retransmission would look): kept once.
    peripheral.injectMessage(JSON.stringify({ type: 'lap', seq: 999_999, sid: session()!.sid, lap: 1, t: lap.t, us: lap.us }));
    await run(1500);
    expect(lapNumbers()).toEqual([1]);
    expect(c.engine.link.rx.duplicates).toBeGreaterThan(0);
  });

  it('survives malformed frames and messages', async () => {
    await pass(12_000);
    peripheral.emitNotification(new Uint8Array(0));
    peripheral.emitNotification(Uint8Array.of(0x13, 0x7b, 0x7d)); // continuation without start
    peripheral.injectMessage('{not json');
    peripheral.injectMessage('{"type":"lap","seq":5}'); // missing fields
    peripheral.injectMessage('x'.repeat(3000)); // oversize
    await pass(12_000);
    await until(() => lapNumbers().length === 1);
    expect(c.getSnapshot().link.status).toBe('connected');
    expect(c.engine.link.rx.parseErrors).toBeGreaterThanOrEqual(2);
    expect(c.getSnapshot().ble.frames!.malformed + c.getSnapshot().ble.frames!.lostFrames).toBeGreaterThan(0);
    expect(c.getSnapshot().ble.frames!.oversize).toBe(1);
  });

  it('keeps the session history in browser storage', async () => {
    await pass(12_000);
    await pass(500);
    await act(c.stopSession());
    await until(() => session()!.status === 'stopped');
    const saved = JSON.parse(store.get('racerbot.sessions.v1')!);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ source: 'bluetooth', status: 'stopped', name: 'Heat 1' });
    expect(saved[0].laps).toHaveLength(1);
  });
});

describe('browser compatibility messages', () => {
  it('needs HTTPS or localhost', () => {
    const s = webBluetoothSupport({ secure: false, hasApi: true });
    expect(s).toMatchObject({ ok: false, reason: 'insecure' });
    expect(!s.ok && s.message).toMatch(/HTTPS/);
  });

  it('names the platforms without Web Bluetooth', () => {
    const iphone = webBluetoothSupport({
      secure: true,
      hasApi: false,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/131 Mobile/15E148 Safari/604.1',
    });
    expect(!iphone.ok && iphone.message).toMatch(/iPhone and iPad/);
    const ff = webBluetoothSupport({ secure: true, hasApi: false, userAgent: 'Mozilla/5.0 (Windows NT 10.0; rv:133.0) Gecko/20100101 Firefox/133.0' });
    expect(!ff.ok && ff.message).toMatch(/Firefox/);
    const safari = webBluetoothSupport({
      secure: true,
      hasApi: false,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15',
    });
    expect(!safari.ok && safari.message).toMatch(/Safari/);
    expect(webBluetoothSupport({ secure: true, hasApi: true }).ok).toBe(true);
  });

  it('explains instead of failing when Connect Bluetooth is pressed without support', async () => {
    c.bluetoothApi = undefined;
    await act(c.connectBluetooth());
    expect(c.getSnapshot().ble.support.ok).toBe(false);
    expect(toasts()).toMatch(/Web Bluetooth|Chrome or Edge/);
  });

  it('rejects a Bluetooth adapter that is switched off', async () => {
    await expect(
      BleTransport.request({ requestDevice: async () => peripheral, getAvailability: async () => false }),
    ).rejects.toThrow(/turned off/);
  });
});
