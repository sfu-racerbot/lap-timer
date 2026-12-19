// AppController: owns the transport (USB, Bluetooth or simulation), the
// TimingEngine, the simulator and browser-local persistence, and exposes an
// immutable snapshot for React. The dashboard talks only to the timer: it
// makes no HTTP/API requests (tests/noBackend.test.ts checks this).

import { TimingEngine, type LinkInfo, type LogEntry } from '../engine/engine';
import { isActive, newDeviceSid, newSessionId, type Session } from '../engine/session';
import type { RaceInfo } from '../race/race';
import { encodeCommand } from '../protocol/parse';
import type { AckMsg, AuthMsg, Command, DeviceConfig } from '../protocol/types';
import { generateExampleSession } from '../sim/exampleSession';
import { realClock, VirtualDevice, type AutoLapSettings } from '../sim/virtualDevice';
import { authMac, deriveAuthKey, passcodeProblem } from '../transport/bleAuth';
import { SimTransport } from '../transport/simTransport';
import type { Transport } from '../transport/types';
import { BleTransport, webBluetoothSupport, type BleSupport, type BluetoothApi } from '../transport/webBluetooth';
import { WebSerialTransport } from '../transport/webSerial';
import { loadPrefs, loadSessions, savePrefs, saveSessions, type Prefs } from './storage';

/** Delays between automatic Bluetooth reconnect attempts (the last one repeats). */
export const BLE_RECONNECT_DELAYS_MS = [500, 1000, 2000, 4000, 8000, 15000];

const ERROR_TEXT: Record<string, string> = {
  auth_required: 'race control is locked over Bluetooth. Unlock it with the operator passcode (Timing → Unlock race control).',
  auth_unset:
    'no race-control passcode is set on this timer. Connect it over USB and set one in Settings → Bluetooth, then unlock.',
  auth_failed: 'wrong passcode.',
  locked: 'too many wrong passcodes. Wait a few minutes and try again.',
  no_challenge: 'the unlock challenge expired. Try again.',
  forbidden: 'only allowed over USB.',
};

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
  ble: BleState;
}

export interface BleState {
  /** Whether this browser/page can use Web Bluetooth, with the reason if not. */
  support: BleSupport;
  /** Name of the chosen timer (kept while reconnecting). */
  deviceName: string | null;
  /** Automatic reconnect in progress after the link dropped. */
  reconnecting: boolean;
  attempt: number;
  /** This Bluetooth connection may send race-control commands. */
  authed: boolean;
  unlocking: boolean;
  /** A key derived from the passcode is held in memory to re-unlock after a reconnect. */
  rememberedKey: boolean;
  frames: { lostFrames: number; malformed: number; oversize: number; framesRx: number; framesTx: number } | null;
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
  /** Injectable for tests: navigator.bluetooth stand-in. */
  bluetoothApi: BluetoothApi | undefined = undefined;
  private bleTransport: BleTransport | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private bleAuthed = false;
  private bleUnlocking = false;
  private bleReconnectAttempt = 0;
  /** Derived passcode key, memory only, for re-unlocking the same timer after a drop. */
  private bleKey: { deviceId: string; salt: string; iter: number; key: CryptoKey } | null = null;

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
    this.engine.subscribe(() => this.queueEmit());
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
      ble: {
        support: webBluetoothSupport(this.bluetoothApi ? { hasApi: true, secure: true } : {}),
        deviceName: this.bleTransport?.device.name ?? null,
        reconnecting: this.bleTransport !== null && this.transport === null && this.bleReconnectAttempt > 0,
        attempt: this.bleReconnectAttempt,
        authed: this.bleAuthed,
        unlocking: this.bleUnlocking,
        rememberedKey: this.bleKey !== null,
        frames: this.bleTransport ? { ...this.bleTransport.stats } : null,
      },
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
        if (ack.err === 'auth_required' || ack.err === 'auth_unset') this.setBleAuthed(false);
        const why = ack.err && ERROR_TEXT[ack.err] ? ERROR_TEXT[ack.err] : `device replied "${ack.err ?? 'error'}"`;
        this.toast('error', `${failText}: ${why}`);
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

