// TypeScript port of firmware/lib/LapCore (LapCore.cpp). Used only by the
// simulated device, so simulation mode exercises the same debounce, minimum
// lap and obstruction rules as the firmware. Keep the two in sync.
//
// Inputs are raw 32-bit micros() values (0..2^32-1) that wrap like the
// ATmega's timer; they are extended to a 53-bit-safe number timeline.

import type { DeviceState } from '../protocol/types';

export type CoreEvent =
  | { type: 'beam'; blocked: boolean; t: number }
  | { type: 'first'; t: number }
  | { type: 'lap'; lap: number; t: number; us: number }
  | { type: 'reject'; lap: number; t: number; us: number }
  | { type: 'noise'; blocked: boolean; t: number; us: number }
  | { type: 'blocked_warn'; t: number; us: number }
  | { type: 'blocked_clear'; t: number }
  | { type: 'state'; t: number };

export interface CoreConfig {
  blockedLevel: 0 | 1;
  debounceUs: number;
  minLapUs: number;
  blockWarnUs: number;
}

export interface CoreCounters {
  edges: number;
  detected: number;
  accepted: number;
  rejected: number;
  noise: number;
}

const U32 = 0x1_0000_0000;
export const HISTORY = 16;

export class LapCore {
  private cfg: CoreConfig = { blockedLevel: 0, debounceUs: 1000, minLapUs: 3_000_000, blockWarnUs: 2_000_000 };
  private haveTime = false;
  private lastLow = 0;
  private lastExt = 0;

  private stableBlocked = false;
  private candActive = false;
  private candBlocked = false;
  private candSince = 0;
  private blockedSince = 0;
  private warned = false;

  state: DeviceState = 'idle';
  sessionId = 0;
  lapCount = 0;
  startT = 0;
  private lastCross = 0;
  private history: number[] = new Array(HISTORY).fill(0);

  hasCrossing = false;
  lastDetected = 0;
  counters: CoreCounters = { edges: 0, detected: 0, accepted: 0, rejected: 0, noise: 0 };

  constructor(private readonly sink: (ev: CoreEvent) => void) {}

  get config(): CoreConfig {
    return this.cfg;
  }
  get beamBlocked(): boolean {
    return this.stableBlocked;
  }
  get blockWarning(): boolean {
    return this.warned;
  }
  get now(): number {
    return this.lastExt;
  }

  extend(t: number): number {
    t = ((t % U32) + U32) % U32;
    if (!this.haveTime) {
      this.haveTime = true;
      this.lastLow = t;
      this.lastExt = t;
      return t;
    }
    let d = (t - this.lastLow + U32) % U32;
    if (d >= U32 / 2) d -= U32; // signed 32-bit distance
    if (d >= 0) {
      this.lastLow = t;
      this.lastExt += d;
      return this.lastExt;
    }
    return Math.max(0, this.lastExt + d);
  }

  configure(cfg: CoreConfig, rawLevel: 0 | 1, nowUs: number): void {
    this.cfg = { ...cfg };
    const now = this.extend(nowUs);
    const blocked = rawLevel === this.cfg.blockedLevel;
    this.candActive = false;
    this.warned = false;
    if (blocked !== this.stableBlocked) {
      this.stableBlocked = blocked;
      if (blocked) this.blockedSince = now;
      this.sink({ type: 'beam', blocked, t: now });
    } else if (blocked) {
      this.blockedSince = now;
    }
  }

  onEdge(tUs: number, rawLevel: 0 | 1): void {
    this.counters.edges++;
    this.processLevel(this.extend(tUs), rawLevel === this.cfg.blockedLevel);
  }

  poll(nowUs: number, rawLevel: 0 | 1, edgePending: boolean): void {
    const now = this.extend(nowUs);
    if (edgePending) return;
    this.settle(now);
    const blocked = rawLevel === this.cfg.blockedLevel;
    const believed = this.candActive ? this.candBlocked : this.stableBlocked;
    if (blocked !== believed) {
      this.processLevel(now, blocked);
      this.settle(now);
    }
    if (this.stableBlocked && !this.warned && now - this.blockedSince >= this.cfg.blockWarnUs) {
      this.warned = true;
      this.sink({ type: 'blocked_warn', t: this.blockedSince, us: now - this.blockedSince });
    }
  }

  start(sid: number): boolean {
    if (this.state !== 'idle' && this.state !== 'stopped') return false;
    this.sessionId = sid;
    this.lapCount = 0;
    this.startT = 0;
    this.lastCross = 0;
    this.history.fill(0);
    this.setState('armed', this.lastExt);
    return true;
  }

  stop(): boolean {
    if (this.state !== 'armed' && this.state !== 'running') return false;
    this.setState('stopped', this.lastExt);
    return true;
  }

  reset(): void {
    this.sessionId = 0;
    this.lapCount = 0;
    this.startT = 0;
    this.lastCross = 0;
    this.history.fill(0);
    if (this.state !== 'idle') this.setState('idle', this.lastExt);
  }

  clearCounters(): void {
    this.counters = { edges: 0, detected: 0, accepted: 0, rejected: 0, noise: 0 };
    this.hasCrossing = false;
  }

  oldestAvailableLap(): number {
    return this.lapCount < HISTORY ? 1 : this.lapCount - HISTORY + 2;
  }

  lapRecord(lap: number): { t: number; us: number } | null {
    if (lap === 0 || lap > this.lapCount || lap < this.oldestAvailableLap()) return null;
    const t = this.history[lap % HISTORY];
    return { t, us: t - this.history[(lap - 1) % HISTORY] };
  }

  private processLevel(t: number, blocked: boolean): void {
    this.settle(t);
    if (this.candActive) {
      if (blocked === this.candBlocked) return;
      this.candActive = false;
      this.counters.noise++;
      this.sink({ type: 'noise', blocked: this.candBlocked, t: this.candSince, us: t - this.candSince });
      return;
    }
    if (blocked === this.stableBlocked) return;
    this.candActive = true;
    this.candBlocked = blocked;
    this.candSince = t;
    this.settle(t);
  }

  private settle(now: number): void {
    if (this.candActive && now - this.candSince >= this.cfg.debounceUs) {
      this.candActive = false;
      this.commit(this.candBlocked, this.candSince);
    }
  }

  private commit(blocked: boolean, t: number): void {
    this.stableBlocked = blocked;
    this.sink({ type: 'beam', blocked, t });
    if (blocked) {
      this.blockedSince = t;
      this.warned = false;
      this.counters.detected++;
      this.hasCrossing = true;
      this.lastDetected = t;
      this.handleCrossing(t);
    } else if (this.warned) {
      this.warned = false;
      this.sink({ type: 'blocked_clear', t });
    }
  }

  private handleCrossing(t: number): void {
    if (this.state === 'armed') {
      this.startT = t;
      this.lastCross = t;
      this.lapCount = 0;
      this.history[0] = t;
      this.counters.accepted++;
      this.sink({ type: 'first', t });
      this.setState('running', t);
    } else if (this.state === 'running') {
      const dt = t - this.lastCross;
      if (dt < this.cfg.minLapUs) {
        this.counters.rejected++;
        this.sink({ type: 'reject', lap: this.lapCount + 1, t, us: dt });
        return;
      }
      this.lapCount++;
      this.history[this.lapCount % HISTORY] = t;
      this.lastCross = t;
      this.counters.accepted++;
      this.sink({ type: 'lap', lap: this.lapCount, t, us: dt });
    }
  }

  private setState(s: DeviceState, t: number): void {
    this.state = s;
    this.sink({ type: 'state', t });
  }
}
