// TimingEngine: the single event-processing path for device messages. The
// USB (Web Serial) link, the Bluetooth link and the simulated device all feed
// raw text in here, so every link uses exactly the same parsing and session
// logic: sequence checks, duplicate laps, gap detection and lap recovery.

import { LineBuffer } from '../protocol/lineBuffer';
import { parseDeviceLine } from '../protocol/parse';
import type {
  AckMsg,
  Bit,
  Command,
  DeviceConfig,
  DeviceMessage,
  DeviceState,
  HelloMsg,
  AuthMsg,
  BleMsg,
  StatusMsg,
} from '../protocol/types';
import { detectFinish, describeFormat } from '../race/race';
import { ClockSync } from './clock';
import { isActive, type DataSource, type Lap, type Session } from './session';

export type LinkStatus = 'disconnected' | 'connecting' | 'connected';

export interface LinkInfo {
  status: LinkStatus;
  mode: DataSource | null;
  portLabel: string;
  stale: boolean;
  lastRxMs: number | null;
  device: HelloMsg | null;
  helloAt: number | null; // monotonic ms of the last hello on this connection
  config: DeviceConfig | null;
  deviceState: DeviceState | null;
  deviceSid: number;
  deviceLaps: number;
  beam: Bit | null;
  raw: Bit | null;
  blockWarn: boolean;
  diag: boolean;
  counters: StatusMsg | null;
  countersAtMs: number | null;
  lastUp: number | null;
  ble: BleMsg | null; // ESP32 Bluetooth link status (ble_status reply)
  authChallenge: AuthMsg | null; // latest race-control challenge (Bluetooth)
  rx: { lines: number; parseErrors: number; duplicates: number; gaps: number; overflow: number };
}

export interface LogEntry {
  id: number;
  at: number; // wall clock ms
  dir: 'rx' | 'tx' | 'sys';
  kind: string;
  text: string;
}

export interface EngineHooks {
  send(cmd: Command): void;
  onAck?(ack: AckMsg): void;
  onSessionChange?(s: Session): void;
  now(): number; // monotonic ms (performance.now)
  wall(): number; // Date.now
}

export const STALE_AFTER_MS = 3500;
const LOG_LIMIT = 400;
const SYNC_RETRY_MS = 2000;

function emptyLink(): LinkInfo {
  return {
    status: 'disconnected',
    mode: null,
    portLabel: '',
    stale: false,
    lastRxMs: null,
    device: null,
    helloAt: null,
    config: null,
    deviceState: null,
    deviceSid: 0,
    deviceLaps: 0,
    beam: null,
    raw: null,
    blockWarn: false,
    diag: false,
    counters: null,
    countersAtMs: null,
    lastUp: null,
    ble: null,
    authChallenge: null,
    rx: { lines: 0, parseErrors: 0, duplicates: 0, gaps: 0, overflow: 0 },
  };
}

export class TimingEngine {
  link: LinkInfo = emptyLink();
  session: Session | null = null;
  log: LogEntry[] = [];
  errors: LogEntry[] = [];
  readonly clock = new ClockSync();
  /**
   * sid of a start command that has been sent but not yet acknowledged. Over
   * a network link, status messages produced before the device received the
   * command still show the old state; they must not interrupt the new session.
   */
  awaitingStart: number | null = null;

  private lineBuffer = new LineBuffer();
  private lastSeq: number | null = null;
  private lastSyncAt = -Infinity;
  private logId = 0;
  private listeners = new Set<() => void>();

