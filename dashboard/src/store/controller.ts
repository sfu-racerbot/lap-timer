// AppController: owns the transport, the TimingEngine, the simulator and
// persistence, and exposes an immutable snapshot for React.

import { TimingEngine, type LinkInfo, type LogEntry } from '../engine/engine';
import { isActive, newDeviceSid, newSessionId, type Session } from '../engine/session';
import type { RaceInfo } from '../race/race';
import { fetchJson, listTimers, RemoteTransport, type TimerSummary } from '../transport/remote';
import { encodeCommand } from '../protocol/parse';
import type { AckMsg, Command, DeviceConfig } from '../protocol/types';
import { generateExampleSession } from '../sim/exampleSession';
import { realClock, VirtualDevice, type AutoLapSettings } from '../sim/virtualDevice';
import { SimTransport } from '../transport/simTransport';
import type { Transport } from '../transport/types';
import { WebSerialTransport } from '../transport/webSerial';
import { loadPrefs, loadSessions, savePrefs, saveSessions, type Prefs } from './storage';

const TOKEN_KEY = 'racerbot.remoteToken';

function loadToken(): string {
  try {
    return (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(TOKEN_KEY)) || '';
  } catch {
    return '';
  }
}

export const ACK_TIMEOUT_MS = 2500;

export interface Toast {
  id: number;
  kind: 'info' | 'error' | 'success';
  text: string;
}

export interface SimState {
  autoLaps: AutoLapSettings;
  obstructed: boolean;
  linkDropped: boolean;
  booting: boolean;
}

export interface Snapshot {
  version: number;
  link: LinkInfo;
  session: Session | null;
  log: readonly LogEntry[];
  errors: readonly LogEntry[];
  history: readonly Session[];
  prefs: Prefs;
  toasts: readonly Toast[];
  sim: SimState | null;
  remote: RemoteState;
}

export interface RemoteState {
  /** Access token for the local reference backend (kept for this tab only). */
  hasToken: boolean;
  timers: TimerSummary[] | null;
  timersError: string | null;
  stream: 'connecting' | 'open' | 'retrying' | null;
  streamDetail: string;
}

interface Pending {
  resolve(ack: AckMsg): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export class AppController {
  readonly engine: TimingEngine;
  private transport: Transport | null = null;
  private sim: { device: VirtualDevice; transport: SimTransport; timer: ReturnType<typeof setInterval>; linkDropped: boolean } | null = null;
  private history: Session[];
  private prefs: Prefs;
  private toasts: Toast[] = [];
  private pending = new Map<number, Pending>();
  private nextCmdId = 1;
  private nextToastId = 1;
  private helloTimers: ReturnType<typeof setTimeout>[] = [];
  private listeners = new Set<() => void>();
  private snapshot!: Snapshot;
  private version = 0;
  private emitQueued = false;
  private tickTimer: ReturnType<typeof setInterval>;
  private remoteToken = loadToken();
  private remote: RemoteState = {
    hasToken: false,
    timers: null,
    timersError: null,
    stream: null,
    streamDetail: '',
  };
  private adopting: number | null = null;
  private adoptFailed = new Set<number>();
  /** Injectable for tests. */
  fetchImpl: typeof fetch = (...a: Parameters<typeof fetch>) => fetch(...a);

  constructor() {
    this.history = loadSessions();
    this.prefs = loadPrefs();
    this.engine = new TimingEngine({
      send: (cmd) => void this.send(cmd).catch(() => undefined),
      onAck: (ack) => this.resolveAck(ack),
      onSessionChange: (s) => this.persistSession(s),
      now: () => performance.now(),
      wall: () => Date.now(),
    });
    // A session left active by a previous page load is resumed if the same
    // Arduino boot is still timing it, otherwise marked interrupted on hello.
    const active = [...this.history].reverse().find((s) => isActive(s));
    if (active) {
      active.notes.push(`${new Date().toLocaleTimeString()} — Dashboard reloaded while the session was active.`);
      this.engine.session = active;
    }
    this.engine.subscribe(() => {
      this.maybeAdoptRemoteSession();
      this.queueEmit();
    });
    this.tickTimer = setInterval(() => this.engine.tick(), 500);
    this.rebuild();
  }

  // ------------------------------------------------------------ store API

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): Snapshot => this.snapshot;