  /** Must be called from a user gesture: opens the browser's Bluetooth chooser. */
  async connectBluetooth(): Promise<void> {
    let t: BleTransport;
    try {
      t = await BleTransport.request(this.bluetoothApi ?? undefined);
    } catch (err) {
      if ((err as DOMException)?.name === 'NotFoundError') return; // chooser cancelled
      this.toast('error', (err as Error).message);
      return;
    }
    await this.disconnect();
    if (this.bleKey && this.bleKey.deviceId !== t.device.id) this.bleKey = null;
    this.bleTransport = t;
    this.bleReconnectAttempt = 0;
    if (!(await this.openTransport(t))) this.bleTransport = null;
    this.queueEmit();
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

  /** Opens a link and starts the hello handshake. Returns false if it could not be opened. */
  private async openTransport(t: Transport): Promise<boolean> {
    this.engine.attach(t.kind, t.label);
    try {
      await t.open({
        onData: (text) => this.engine.receiveChunk(text),
        onLog: (text, isError) => {
          this.engine.addLog('sys', 'link', text, isError);
          this.queueEmit();
        },
        onClose: (reason, isError) => {
          if (this.transport !== t) return;
          this.transport = null;
          this.clearHelloTimers();
          this.failPending(reason);
          this.setBleAuthed(false);
          this.engine.detach(reason, isError);
          if (t === this.bleTransport && isError) {
            this.toast('error', `${reason}. Reconnecting automatically; timing continues on the ESP32.`);
            this.scheduleBleReconnect();
          } else {
            this.toast('error', `Connection lost: ${reason}`);
          }
        },
      });
    } catch (err) {
      const msg = (err as Error).message;
      if (t.kind === 'bluetooth') {
        this.engine.detach(`could not connect over Bluetooth (${msg})`, true);
        if (this.bleReconnectAttempt === 0) {
          this.toast('error', `Could not connect to the timer over Bluetooth: ${msg}. Check it is powered and in range.`);
        }
        return false;
      }
      this.engine.detach(`could not open port (${msg})`, true);
      this.toast('error', 'Could not open the serial port. Close the PlatformIO/Arduino serial monitor and try again.');
      return false;
    }
    this.transport = t;
    const openedAt = performance.now();
    const helloSeen = () => (this.engine.link.helloAt ?? -1) >= openedAt;
    this.clearHelloTimers();
    if (t.kind === 'bluetooth') {
      // Connecting over Bluetooth never resets the ESP32: ask at once, then
      // unlock again with the remembered key and resynchronise (the engine
      // requests any laps completed while the link was down).
      if (this.bleReconnectAttempt > 0) this.toast('success', 'Bluetooth reconnected.');
      this.bleReconnectAttempt = 0;
      void this.send({ cmd: 'hello' }).catch(() => undefined);
      void this.autoUnlock();
      void this.requestBleStatus();
    } else {
      await t.write('\n').catch(() => undefined); // flush any partial line on the device
    }
    // Opening the port resets an UNO; its bootloader runs ~1–2 s before the
    // firmware sends hello. Ask explicitly in case it did not reset.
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
            t.kind === 'bluetooth'
              ? 'The timer accepted the Bluetooth connection but is not answering. Check it runs the Bluetooth firmware (v3 or later).'
              : 'No response from the device. Check the firmware is uploaded and the correct port was chosen.',
          );
        }
      }, 7000),
    );
    this.queueEmit();
    return true;
  }

  private clearHelloTimers(): void {
    this.helloTimers.forEach(clearTimeout);
    this.helloTimers = [];
  }

  private scheduleBleReconnect(): void {
    const t = this.bleTransport;
    if (!t || this.reconnectTimer) return;
    const delay = BLE_RECONNECT_DELAYS_MS[Math.min(this.bleReconnectAttempt, BLE_RECONNECT_DELAYS_MS.length - 1)];
    this.bleReconnectAttempt++;
    this.engine.addLog('sys', 'link', `Bluetooth reconnect attempt ${this.bleReconnectAttempt} in ${delay} ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.bleTransport !== t || this.transport) return;
      void this.openTransport(t).then((ok) => {
        if (!ok && this.bleTransport === t) this.scheduleBleReconnect();
      });
    }, delay);
    this.queueEmit();
  }

  private cancelBleReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.bleReconnectAttempt = 0;
  }

  async disconnect(): Promise<void> {
    this.clearHelloTimers();
    this.cancelBleReconnect();
    const t = this.transport;
    this.transport = null;
    this.bleTransport = null;
    this.setBleAuthed(false);
    this.failPending('Disconnected');
    if (t) await t.close();
    if (this.sim) {
      clearInterval(this.sim.timer);
      this.sim = null;
    }
    this.engine.detach('closed by user');
    this.queueEmit();
  }

  // ------------------------------------------------------------ Bluetooth race control

  private setBleAuthed(on: boolean): void {
    if (this.bleAuthed === on) return;
    this.bleAuthed = on;
    this.queueEmit();
  }

  get isBluetooth(): boolean {
    return this.transport?.kind === 'bluetooth';
  }

  /** Bluetooth only: proves the operator passcode to the timer. Returns true when unlocked. */
  async unlock(passcode: string): Promise<boolean> {
    if (!this.connected || !(this.transport instanceof BleTransport)) {
      this.toast('error', 'Connect the timer over Bluetooth first.');
      return false;
    }
    const problem = passcodeProblem(passcode);
    if (problem) {
      this.toast('error', `Unlock: ${problem}`);
      return false;
    }
    const device = this.transport.device;
    this.bleUnlocking = true;
    this.queueEmit();
    try {
      const ch = await this.challenge();
      if (!ch) return false;
      const key = await deriveAuthKey(passcode, ch.salt, ch.iter);
      const ok = await this.answer(key, ch.nonce);
      if (ok) {
        this.bleKey = { deviceId: device.id, salt: ch.salt, iter: ch.iter, key };
        this.toast('success', 'Race control unlocked for this Bluetooth connection.');
      }
      return ok;
    } catch (err) {
      this.toast('error', `Unlock: ${(err as Error).message}`);
      return false;
    } finally {
      this.bleUnlocking = false;
      this.queueEmit();
    }
  }

  /** Forgets the remembered key; the next reconnect stays read-only until unlocked again. */
  forgetBleKey(): void {
    this.bleKey = null;
    this.queueEmit();
  }

  /** The challenge received since auth_begin was sent (read via a call so TS does not narrow it). */
  private latestChallenge(): AuthMsg | null {
    return this.engine.link.authChallenge;
  }

  private async challenge(): Promise<{ salt: string; iter: number; nonce: string } | null> {
    this.engine.link.authChallenge = null;
    const ack = await this.command({ cmd: 'auth_begin' }, 'Unlock');
    const ch = this.latestChallenge();
    if (!ack || !ch) return null;
    return ch;
  }

  private async answer(key: CryptoKey, nonce: string): Promise<boolean> {
    const mac = await authMac(key, nonce);
    const ack = await this.command({ cmd: 'auth', mac }, 'Unlock');
    this.setBleAuthed(!!ack);
    return !!ack;
  }

  /** After a (re)connect: unlock silently with the key derived earlier in this tab. */
  private async autoUnlock(): Promise<void> {
    const t = this.transport;
    const k = this.bleKey;
    if (!(t instanceof BleTransport) || !k || k.deviceId !== t.device.id) return;
    try {
      this.engine.link.authChallenge = null;
      const ack = await this.send({ cmd: 'auth_begin' });
      const ch = this.latestChallenge();
      if (!ack.ok || !ch || this.transport !== t) return;
      if (ch.salt !== k.salt || ch.iter !== k.iter) {
        this.bleKey = null; // passcode changed on the timer
        this.toast('info', 'The race-control passcode changed on the timer. Unlock again.');
        return;
      }
      const reply = await this.send({ cmd: 'auth', mac: await authMac(k.key, ch.nonce) });
      if (reply.ok) this.setBleAuthed(true);
      else if (reply.err === 'auth_failed') this.bleKey = null;
    } catch {
      /* link dropped again; the next reconnect retries */
    }
    this.queueEmit();
  }

  /** ESP32 over USB: sets the race-control passcode required over Bluetooth. */
  async setBlePasscode(passcode: string): Promise<boolean> {
    if (!this.connected || this.transport?.kind !== 'serial') {
      this.toast('error', 'Connect the ESP32 over USB to set the passcode.');
      return false;
    }
    const problem = passcodeProblem(passcode);
    if (problem) {
      this.toast('error', `Passcode not set: ${problem}`);
      return false;
    }
    const ack = await this.command({ cmd: 'ble_pass', pass: passcode }, 'Passcode not set');
    if (ack) this.toast('success', 'Race-control passcode saved on the ESP32. Bluetooth clients must unlock again.');
    return !!ack;
  }

  async clearBlePasscode(): Promise<boolean> {
    if (!this.connected || this.transport?.kind !== 'serial') return false;
    const ack = await this.command({ cmd: 'ble_clear' }, 'Passcode not cleared');
    if (ack) this.toast('success', 'Passcode removed. Race control over Bluetooth is disabled until a new one is set.');
    return !!ack;
  }

  /** ESP32: Bluetooth link status (no secrets). */
  async requestBleStatus(): Promise<void> {
    if (this.connected && this.engine.link.device?.ble === 1) await this.send({ cmd: 'ble_status' }).catch(() => undefined);
  }

  // ------------------------------------------------------------ session control

  async startSession(): Promise<void> {
    const link = this.engine.link;
    if (!this.connected || !link.device) {
      this.toast('error', 'Connect the timer over USB or Bluetooth (or start simulation) first.');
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
      board: link.device.board,
    };
    this.engine.setSession(session);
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
    if (ack) this.toast('success', `Sensor configuration saved on the ${this.engine.link.device?.board?.startsWith('esp32') ? 'ESP32 (flash)' : 'Arduino (EEPROM)'}.`);
    return !!ack;
  }

  async setDiagnostics(on: boolean): Promise<void> {
    if (this.connected) await this.command({ cmd: 'diag', on }, 'Diagnostics mode');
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
