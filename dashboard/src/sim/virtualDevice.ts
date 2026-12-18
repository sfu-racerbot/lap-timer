// Simulated lap timer: emulates firmware/src/main.cpp (or, with
// board: 'esp32', firmware/src/esp32/main_esp32.cpp) on top of the LapCore
// port. It speaks the same newline-delimited JSON protocol, so the dashboard
// processes its output through the identical parser and engine.
//
// Physical model: a virtual receiver that outputs LOW while the beam is
// blocked (the firmware default; the real receiver's polarity is unverified).
// Changing blocked_level in settings therefore behaves like a wrongly
// configured polarity would on real hardware.

import type { Bit, DeviceConfig } from '../protocol/types';
import { HISTORY, LapCore, type CoreEvent } from './lapCore';

export interface SimClock {
  now(): number; // monotonic ms
}

export class ManualClock implements SimClock {
  constructor(private t = 0) {}
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

export const realClock: SimClock = { now: () => performance.now() };

export interface AutoLapSettings {
  enabled: boolean;
  meanMs: number;
  jitterMs: number;
  bounce: boolean; // add a second short block 60 ms later (duplicate test)
}

const U32 = 0x1_0000_0000;
const SIM_RECEIVER_BLOCKED_LEVEL: Bit = 0;
const BOOT_DELAY_MS = 600; // bootloader wait after reset
const CMD_LINE_MAX = 160;

let bootCounter = 40;

const DEFAULT_CONFIG: DeviceConfig = {
  blocked_level: 0,
  pullup: true,
  debounce_us: 1000,
  min_lap_ms: 3000,
  block_warn_ms: 2000,
};

interface ScheduledEdge {
  atUs: number; // device time since boot (unwrapped)
  blocked: boolean;
}

export class VirtualDevice {
  onOutput: ((text: string) => void) | null = null;
  autoLaps: AutoLapSettings = { enabled: false, meanMs: 12000, jitterMs: 600, bounce: false };
  config: DeviceConfig = { ...DEFAULT_CONFIG };

  boot = 0;
  private core!: LapCore;
  private seq = 0;
  private diag = false;
  private overflowCount = 0;
  private bootAtMs = 0;
  private microsOffset = 0;
  private bootingUntilMs = 0;
  private lastHbMs = 0;
  private lastDiagMs = 0;
  private noiseWindowMs = 0;
  private noiseInWindow = 0;
  private edges: ScheduledEdge[] = [];
  private passBlocked = false;
  private obstructed = false;
  private physBlocked = false;
  private nextAutoUs: number | null = null;
  private rxPartial = '';
  private rxDiscard = false;

  constructor(
    private readonly clock: SimClock = realClock,
    private readonly opts: {
      startNearRollover?: boolean;
      random?: () => number;
      /** 'esp32' adds the ESP32 firmware's race support (race_laps/race_ms in
       * start, finish events) and reports board "esp32". Default: UNO. */
      board?: 'uno' | 'esp32';
      /** Boot counter source. Real firmware persists it (EEPROM/NVS) so every
       * boot gets a new id; a long-running simulator must do the same. */
      nextBoot?: () => number;
    } = {},
  ) {
    this.powerOn();
  }

  private get random(): () => number {
    return this.opts.random ?? Math.random;
  }

  // ------------------------------------------------------------- lifecycle

  private powerOn(): void {
    this.boot = this.opts.nextBoot ? this.opts.nextBoot() : ++bootCounter;
    this.seq = 0;
    this.diag = false;
    this.overflowCount = 0;
    this.bootAtMs = this.clock.now();
    // Start the virtual micros() 30 s before its 32-bit rollover so the
    // rollover path is exercised in every simulated session.
    this.microsOffset = this.opts.startNearRollover === false ? 0 : U32 - 30_000_000;
    this.bootingUntilMs = this.bootAtMs + BOOT_DELAY_MS;
    this.edges = [];
    this.passBlocked = false;
    this.nextAutoUs = null;
    this.rxPartial = '';
    this.rxDiscard = false;
    this.core = new LapCore((ev) => this.onCoreEvent(ev));
    this.applyConfig();
    this.lastHbMs = this.bootingUntilMs;
    this.sentHello = false;
    this.race = null;
  }

  private sentHello = false;
  // ESP32 race completion (mirrors lib/LapCore/src/RaceCore.cpp)
  private race: { laps: number; limitUs: number; startT: number | null; done: boolean } | null = null;