  constructor(private readonly hooks: EngineHooks) {}

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    for (const fn of this.listeners) fn();
  }

  private sessionChanged(): void {
    if (this.session) this.hooks.onSessionChange?.(this.session);
  }

  addLog(dir: LogEntry['dir'], kind: string, text: string, isError = false): void {
    const entry = { id: ++this.logId, at: this.hooks.wall(), dir, kind, text };
    this.log.push(entry);
    if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
    if (isError) {
      this.errors.push(entry);
      if (this.errors.length > 100) this.errors.shift();
    }
  }

  private note(text: string): void {
    if (!this.session) return;
    const stamp = new Date(this.hooks.wall()).toLocaleTimeString();
    this.session.notes.push(`${stamp} — ${text}`);
  }

  // ---------------------------------------------------------------- link

  attach(mode: DataSource, portLabel: string): void {
    const keepDevice = this.link.device;
    this.link = { ...emptyLink(), status: 'connecting', mode, portLabel, device: keepDevice };
    this.lineBuffer.reset();
    this.lastSeq = null;
    this.clock.reset();
    this.addLog('sys', 'link', `Opening ${mode === 'simulation' ? 'simulated device' : portLabel}`);
    this.changed();
  }

  detach(reason: string, isError = false): void {
    if (this.link.status === 'disconnected') return;
    this.link.status = 'disconnected';
    this.link.stale = false;
    this.addLog('sys', 'link', `Disconnected: ${reason}`, isError);
    if (isActive(this.session)) {
      this.note(`Connection lost (${reason}). Laps after this point are recovered on reconnect only if the timer did not reset.`);
      this.sessionChanged();
    }
    this.changed();
  }

  /** Periodic housekeeping: stale-link detection. */
  tick(): void {
    if (this.link.status === 'disconnected' || this.link.lastRxMs === null) return;
    const stale = this.hooks.now() - this.link.lastRxMs > STALE_AFTER_MS;
    if (stale !== this.link.stale) {
      this.link.stale = stale;
      this.addLog('sys', 'link', stale ? 'No data from device for 3.5 s' : 'Device data resumed', stale);
      this.changed();
    }
  }

  logTx(line: string): void {
    this.addLog('tx', 'cmd', line.trim());
  }

  // ---------------------------------------------------------------- receive

  receiveChunk(chunk: string): void {
    const { lines, overflowed } = this.lineBuffer.push(chunk);
    if (overflowed) {
      this.link.rx.overflow += overflowed;
      this.addLog('sys', 'rx', `Dropped ${overflowed} over-length line(s)`, true);
    }
    for (const line of lines) this.receiveLine(line);
    if (lines.length || overflowed) this.changed();
  }

  private receiveLine(line: string): void {
    this.link.rx.lines++;
    this.link.lastRxMs = this.hooks.now();
    if (this.link.stale) this.link.stale = false;
    const parsed = parseDeviceLine(line);
    if (!parsed.ok) {
      this.link.rx.parseErrors++;
      this.addLog('rx', 'invalid', `${parsed.error}: ${line.slice(0, 120)}`, true);
      return;
    }
    const msg = parsed.msg;
    if (!this.acceptSequence(msg)) return;
    this.addLog('rx', msg.type, line);
    this.handle(msg);
  }

  /** Duplicate / gap / reset detection using the per-boot sequence number. */
  private acceptSequence(msg: DeviceMessage): boolean {
    if (msg.type === 'hello') {
      this.lastSeq = msg.seq;
      return true;
    }
    if (this.lastSeq !== null && msg.seq <= this.lastSeq) {
      const up = 'up' in msg ? msg.up : null;
      if (up !== null && this.link.lastUp !== null && up + 1_000_000 < this.link.lastUp) {
        // Sequence and uptime both went backwards: the device restarted and
        // its hello was lost.
        this.lastSeq = msg.seq;
        this.deviceRestarted(null);
        return true;
      }
      this.link.rx.duplicates++;
      this.addLog('rx', 'duplicate', `Ignored duplicate message seq ${msg.seq} (${msg.type})`);
      return false;
    }
    if (this.lastSeq !== null && msg.seq > this.lastSeq + 1) {
      this.link.rx.gaps++;
      this.addLog('sys', 'gap', `Missed ${msg.seq - this.lastSeq - 1} message(s) before seq ${msg.seq}`, true);
      if (isActive(this.session)) this.requestSync(true);
    }
    this.lastSeq = msg.seq;
    return true;
  }

  private handle(msg: DeviceMessage): void {
    if (this.link.status === 'connecting' && msg.type !== 'ack') this.link.status = 'connected';
    switch (msg.type) {
      case 'hello': {
        const prev = this.link.device;
        this.link.device = msg;
        this.link.helloAt = this.hooks.now();
        this.link.status = 'connected';
        if (msg.proto !== 1) {
          this.addLog('sys', 'proto', `Device speaks protocol v${msg.proto}; dashboard expects v1`, true);
        }
        if (prev && prev.boot !== msg.boot) this.deviceRestarted(msg);
        else this.clock.reset();
        this.link.lastUp = null;
        this.reconcileBoot();
        break;
      }
      case 'cfg': {
        const { blocked_level, pullup, debounce_us, min_lap_ms, block_warn_ms } = msg;
        this.link.config = { blocked_level, pullup, debounce_us, min_lap_ms, block_warn_ms };
        break;
      }
      case 'hb':
      case 'status': {
        this.clock.sample(this.hooks.now(), msg.up);
        this.link.lastUp = msg.up;
        this.link.deviceState = msg.st;
        this.link.deviceSid = msg.sid;
        this.link.deviceLaps = msg.laps;
        this.link.beam = msg.beam;
        this.link.raw = msg.raw;
        this.link.blockWarn = msg.warn;
        this.link.diag = msg.diag;
        if (msg.type === 'status') {
          this.link.counters = msg;
          this.link.countersAtMs = this.hooks.now();
        }
        this.reconcile(msg.st, msg.sid, msg.laps);
        break;
      }
      case 'state':
        this.link.deviceState = msg.st;
        this.link.deviceSid = msg.sid;
        this.link.deviceLaps = msg.laps;
        if (this.session && this.session.sid === msg.sid && this.session.status !== 'interrupted') {
          if (msg.st === 'armed' || msg.st === 'running' || msg.st === 'stopped') {
            const was = this.session.status;
            this.session.status = msg.st;
            if (msg.st === 'stopped' && was !== 'stopped') this.session.endedAt = this.hooks.wall();
            this.sessionChanged();
          }
        }
        break;
      case 'first':
        if (this.session && this.session.sid === msg.sid && this.session.status !== 'interrupted') {
          this.session.startT = msg.t;
          if (this.session.status === 'armed') this.session.status = 'running';
          this.sessionChanged();
        }
        break;
      case 'lap':
        this.handleLap(msg.sid, { lap: msg.lap, t: msg.t, us: msg.us }, !!msg.replay);
        break;
      case 'reject':
        if (this.session && this.session.sid === msg.sid) {
          this.session.rejected++;
          this.sessionChanged();
        }
        break;
      case 'beam':
        this.link.beam = msg.b;
        break;
      case 'noise':
        break;
      case 'warn':
        if (msg.code === 'beam_blocked') {
          this.link.blockWarn = true;
          this.addLog('sys', 'warn', `Beam blocked for ${((msg.ms ?? 0) / 1000).toFixed(1)} s`, true);
        } else if (msg.code === 'beam_restored') {
          this.link.blockWarn = false;
        } else {
          this.addLog('sys', 'warn', `Device warning: ${msg.code}`, true);
        }
        break;
      case 'err':
        if (msg.code === 'history_lost' && this.session) {
          this.note(`Laps ${msg.from}–${(msg.oldest ?? 1) - 1} could not be recovered (beyond device lap history).`);
          this.sessionChanged();
        }
        this.addLog('sys', 'device-error', `Device error: ${msg.code}`, true);
        break;
      case 'finish':
        if (this.session && this.session.sid === msg.sid && this.session.status !== 'interrupted') {
          this.session.finish = { laps: msg.laps, us: msg.us, t: msg.t, why: msg.why === 'time' ? 'time' : 'laps' };
          this.note(`Heat finished on the device after ${msg.laps} laps (${(msg.us / 1e6).toFixed(3)} s).`);
          this.addLog('sys', 'finish', `Heat finished: ${msg.laps} laps, ${(msg.us / 1e6).toFixed(3)} s (${msg.why})`);
          this.sessionChanged();
        }
        break;
      case 'ble':
        this.link.ble = msg;
        break;
      case 'auth':
        this.link.authChallenge = msg;
        break;
      case 'ack':
        if (!msg.ok) this.addLog('sys', 'nack', `Command ${msg.cmd} rejected: ${msg.err ?? 'unknown'}`, true);
        this.hooks.onAck?.(msg);
        break;
    }
  }

  private handleLap(sid: number, lap: Lap, replay: boolean): void {
    const s = this.session;
    if (!s || s.sid !== sid || s.status === 'interrupted') {
      this.addLog('sys', 'stale-lap', `Ignored lap ${lap.lap} for session ${sid} (not the current session)`);
      return;
    }
    if (s.laps.some((l) => l.lap === lap.lap)) {
      this.link.rx.duplicates++;
      this.addLog('sys', 'duplicate', `Ignored duplicate lap ${lap.lap}`);
      return;
    }
    const expected = maxLap(s) + 1;
    s.laps.push(lap);
    s.laps.sort((a, b) => a.lap - b.lap);
    if (s.status === 'armed') s.status = 'running';
    if (replay) this.addLog('sys', 'sync', `Recovered lap ${lap.lap} from device history`);
    if (lap.lap > expected) this.requestSync(true);
    this.checkLocalFinish(s);
    this.sessionChanged();
  }

  /**
   * Race completion for boards that do not decide it themselves (the UNO):
   * the finish is computed from the device-measured laps, and the dashboard
   * then stops the session. Only the stop is delayed by the link; the
   * finishing time is still the device's crossing timestamp.
   */
  private checkLocalFinish(s: Session): void {
    if (!s.race || s.finish || this.link.device?.race === 1) return;
    const finish = detectFinish(s.race, s.laps);
    if (!finish) return;
    s.finish = finish;
    this.note(`Heat finished (${describeFormat(s.race)}) after ${finish.laps} laps; stop sent by the dashboard.`);
    this.addLog('sys', 'finish', `Heat finished: ${finish.laps} laps, ${(finish.us / 1e6).toFixed(3)} s`);
    if (isActive(s) && this.link.status === 'connected') this.hooks.send({ cmd: 'stop' });
  }

  // ---------------------------------------------------------------- reconciliation

  private deviceRestarted(hello: HelloMsg | null): void {
    this.clock.reset();
    this.addLog('sys', 'reset', hello ? `Arduino reset detected (boot #${hello.boot})` : 'Arduino reset detected', true);
    if (isActive(this.session)) this.interrupt('Arduino reset — timing stopped on the device. Completed laps are kept.');
  }

  /** On hello: an active session survives only if the device did not reboot. */
  private reconcileBoot(): void {
    const s = this.session;
    if (!isActive(s) || !this.link.device) return;
    if (s.boot !== undefined && s.boot !== this.link.device.boot) {
      this.interrupt('Arduino restarted (opening the USB port resets an UNO). Completed laps are kept.');
    }
  }

  private reconcile(st: DeviceState, sid: number, laps: number): void {
    const s = this.session;
    if (!isActive(s)) return;
    if (this.awaitingStart === s.sid && sid !== s.sid) return;
    if (st === 'idle' || sid !== s.sid) {
      this.interrupt('The Arduino is no longer timing this session. Completed laps are kept.');
      return;
    }
    if (st === 'stopped' && s.status !== 'stopped') {
      s.status = 'stopped';
      s.endedAt = this.hooks.wall();
      this.sessionChanged();
    } else if (st === 'running' && s.status === 'armed') {
      s.status = 'running';
      this.sessionChanged();
    }
    if (laps > maxLap(s)) this.requestSync(false);
  }

  private interrupt(reason: string): void {
    const s = this.session;
    if (!s) return;
    s.status = 'interrupted';
    s.endedAt = this.hooks.wall();
    this.note(reason);
    this.addLog('sys', 'session', `Session "${s.name}" interrupted: ${reason}`, true);
    this.sessionChanged();
  }

  private requestSync(force: boolean): void {
    const s = this.session;
    if (!s || s.status === 'interrupted') return;
    const now = this.hooks.now();
    if (!force && now - this.lastSyncAt < SYNC_RETRY_MS) return;
    if (force && now - this.lastSyncAt < 250) return;
    this.lastSyncAt = now;
    const from = firstMissingLap(s);
    this.addLog('sys', 'sync', `Requesting lap history from lap ${from}`);
    this.hooks.send({ cmd: 'sync', sid: s.sid, from });
  }

  // ---------------------------------------------------------------- session control

  setSession(s: Session | null): void {
    this.session = s;
    this.changed();
  }

  notify(): void {
    this.changed();
  }
}

export function maxLap(s: Session): number {
  return s.laps.length ? s.laps[s.laps.length - 1].lap : 0;
}

/** First lap number not yet received (gaps first, then the next lap). */
export function firstMissingLap(s: Session): number {
  let expected = 1;
  for (const l of s.laps) {
    if (l.lap !== expected) return expected;
    expected++;
  }
  return expected;
}
