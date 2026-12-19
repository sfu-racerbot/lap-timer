// The dashboard must work with only the timer (Bluetooth or USB) and the
// browser: no backend, no API, no Cloudflare Worker. Checked three ways:
//  1. no network API or API URL anywhere in the source or the page,
//  2. a full Bluetooth session and a simulation session with every network
//     API replaced by a trap that fails the test if it is called,
//  3. the production build (scripts/check-no-backend.mjs, run by npm run build).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';
import { sessionsToCsv } from '../src/engine/csv';
import { mulberry32 } from '../src/sim/exampleSession';
import { VirtualBlePeripheral } from '../src/sim/virtualBlePeripheral';
import { ManualClock, VirtualDevice } from '../src/sim/virtualDevice';
import { AppController } from '../src/store/controller';

const sources = import.meta.glob('../src/**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

const FORBIDDEN: [RegExp, string][] = [
  [/\bfetch\s*\(/, 'fetch()'],
  [/\bXMLHttpRequest\b/, 'XMLHttpRequest'],
  [/\bEventSource\b/, 'EventSource'],
  [/\bWebSocket\b/, 'WebSocket'],
  [/\bsendBeacon\b/, 'sendBeacon'],
  [/\/api\/v\d/, '/api/ URL'],
  [/VITE_API_BASE|VITE_TIMER_ID/, 'backend build variable'],
  [/workers\.dev|wrangler|cloudflare/i, 'Cloudflare reference'],
  [/https?:\/\/(?!www\.w3\.org)/, 'absolute http(s) URL'],
];

describe('no backend: source', () => {
  it('scans every source file', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(30);
  });

  it.each(Object.entries(sources))('%s uses no network API', (_file, text) => {
    for (const [re, what] of FORBIDDEN) expect(re.test(text), what).toBe(false);
  });

  it('the page loads nothing from another origin', () => {
    expect(indexHtml).not.toMatch(/(?:src|href)\s*=\s*["'](?:https?:)?\/\//i);
  });
});

describe('no backend: runtime', () => {
  const calls: string[] = [];
  const trap = (name: string) =>
    function () {
      calls.push(name);
      throw new Error(`${name} must not be used by the dashboard`);
    };
  const { setImmediate: immediate } = globalThis as unknown as { setImmediate(cb: () => void): void };
  const realImmediate = () => new Promise<void>((r) => immediate(r));

  beforeEach(() => {
    calls.length = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    vi.stubGlobal('fetch', trap('fetch'));
    vi.stubGlobal('XMLHttpRequest', trap('XMLHttpRequest'));
    vi.stubGlobal('EventSource', trap('EventSource'));
    vi.stubGlobal('WebSocket', trap('WebSocket'));
    vi.stubGlobal('navigator', { ...globalThis.navigator, userAgent: 'test', sendBeacon: trap('sendBeacon') });
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('runs a whole Bluetooth race session without touching the network', async () => {
    const clock = new ManualClock(0);
    const device = new VirtualDevice(clock, { board: 'esp32', blePasscode: 'pit-wall-pass', random: mulberry32(5) });
    const peripheral = new VirtualBlePeripheral(device);
    const c = new AppController();
    c.bluetoothApi = { requestDevice: async () => peripheral };
    const run = async (ms: number) => {
      for (let t = 0; t < ms; t += 5) {
        clock.advance(5);
        device.step();
        await vi.advanceTimersByTimeAsync(5);
        if (t % 100 === 0) await realImmediate();
      }
    };
    const act = async <T,>(p: Promise<T>) => {
      let done = false;
      void p.then(() => (done = true));
      for (let i = 0; i < 4000 && !done; i++) await run(5);
      expect(done).toBe(true);
      return p;
    };

    await run(800);
    await act(c.connectBluetooth());
    await run(500);
    expect(await act(c.unlock('pit-wall-pass'))).toBe(true);
    c.setPrefs({ name: 'Final', driver: 'Bot', raceMode: true, raceName: 'Cup', raceLaps: 2, raceTimeLimitS: 0 });
    await act(c.startSession());
    for (let i = 0; i < 3; i++) {
      device.vehiclePass(0, 30);
      await run(9000);
    }
    const s = c.getSnapshot().session!;
    expect(s.laps).toHaveLength(2);
    expect(s.finish?.laps).toBe(2); // race completion decided on the ESP32
    expect(s.status).toBe('stopped');
    expect(sessionsToCsv(c.getSnapshot().history)).toContain('bluetooth');
    await act(c.disconnect());
    c.dispose();
    expect(calls).toEqual([]);
  });

  it('runs simulation mode and example history without touching the network', async () => {
    const c = new AppController();
    c.addExampleSession();
    await c.startSimulation('esp32');
    await vi.advanceTimersByTimeAsync(2000);
    expect(c.getSnapshot().link.status).toBe('connected');
    await c.disconnect();
    c.dispose();
    expect(calls).toEqual([]);
  });
});