  private rebuild(): void {
    const e = this.engine;
    this.snapshot = {
      version: ++this.version,
      link: { ...e.link, rx: { ...e.link.rx } },
      session: e.session ? { ...e.session, laps: [...e.session.laps], notes: [...e.session.notes] } : null,
      log: [...e.log],
      errors: [...e.errors],
      history: [...this.history],
      prefs: { ...this.prefs },
      toasts: [...this.toasts],
      sim: this.sim
        ? {
            autoLaps: { ...this.sim.device.autoLaps },
            obstructed: this.sim.device.isObstructed,
            linkDropped: this.sim.linkDropped,
            booting: this.sim.device.booting,
          }
        : null,
      remote: { ...this.remote, hasToken: !!this.remoteToken },
    };
  }

  private queueEmit(): void {
    if (this.emitQueued) return;
    this.emitQueued = true;
    queueMicrotask(() => {
      this.emitQueued = false;
      this.rebuild();
      for (const fn of this.listeners) fn();
    });
  }

  dispose(): void {
    clearInterval(this.tickTimer);
    void this.disconnect();
  }

  // ------------------------------------------------------------ toasts

  toast(kind: Toast['kind'], text: string): void {
    const id = this.nextToastId++;
    this.toasts.push({ id, kind, text });
    if (this.toasts.length > 4) this.toasts.shift();
    setTimeout(() => this.dismissToast(id), kind === 'error' ? 8000 : 4000);
    this.queueEmit();
  }

  dismissToast(id: number): void {
    this.toasts = this.toasts.filter((t) => t.id !== id);
    this.queueEmit();
  }

  // ------------------------------------------------------------ prefs / history

  setPrefs(p: Partial<Prefs>): void {
    this.prefs = { ...this.prefs, ...p };
    savePrefs(this.prefs);
    this.queueEmit();
  }

  private persistSession(s: Session): void {
    const i = this.history.findIndex((h) => h.id === s.id);
    if (i >= 0) this.history[i] = s;
    else this.history.push(s);
    this.save();
  }

  private save(): void {
    if (!saveSessions(this.history)) this.toast('error', 'Browser storage is full — export and delete old sessions.');
    this.queueEmit();
  }

  deleteSession(id: string): void {
    this.history = this.history.filter((s) => s.id !== id);
    if (this.engine.session?.id === id) this.engine.setSession(null);
    this.save();
  }

  addExampleSession(): Session {
    const s = generateExampleSession({ driver: this.prefs.driver || 'Simulated' });
    this.history.push(s);
    this.save();
    this.toast('success', `Generated simulated session with ${s.laps.length} laps (see History).`);
    return s;
  }

  // ------------------------------------------------------------ commands