  get isEsp32(): boolean {
    return this.opts.board === 'esp32';
  }

  /** Simulates a reset (watchdog, brown-out, DTR auto-reset). */
  resetDevice(): void {
    this.powerOn();
  }

  private sinceBootUs(): number {
    return Math.round((this.clock.now() - this.bootAtMs) * 1000);
  }

  private micros(atUs = this.sinceBootUs()): number {
    return (this.microsOffset + atUs) % U32;
  }

  private rawLevel(): Bit {
    return this.physBlocked ? SIM_RECEIVER_BLOCKED_LEVEL : ((1 - SIM_RECEIVER_BLOCKED_LEVEL) as Bit);
  }

  private applyConfig(): void {
    this.core.configure(
      {
        blockedLevel: this.config.blocked_level,
        debounceUs: this.config.debounce_us,
        minLapUs: this.config.min_lap_ms * 1000,
        blockWarnUs: this.config.block_warn_ms * 1000,
      },
      this.rawLevel(),
      this.micros(),
    );
  }

  get booting(): boolean {
    return this.clock.now() < this.bootingUntilMs;
  }

  get state() {
    return this.core.state;
  }
  get lapCount() {
    return this.core.lapCount;
  }
  get beamPhysicallyBlocked() {
    return this.physBlocked;
  }
  get isObstructed() {
    return this.obstructed;
  }

  // ------------------------------------------------------------- physical inputs

  /** A vehicle passes the beam, blocking it for widthMs. */
  vehiclePass(delayMs = 0, widthMs = 25 + this.random() * 15): void {
    const at = this.sinceBootUs() + delayMs * 1000;
    this.edges.push({ atUs: at, blocked: true }, { atUs: at + Math.round(widthMs * 1000), blocked: false });
    if (this.autoLaps.bounce) {
      const b = at + 60_000;
      this.edges.push({ atUs: b, blocked: true }, { atUs: b + 12_000, blocked: false });
    }
    this.edges.sort((a, b) => a.atUs - b.atUs);
  }

  /** Short glitch pulses (100–500 us), each below the default 1 ms debounce. */
  noiseBurst(count = 8): void {
    let at = this.sinceBootUs() + 1000;
    for (let i = 0; i < count; i++) {
      const w = Math.round(100 + this.random() * 400);
      this.edges.push({ atUs: at, blocked: true }, { atUs: at + w, blocked: false });
      at += 3000 + Math.round(this.random() * 4000);
    }
    this.edges.sort((a, b) => a.atUs - b.atUs);
  }

  setObstructed(on: boolean): void {
    this.obstructed = on;
    this.updateLevel(this.sinceBootUs());
  }

  private updateLevel(atUs: number): void {
    const blocked = this.obstructed || this.passBlocked;
    if (blocked === this.physBlocked) return;
    this.physBlocked = blocked;
    this.core.onEdge(this.micros(atUs), this.rawLevel());
  }

  // ------------------------------------------------------------- main loop

  /** Equivalent of loop(); call every few ms. */
  step(): void {
    const nowMs = this.clock.now();
    if (nowMs < this.bootingUntilMs) return;
    if (!this.sentHello) {
      this.sentHello = true;
      this.sendHello();
      this.sendConfig();
    }
    const nowUs = this.sinceBootUs();

    if (this.autoLaps.enabled) {
      if (this.nextAutoUs === null) this.nextAutoUs = nowUs + 1_500_000;
      if (nowUs >= this.nextAutoUs) {
        this.vehiclePass();
        const jitter = (this.random() * 2 - 1) * this.autoLaps.jitterMs;
        this.nextAutoUs = nowUs + Math.max(500, this.autoLaps.meanMs + jitter) * 1000;
      }
    } else {
      this.nextAutoUs = null;
    }

    while (this.edges.length && this.edges[0].atUs <= nowUs) {
      const e = this.edges.shift()!;
      this.passBlocked = e.blocked;
      this.updateLevel(e.atUs);
    }
    this.core.poll(this.micros(nowUs), this.rawLevel(), false);

    if (nowMs - this.lastHbMs >= 1000) {
      this.lastHbMs = nowMs;
      this.sendHeartbeat();
    }
    if (this.diag && nowMs - this.lastDiagMs >= 200) {
      this.lastDiagMs = nowMs;
      this.sendStatus();
    }
  }

  // ------------------------------------------------------------- serial output

  private emit(type: string, fields: Record<string, unknown>): void {
    const line = JSON.stringify({ type, seq: ++this.seq, ...fields }) + '\n';
    this.onOutput?.(line);
  }

