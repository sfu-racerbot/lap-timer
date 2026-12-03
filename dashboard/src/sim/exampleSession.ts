// Generates a complete example session by running a VirtualDevice on a
// virtual clock through the normal engine pipeline (fast-forwarded, so it
// completes instantly). The result is labelled as simulated data.

import { TimingEngine } from '../engine/engine';
import { newDeviceSid, newSessionId, type Session } from '../engine/session';
import { encodeCommand } from '../protocol/parse';
import { ManualClock, VirtualDevice } from './virtualDevice';

/** Small deterministic PRNG so example sessions are reproducible per seed. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface ExampleOptions {
  laps?: number;
  meanMs?: number;
  jitterMs?: number;
  seed?: number;
  name?: string;
  driver?: string;
}

export function generateExampleSession(opts: ExampleOptions = {}): Session {
  const laps = opts.laps ?? 12;
  const random = mulberry32(opts.seed ?? Date.now());
  const clock = new ManualClock(0);
  const device = new VirtualDevice(clock, { random });
  let cmdId = 0;
  const engine = new TimingEngine({
    send: (cmd) => device.receive(encodeCommand(cmd, ++cmdId)),
    now: () => clock.now(),
    wall: () => Date.now(),
  });
  device.onOutput = (text) => engine.receiveChunk(text);
  engine.attach('simulation', 'Example generator');

  const run = (ms: number, until?: () => boolean) => {
    for (let t = 0; t < ms; t += 5) {
      clock.advance(5);
      device.step();
      if (until?.()) return;
    }
  };
  run(1000); // boot

  const sid = newDeviceSid();
  const session: Session = {
    id: newSessionId(),
    sid,
    name: opts.name ?? `Example session ${new Date().toLocaleString()}`,
    driver: opts.driver ?? 'Simulated',
    source: 'simulation',
    createdAt: Date.now(),
    fw: engine.link.device?.fw,
    boot: engine.link.device?.boot,
    config: engine.link.config ?? undefined,
    status: 'armed',
    startT: null,
    laps: [],
    rejected: 0,
    notes: ['Generated example session (simulated data).'],
  };
  engine.setSession(session);
  device.receive(encodeCommand({ cmd: 'start', sid }, ++cmdId));
  device.autoLaps = { enabled: true, meanMs: opts.meanMs ?? 11500, jitterMs: opts.jitterMs ?? 650, bounce: false };
  const meanMs = device.autoLaps.meanMs;
  run(Math.round(meanMs * 0.4 * laps), () => session.laps.length >= Math.floor(laps / 2));
  device.noiseBurst(); // some realistic glitches mid-session
  run((meanMs + 2000) * (laps + 2), () => session.laps.length >= laps);
  device.autoLaps = { ...device.autoLaps, enabled: false };
  device.receive(encodeCommand({ cmd: 'stop' }, ++cmdId));
  run(50);
  session.endedAt = Date.now();
  return session;
}