  send(cmd: Command): Promise<AckMsg> {
    const t = this.transport;
    if (!t) return Promise.reject(new Error('Not connected'));
    const id = this.nextCmdId++;
    const line = encodeCommand(cmd, id);
    this.engine.logTx(line);
    return new Promise<AckMsg>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`No reply from the device to "${cmd.cmd}"`));
      }, t.ackTimeoutMs ?? ACK_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      t.write(line).catch((err: unknown) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  private resolveAck(ack: AckMsg): void {
    const p = this.pending.get(ack.id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(ack.id);
    p.resolve(ack);
  }

  private failPending(reason: string): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
  }

  /** Sends a command and reports failures as toasts. Returns the ack if ok. */
  private async command(cmd: Command, failText: string): Promise<AckMsg | null> {
    try {
      const ack = await this.send(cmd);
      if (!ack.ok) {
        this.toast('error', `${failText}: device replied "${ack.err ?? 'error'}"`);
        return null;
      }
      return ack;
    } catch (err) {
      this.toast('error', `${failText}: ${(err as Error).message}`);
      return null;
    }
  }

  // ------------------------------------------------------------ connection

  get connected(): boolean {
    return this.transport !== null && this.engine.link.status === 'connected';
  }

  async connectSerial(): Promise<void> {
    let t: WebSerialTransport;
    try {
      t = await WebSerialTransport.request();
    } catch (err) {
      if ((err as DOMException)?.name === 'NotFoundError') return; // picker cancelled
      this.toast('error', (err as Error).message);
      return;
    }
    await this.disconnect();
    await this.openTransport(t);
  }

  async startSimulation(board: 'uno' | 'esp32' = 'esp32'): Promise<void> {
    await this.disconnect();
    const device = new VirtualDevice(realClock, { board });
    const transport = new SimTransport(device);
    const timer = setInterval(() => {
      device.step();
      if (this.sim && this.sim.device.booting !== this.snapshot.sim?.booting) this.queueEmit();
    }, 5);
    this.sim = { device, transport, timer, linkDropped: false };
    await this.openTransport(transport);
  }

  private async openTransport(t: Transport): Promise<void> {
    this.engine.attach(t.kind, t.label);
    try {
      await t.open({
        onData: (text) => this.engine.receiveChunk(text),
        onClose: (reason, isError) => {
          if (this.transport !== t) return;
          this.transport = null;
          this.clearHelloTimers();
          this.failPending(reason);
          this.engine.detach(reason, isError);
          this.toast('error', `Connection lost: ${reason}`);
        },
      });
    } catch (err) {
      if (t.kind === 'remote') {
        this.engine.detach(`could not reach the server (${(err as Error).message})`, true);
        this.toast('error', `Could not connect to the timer: ${(err as Error).message}`);
        return;
      }
      this.engine.detach(`could not open port (${(err as Error).message})`, true);
      this.toast('error', 'Could not open the serial port. Close the PlatformIO/Arduino serial monitor and try again.');
      return;
    }
    this.transport = t;
    await t.write('\n').catch(() => undefined); // flush any partial line on the device
    // Opening the port resets an UNO; its bootloader runs ~1–2 s before the
    // firmware sends hello. Ask explicitly in case it did not reset.
    const openedAt = performance.now();
    const helloSeen = () => (this.engine.link.helloAt ?? -1) >= openedAt;
    this.clearHelloTimers();
    for (const delay of [300, 2200, 4500]) {
      this.helloTimers.push(
        setTimeout(() => {
          if (this.transport === t && !helloSeen()) void this.send({ cmd: 'hello' }).catch(() => undefined);
        }, delay),
      );
    }
    this.helloTimers.push(
      setTimeout(() => {
        if (this.transport === t && !helloSeen()) {
          this.engine.addLog('sys', 'link', 'No hello from device after 7 s', true);
          this.toast(
            'error',
            t.kind === 'remote'
              ? 'The timer is not reporting to the server. Check it is powered and connected to Wi-Fi (Diagnostics over USB: net_status).'
              : 'No response from the device. Check the firmware is uploaded and the correct port was chosen.',
          );
        }
      }, 7000),
    );
  }

  private clearHelloTimers(): void {
    this.helloTimers.forEach(clearTimeout);
    this.helloTimers = [];
  }

  async disconnect(): Promise<void> {
    this.clearHelloTimers();
    const t = this.transport;
    this.transport = null;
    this.failPending('Disconnected');
    if (t) await t.close();
    if (this.sim) {
      clearInterval(this.sim.timer);
      this.sim = null;
    }
    this.remote.stream = null;
    this.engine.detach('closed by user');
    this.queueEmit();
  }

  // ------------------------------------------------------------ session control

  async startSession(): Promise<void> {
    const link = this.engine.link;
    if (!this.connected || !link.device) {
      this.toast('error', 'Connect the Arduino (or start simulation) first.');
      return;
    }
    if (link.deviceState === 'armed' || link.deviceState === 'running') {
      this.toast('error', 'The device is already timing a session. Stop it first.');
      return;
    }
    const prev = this.engine.session;
    const n = this.history.length + 1;
    const race = this.raceInfo();
    const session: Session = {
      id: newSessionId(),
      sid: newDeviceSid(),
      name: this.prefs.name.trim() || `Session ${n}`,
      driver: this.prefs.driver.trim(),
      source: link.mode ?? 'serial',
      createdAt: Date.now(),
      fw: link.device.fw,
      boot: link.device.boot,
      config: link.config ?? undefined,
      status: 'armed',
      startT: null,
      laps: [],
      rejected: 0,
      notes: [],
      ...(race ? { race } : {}),
      ...(this.transport?.kind === 'remote' ? { timerId: this.prefs.timerId } : {}),
      board: link.device.board,
    };
    this.engine.setSession(session);
    this.transport?.setSessionMeta?.({ name: session.name, driver: session.driver, ...(race ? { race } : {}) });
    this.engine.awaitingStart = session.sid;
    const ack = await this.command(
      {
        cmd: 'start',
        sid: session.sid,
        ...(race && race.laps ? { race_laps: race.laps } : {}),
        ...(race && race.timeLimitMs ? { race_ms: race.timeLimitMs } : {}),
      },
      'Start failed',
    );
    if (this.engine.awaitingStart === session.sid) this.engine.awaitingStart = null;
    if (!ack) {
      this.engine.setSession(prev);
      return;
    }
    this.persistSession(session);
  }

  async stopSession(): Promise<void> {
    const s = this.engine.session;
    if (!this.connected) {
      if (isActive(s)) {
        s.status = 'interrupted';
        s.endedAt = Date.now();
        s.notes.push(`${new Date().toLocaleTimeString()} — Stopped from the dashboard while disconnected.`);
        this.persistSession(s);
        this.engine.notify();
      }
      return;
    }
    await this.command({ cmd: 'stop' }, 'Stop failed');
  }

  /** Clears the live session. keep=false also deletes it from history. */
  async resetSession(keep: boolean): Promise<void> {
    if (this.connected) {
      const ack = await this.command({ cmd: 'reset' }, 'Reset failed');
      if (!ack) return;
    }
    const s = this.engine.session;
    if (s) {
      if (keep) {
        if (isActive(s)) {
          s.status = 'stopped';
          s.endedAt = Date.now();
        }
        s.notes.push(`${new Date().toLocaleTimeString()} — Session reset; results kept.`);
        this.persistSession(s);
      } else {
        this.history = this.history.filter((h) => h.id !== s.id);
        this.save();
      }
    }
    this.engine.setSession(null);
  }

  async applyConfig(cfg: Partial<DeviceConfig>): Promise<boolean> {
    const ack = await this.command({ cmd: 'set_config', ...cfg }, 'Configuration not applied');
    if (ack) this.toast('success', 'Sensor configuration saved to the Arduino (EEPROM).');
    return !!ack;
  }

  async setDiagnostics(on: boolean): Promise<void> {
    if (this.connected) await this.command({ cmd: 'diag', on }, 'Diagnostics mode');
  }

  /** ESP32 over USB only: Wi-Fi and backend link status (net_* is refused remotely). */
  async requestNetStatus(): Promise<void> {
    if (this.connected && this.transport?.kind === 'serial') await this.command({ cmd: 'net_status' }, 'Network status');
  }

  async clearCounters(): Promise<void> {
    await this.command({ cmd: 'clear_counters' }, 'Clear counters');
  }

  /** Race format for the next session, or undefined for an open session. */
  raceInfo(): RaceInfo | undefined {
    const p = this.prefs;
    if (!p.raceMode) return undefined;
    const laps = Math.max(0, Math.floor(p.raceLaps));
    const timeLimitMs = Math.max(0, Math.floor(p.raceTimeLimitS)) * 1000;
    if (!laps && !timeLimitMs) return undefined;
    return { name: p.raceName.trim() || 'Race', laps, timeLimitMs };
  }

  // ------------------------------------------------------------ network timer

  setRemoteToken(token: string): void {
    this.remoteToken = token.trim();
    try {
      if (this.remoteToken) sessionStorage.setItem(TOKEN_KEY, this.remoteToken);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch {
      /* storage unavailable: keep in memory */
    }
    this.queueEmit();
  }

  async refreshTimers(): Promise<void> {
    try {
      this.remote.timers = await listTimers(this.prefs.apiBase, this.remoteToken || undefined, this.fetchImpl);
      this.remote.timersError = null;
    } catch (err) {
      this.remote.timers = null;
      this.remote.timersError = (err as Error).message;
    }
    this.queueEmit();
  }

  async connectRemote(timerId = this.prefs.timerId): Promise<void> {
    const id = timerId.trim();
    if (!id) {
      this.toast('error', 'Enter the timer id (Settings → Network timer).');
      return;
    }
    if (id !== this.prefs.timerId) this.setPrefs({ timerId: id });
    await this.disconnect();
    this.adoptFailed.clear();
    const t = new RemoteTransport({
      apiBase: this.prefs.apiBase,
      timerId: id,
      token: this.remoteToken || undefined,
      fetch: this.fetchImpl,
      onLinkChange: (state, detail) => {
        this.remote.stream = state;
        this.remote.streamDetail = detail ?? '';
        if (state === 'retrying') this.engine.addLog('sys', 'link', `Server stream lost; ${detail ?? 'reconnecting'}`, true);
        this.queueEmit();
      },
    });
    await this.openTransport(t);
    if (this.transport === t) void this.importServerHistory();
  }

  /** Imports sessions stored by the backend for the connected timer. */
  async importServerHistory(): Promise<number> {
    const timerId = this.prefs.timerId;
    if (!timerId) return 0;
    let sessions: Session[];
    try {
      sessions = await fetchJson<Session[]>(
        `${this.prefs.apiBase.replace(/\/+$/, '')}/timers/${encodeURIComponent(timerId)}/sessions`,
        this.remoteToken || undefined,
        this.fetchImpl,
      );
    } catch (err) {
      this.toast('error', `Could not load server history: ${(err as Error).message}`);
      return 0;
    }
    let changed = 0;
    for (const srv of sessions) {
      const local = this.history.find((h) => h.id === srv.id || (h.source === 'remote' && h.timerId === timerId && h.sid === srv.sid));
      if (!local) {
        this.history.push({ ...srv, source: 'remote', notes: [...(srv.notes ?? [])] });
        changed++;
        continue;
      }
      if (local === this.engine.session && isActive(local)) continue; // live: the stream is authoritative
      // Merge laps the server has that this browser missed (device-measured, deduplicated by lap number).
      let added = false;
      for (const l of srv.laps) {
        if (!local.laps.some((x) => x.lap === l.lap)) {
          local.laps.push(l);
          added = true;
        }
      }
      if (added) local.laps.sort((a, b) => a.lap - b.lap);
      if (srv.finish && !local.finish) local.finish = srv.finish;
      const serverDone = srv.status === 'stopped' || srv.status === 'interrupted';
      if (serverDone && isActive(local)) {
        local.status = srv.status;
        local.endedAt = srv.endedAt;
      }
      if (added) changed++;
    }
    if (changed) this.save();
    return changed;
  }

  /**
   * Spectating: when the network timer is running a session this browser did
   * not start, load it from the server so its laps are shown live.
   */
  private maybeAdoptRemoteSession(): void {
    if (this.transport?.kind !== 'remote') return;
    const link = this.engine.link;
    const sid = link.deviceSid;
    if (!sid || (link.deviceState !== 'armed' && link.deviceState !== 'running')) return;
    const cur = this.engine.session;
    if (cur && cur.sid === sid) return;
    if (isActive(cur) || this.adopting === sid || this.adoptFailed.has(sid)) return;
    this.adopting = sid;
    const timerId = this.prefs.timerId;
    void fetchJson<Session>(
      `${this.prefs.apiBase.replace(/\/+$/, '')}/timers/${encodeURIComponent(timerId)}/sessions/${sid}`,
      this.remoteToken || undefined,
      this.fetchImpl,
    )
      .then((srv) => {
        if (this.engine.link.deviceSid !== sid || isActive(this.engine.session)) return;
        const existing = this.history.find((h) => h.source === 'remote' && h.timerId === timerId && h.sid === sid);
        const s: Session = existing ?? { ...srv, source: 'remote', notes: [...(srv.notes ?? [])] };
        s.notes.push(`${new Date().toLocaleTimeString()} — Watching a session started elsewhere.`);
        if (!existing) this.history.push(s);
        this.engine.setSession(s);
        this.persistSession(s);
        this.toast('info', `Watching "${s.name}" on timer ${timerId}.`);
      })
      .catch(() => this.adoptFailed.add(sid))
      .finally(() => {
        this.adopting = null;
      });
  }

  // ------------------------------------------------------------ simulation controls

  simPass(): void {
    this.sim?.device.vehiclePass();
  }
  simNoise(): void {
    this.sim?.device.noiseBurst();
  }
  simSetObstructed(on: boolean): void {
    this.sim?.device.setObstructed(on);
    this.queueEmit();
  }
  simSetAutoLaps(a: Partial<AutoLapSettings>): void {
    if (!this.sim) return;
    this.sim.device.autoLaps = { ...this.sim.device.autoLaps, ...a };
    this.queueEmit();
  }
  simResetDevice(): void {
    this.sim?.device.resetDevice();
    this.queueEmit();
  }
  simDropLink(): void {
    if (!this.sim || this.sim.linkDropped) return;
    this.sim.linkDropped = true;
    this.sim.transport.drop();
  }
  async simReconnect(): Promise<void> {
    if (!this.sim) return;
    this.sim.linkDropped = false;
    this.sim.transport = new SimTransport(this.sim.device);
    await this.openTransport(this.sim.transport);
  }
}