  private stateFields() {
    return { st: this.core.state, sid: this.core.sessionId, laps: this.core.lapCount };
  }

  private onCoreEvent(ev: CoreEvent): void {
    const sid = this.core.sessionId;
    switch (ev.type) {
      case 'beam':
        this.emit('beam', { b: ev.blocked ? 1 : 0, t: ev.t });
        break;
      case 'first':
        if (this.race) this.race.startT = ev.t;
        this.emit('first', { sid, t: ev.t });
        break;
      case 'lap': {
        this.emit('lap', { sid, lap: ev.lap, t: ev.t, us: ev.us });
        const r = this.race;
        if (r && !r.done && r.startT !== null) {
          const total = ev.t - r.startT;
          const why = r.laps > 0 && ev.lap >= r.laps ? 'laps' : r.limitUs > 0 && total >= r.limitUs ? 'time' : null;
          if (why) {
            r.done = true;
            this.emit('finish', { sid, laps: ev.lap, t: ev.t, us: total, why });
            this.core.stop();
          }
        }
        break;
      }
      case 'reject':
        this.emit('reject', { sid, lap: ev.lap, t: ev.t, us: ev.us, why: 'min_lap' });
        break;
      case 'noise': {
        if (!this.diag) break;
        const ms = this.clock.now();
        if (ms - this.noiseWindowMs >= 1000) {
          this.noiseWindowMs = ms;
          this.noiseInWindow = 0;
        }
        if (this.noiseInWindow >= 20) break;
        this.noiseInWindow++;
        this.emit('noise', { b: ev.blocked ? 1 : 0, t: ev.t, us: ev.us });
        break;
      }
      case 'blocked_warn':
        this.emit('warn', { code: 'beam_blocked', t: ev.t, ms: Math.floor(ev.us / 1000) });
        break;
      case 'blocked_clear':
        this.emit('warn', { code: 'beam_restored', t: ev.t });
        break;
      case 'state':
        this.emit('state', { ...this.stateFields(), t: ev.t });
        break;
    }
  }

  private sendHello(): void {
    this.emit('hello', {
      dev: 'sfu-racerbot-laptimer-sim',
      fw: this.isEsp32 ? '2.0.0-esp32-sim' : '1.0.0-sim',
      proto: 1,
      boot: this.boot,
      board: this.isEsp32 ? 'esp32-simulated' : 'simulated',
      res_us: this.isEsp32 ? 1 : 4,
      hist: HISTORY,
      ...(this.isEsp32 ? { race: 1, net: 1 } : {}),
    });
  }

  private sendConfig(): void {
    this.emit('cfg', { ...this.config });
  }

  private sendHeartbeat(): void {
    this.emit('hb', {
      up: this.core.now,
      ...this.stateFields(),
      beam: this.core.beamBlocked ? 1 : 0,
      raw: this.rawLevel(),
      warn: this.core.blockWarning,
      diag: this.diag,
    });
  }

  private sendStatus(): void {
    const c = this.core.counters;
    const st = this.core.state;
    this.emit('status', {
      up: this.core.now,
      ...this.stateFields(),
      ...(st === 'running' || st === 'stopped' ? { start: this.core.startT } : {}),
      raw: this.rawLevel(),
      beam: this.core.beamBlocked ? 1 : 0,
      warn: this.core.blockWarning,
      edges: c.edges,
      det: c.detected,
      acc: c.accepted,
      rej: c.rejected,
      noise: c.noise,
      ovf: this.overflowCount,
      ...(this.core.hasCrossing ? { since_us: this.core.now - this.core.lastDetected } : {}),
      diag: this.diag,
    });
  }

  private ack(id: number, cmd: string, ok: boolean, err?: string): void {
    this.emit('ack', { id, cmd, ok, ...(err ? { err } : {}) });
  }

  // ------------------------------------------------------------- serial input

  /** Bytes written by the dashboard. Dropped while the bootloader runs. */
  receive(text: string): void {
    if (this.booting) return;
    for (const ch of text) {
      if (ch === '\n') {
        if (this.rxDiscard) {
          this.rxDiscard = false;
          this.emit('err', { code: 'line_too_long' });
        } else if (this.rxPartial.length) {
          this.handleLine(this.rxPartial);
        }
        this.rxPartial = '';
      } else if (ch === '\r' || this.rxDiscard) {
        continue;
      } else if (this.rxPartial.length >= CMD_LINE_MAX - 1) {
        this.rxDiscard = true;
        this.rxPartial = '';
      } else {
        this.rxPartial += ch;
      }
    }
  }

