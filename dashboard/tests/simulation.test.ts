// End-to-end: VirtualDevice -> SimTransport (random fragmentation) ->
// TimingEngine, on a virtual clock. Same code path as the real serial link.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TimingEngine } from '../src/engine/engine';
import type { Session } from '../src/engine/session';
import { encodeCommand } from '../src/protocol/parse';
import type { Command } from '../src/protocol/types';
import { generateExampleSession, mulberry32 } from '../src/sim/exampleSession';
import { ManualClock, VirtualDevice } from '../src/sim/virtualDevice';
import { SimTransport } from '../src/transport/simTransport';

let clock: ManualClock;
let device: VirtualDevice;
let transport: SimTransport;
let engine: TimingEngine;
let cmdId = 0;

function send(cmd: Command) {
  const line = encodeCommand(cmd, ++cmdId);
  void transport.write(line);
}

/** Advance virtual time, stepping the device and flushing transport timers. */
function run(ms: number) {
  for (let t = 0; t < ms; t += 5) {
    clock.advance(5);
    device.step();
    vi.advanceTimersByTime(5);
  }
}

async function connect() {
  transport = new SimTransport(device, mulberry32(7));
  engine.attach('simulation', 'sim');
  await transport.open({
    onData: (t) => engine.receiveChunk(t),
    onClose: (r, e) => engine.detach(r, e),
  });
}

function newSession(sid: number): Session {
  return {
    id: 's', sid, name: 'Sim', driver: '', source: 'simulation', createdAt: 0,
    boot: engine.link.device?.boot, status: 'armed', startT: null, laps: [], rejected: 0, notes: [],
  };
}

beforeEach(async () => {
  vi.useFakeTimers();
  clock = new ManualClock(0);
  device = new VirtualDevice(clock, { random: mulberry32(1) });
  engine = new TimingEngine({ send, now: () => clock.now(), wall: () => 0 });
  await connect();
  run(1000); // bootloader delay + hello
});

afterEach(() => vi.useRealTimers());

describe('simulation mode (end to end)', () => {
  it('connects and identifies the simulated device', () => {
    expect(engine.link.status).toBe('connected');
    expect(engine.link.device?.board).toBe('simulated');
    expect(engine.link.config?.min_lap_ms).toBe(3000);
  });

  it('times manual crossings exactly, across the micros() rollover', () => {
    engine.setSession(newSession(500));
    send({ cmd: 'start', sid: 500 });
    run(50);
    device.vehiclePass(0, 30);
    run(10_000);
    device.vehiclePass(0, 30);
    run(25_000); // crosses the virtual 2^32 us rollover (~30 s after boot)
    device.vehiclePass(0, 30);
    run(200);
    const s = engine.session!;
    expect(s.status).toBe('running');
    expect(s.laps.map((l) => l.lap)).toEqual([1, 2]);
    expect(s.laps[0].us).toBe(10_000_000); // edges are scheduled at exact device times
    expect(s.laps[1].us).toBe(25_000_000);
    expect(s.laps[1].t).toBeGreaterThan(2 ** 32);
  });

  it('continuous laps, noise and bounces: only real laps count', () => {
    engine.setSession(newSession(501));
    send({ cmd: 'start', sid: 501 });
    device.autoLaps = { enabled: true, meanMs: 6000, jitterMs: 500, bounce: true };
    run(4000);
    device.noiseBurst();
    run(40_000);
    const s = engine.session!;
    expect(s.laps.length).toBeGreaterThanOrEqual(5);
    for (const l of s.laps) expect(l.us).toBeGreaterThan(5_000_000);
    expect(s.rejected).toBeGreaterThan(0); // bounces rejected by min lap
  });

  it('simulated blockage raises the warning', () => {
    device.setObstructed(true);
    run(3000);
    expect(engine.link.blockWarn).toBe(true);
    expect(engine.link.beam).toBe(1);
    device.setObstructed(false);
    run(100);
    expect(engine.link.blockWarn).toBe(false);
  });

  it('connection loss: laps during the outage are recovered on reconnect', async () => {
    engine.setSession(newSession(502));
    send({ cmd: 'start', sid: 502 });
    run(50);
    device.vehiclePass();
    run(4000);
    device.vehiclePass();
    run(500);
    expect(engine.session!.laps).toHaveLength(1);
    transport.drop();
    expect(engine.link.status).toBe('disconnected');
    run(4000);
    device.vehiclePass();
    run(4000);
    device.vehiclePass();
    run(4000);
    await connect();
    send({ cmd: 'hello' });
    run(3000);
    expect(engine.session!.status).toBe('running');
    expect(engine.session!.laps.map((l) => l.lap)).toEqual([1, 2, 3]);
  });

  it('device reset interrupts the session and keeps completed laps', () => {
    engine.setSession(newSession(503));
    send({ cmd: 'start', sid: 503 });
    run(50);
    device.vehiclePass();
    run(4000);
    device.vehiclePass();
    run(500);
    device.resetDevice();
    run(2000);
    expect(engine.session!.status).toBe('interrupted');
    expect(engine.session!.laps).toHaveLength(1);
    expect(engine.link.device?.boot).toBe(device.boot);
  });

  it('stop preserves results; set_config is refused while running', () => {
    engine.setSession(newSession(504));
    send({ cmd: 'start', sid: 504 });
    run(50);
    let nack = false;
    const prev = engine['hooks'].onAck;
    engine['hooks'].onAck = (a) => (nack ||= a.cmd === 'set_config' && !a.ok && a.err === 'busy');
    send({ cmd: 'set_config', min_lap_ms: 1000 });
    run(50);
    engine['hooks'].onAck = prev;
    expect(nack).toBe(true);
    device.vehiclePass();
    run(4000);
    device.vehiclePass();
    run(200);
    send({ cmd: 'stop' });
    run(50);
    expect(engine.session!.status).toBe('stopped');
    expect(engine.session!.laps).toHaveLength(1);
  });

  it('generates a complete example session through the same pipeline', () => {
    vi.useRealTimers();
    const s = generateExampleSession({ laps: 8, seed: 3, meanMs: 9000 });
    expect(s.source).toBe('simulation');
    expect(s.status).toBe('stopped');
    expect(s.laps.map((l) => l.lap)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (const l of s.laps) expect(Math.abs(l.us - 9_000_000)).toBeLessThan(1_000_000);
  });
});