  private handleLine(line: string): void {
    let obj: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
      obj = parsed as Record<string, unknown>;
    } catch {
      this.emit('err', { code: 'bad_json' });
      return;
    }
    const cmd = obj.cmd;
    if (typeof cmd !== 'string') {
      this.emit('err', { code: 'missing_cmd' });
      return;
    }
    const id = typeof obj.id === 'number' ? obj.id : 0;
    const uint = (k: string) => (typeof obj[k] === 'number' && Number.isInteger(obj[k]) ? (obj[k] as number) : undefined);
    const active = this.core.state === 'armed' || this.core.state === 'running';

    switch (cmd) {
      case 'hello':
        this.sendHello();
        this.sendConfig();
        this.sendStatus();
        this.ack(id, cmd, true);
        break;
      case 'ping':
        this.ack(id, cmd, true);
        break;
      case 'status':
        this.sendStatus();
        this.ack(id, cmd, true);
        break;
      case 'start': {
        const sid = uint('sid');
        const raceLaps = this.isEsp32 ? (uint('race_laps') ?? 0) : 0;
        const raceMs = this.isEsp32 ? (uint('race_ms') ?? 0) : 0;
        if (!sid || raceLaps > 10000 || raceMs > 86_400_000) this.ack(id, cmd, false, 'bad_value');
        else if (!this.core.start(sid)) this.ack(id, cmd, false, 'busy');
        else {
          this.race =
            raceLaps || raceMs ? { laps: raceLaps, limitUs: raceMs * 1000, startT: null, done: false } : null;
          this.ack(id, cmd, true);
        }
        break;
      }
      case 'stop': {
        const ok = this.core.stop();
        this.ack(id, cmd, ok, ok ? undefined : 'bad_state');
        break;
      }
      case 'reset':
        this.core.reset();
        this.race = null;
        this.ack(id, cmd, true);
        break;
      case 'get_config':
        this.sendConfig();
        this.ack(id, cmd, true);
        break;
      case 'set_config': {
        if (active) {
          this.ack(id, cmd, false, 'busy');
          break;
        }
        const next = { ...this.config };
        let bad = false;
        const bl = uint('blocked_level');
        if (bl !== undefined) bl > 1 ? (bad = true) : (next.blocked_level = bl as Bit);
        if (typeof obj.pullup === 'boolean') next.pullup = obj.pullup;
        const db = uint('debounce_us');
        if (db !== undefined) db > 50000 ? (bad = true) : (next.debounce_us = db);
        const ml = uint('min_lap_ms');
        if (ml !== undefined) ml < 100 || ml > 600000 ? (bad = true) : (next.min_lap_ms = ml);
        const bw = uint('block_warn_ms');
        if (bw !== undefined) bw < 100 || bw > 60000 ? (bad = true) : (next.block_warn_ms = bw);
        if (bad) {
          this.ack(id, cmd, false, 'bad_value');
          break;
        }
        this.config = next;
        this.applyConfig();
        this.sendConfig();
        this.ack(id, cmd, true);
        break;
      }
      case 'diag':
        if (typeof obj.on !== 'boolean') {
          this.ack(id, cmd, false, 'bad_value');
        } else {
          this.diag = obj.on;
          this.ack(id, cmd, true);
          if (this.diag) this.sendStatus();
        }
        break;
      case 'clear_counters':
        this.core.clearCounters();
        this.overflowCount = 0;
        this.ack(id, cmd, true);
        this.sendStatus();
        break;
      case 'sync': {
        const sid = uint('sid') ?? 0;
        let from = uint('from') ?? 1;
        if (this.core.state === 'idle' || sid !== this.core.sessionId) {
          this.ack(id, cmd, false, 'sid_mismatch');
          break;
        }
        if (from < 1) from = 1;
        const oldest = this.core.oldestAvailableLap();
        if (from < oldest) {
          this.emit('err', { code: 'history_lost', from, oldest });
          from = oldest;
        }
        for (let lap = from; lap <= this.core.lapCount; lap++) {
          const r = this.core.lapRecord(lap);
          if (r) this.emit('lap', { sid, lap, t: r.t, us: r.us, replay: true });
        }
        this.ack(id, cmd, true);
        break;
      }
      default:
        this.ack(id, cmd, false, 'unknown_cmd');
    }
  }
}
