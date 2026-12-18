// TimerHub — the backend's state machine, independent of HTTP and storage.
//
// Device side:   sync(body) applies a batch of timing events exactly once
//                (dedup by boot + eid), returns the ack watermark and any
//                queued commands.
// Browser side:  subscribe() streams device-protocol messages; command()
//                queues a command for the device or answers it locally.
//
// Lap times are never computed here: every time comes from the device's own
// crossing timestamps. Contract: docs/NETWORK_API.md.

import { groupRaces, rankHeats, type Finish, type RaceInfo, type RaceResult } from '../../dashboard/src/race/race.ts';
import type { Store } from './types.ts';
import type {
  BrowserMessage,
  DeviceConfig,
  DeviceCredential,
  DeviceEvent,
  PersistedState,
  PersistedTimer,
  ServerSession,
  SyncBody,
} from './types.ts';

export interface HubOptions {
  devices: DeviceCredential[];
  store: Store;
  now?: () => number; // wall clock ms
  epoch?: number;
  commandTtlMs?: number;
  pollMs?: { active: number; idle: number; diag: number };
  maxSessionsPerTimer?: number;
}

export interface Subscriber {
  readonly client: string;
  send(msg: BrowserMessage): void;
}

export interface SyncReply {
  header: Record<string, unknown>;
  commands: Record<string, unknown>[];
}

export type CommandResult =
  | { ok: true; queued: boolean; cseq?: number }
  | { ok: false; status: number; error: string };

export interface SessionMeta {
  name: string;
  driver: string;
  race?: RaceInfo;
}

export interface TimerSummary {
  id: string;
  name: string;
  online: boolean;
  lastSeenMs: number | null;
  fw: string | null;
  board: string | null;
  boot: number | null;
  state: string | null;
  sid: number;
  laps: number;
  rssi: number | null;
  viewers: number;
}

interface PendingCommand {
  cseq: number;
  line: Record<string, unknown>;
  client: string;
  clientId: number;
  cmd: string;
  at: number;
}

interface DeviceInfo {
  fw: string;
  board: string;
  boot: number;
  res_us: number;
  hist: number;
  proto: number;
}

interface Timer {
  id: string;
  name: string;
  secret: string;
  persisted: PersistedTimer;
  info: DeviceInfo | null;
  cfg: DeviceConfig | null;
  status: Record<string, unknown> | null;
  rssi: number | null;
  lastSeen: number | null;
  lastPollMs: number;
  commands: Map<number, PendingCommand>;
  pendingMeta: Map<number, SessionMeta>;
  subs: Set<Subscriber>;
}

const ALLOWED_COMMANDS = new Set([
  'hello', 'ping', 'status', 'start', 'stop', 'reset', 'get_config', 'set_config', 'diag', 'clear_counters', 'sync',
]);
const UINT_FIELDS = ['sid', 'from', 'race_laps', 'race_ms', 'blocked_level', 'debounce_us', 'min_lap_ms', 'block_warn_ms'];
const BOOL_FIELDS = ['on', 'pullup'];
const ACTIVE = new Set(['armed', 'running']);
const STATE_NAMES = new Set(['idle', 'armed', 'running', 'stopped']);

const isUint = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isU32 = (v: unknown): v is number => isUint(v) && v <= 0xffffffff;

export class TimerHub {
  readonly epoch: number;
  private readonly timers = new Map<string, Timer>();
  private readonly store: Store;
  private readonly now: () => number;
  private readonly ttl: number;
  private readonly poll: { active: number; idle: number; diag: number };
  private readonly maxSessions: number;

  private constructor(opts: HubOptions, state: PersistedState | null) {
    this.store = opts.store;
    this.now = opts.now ?? Date.now;
    this.ttl = opts.commandTtlMs ?? 8000;
    this.poll = opts.pollMs ?? { active: 1000, idle: 5000, diag: 250 };
    this.maxSessions = opts.maxSessionsPerTimer ?? 500;
    this.epoch = opts.epoch ?? (1 + Math.floor(Math.random() * 0xfffffffe));
    for (const d of opts.devices) {
      const saved = state?.timers[d.id];
      this.timers.set(d.id, {
        id: d.id,
        name: d.name ?? d.id,
        secret: d.secret,
        persisted: saved ? { acked: { ...saved.acked }, nextCseq: saved.nextCseq, sessions: saved.sessions } : {
          acked: {},
          nextCseq: 1,
          sessions: [],
        },
        info: null,
        cfg: null,
        status: null,
        rssi: null,
        lastSeen: null,
        lastPollMs: this.poll.idle,
        commands: new Map(),
        pendingMeta: new Map(),
        subs: new Set(),
      });
    }
  }

  static async create(opts: HubOptions): Promise<TimerHub> {
    return new TimerHub(opts, await opts.store.load());
  }

  secretFor(id: string): string | undefined {
    return this.timers.get(id)?.secret;
  }

  hasTimer(id: string): boolean {
    return this.timers.has(id);
  }

  private snapshot(): PersistedState {
    const timers: Record<string, PersistedTimer> = {};
    for (const t of this.timers.values()) timers[t.id] = t.persisted;
    return { version: 1, timers };
  }

  private persist(): Promise<void> {
    return this.store.save(this.snapshot());
  }

  // ======================================================================
  // Device side

  /** Validates the shape of a sync body. Returns an error code or null. */
  static validateSyncBody(b: unknown): string | null {
    if (typeof b !== 'object' || b === null) return 'bad_body';
    const o = b as Record<string, unknown>;
    if (typeof o.dev !== 'string' || !isU32(o.boot) || !isU32(o.epoch) || !isU32(o.cmd_done)) return 'bad_body';
    if (typeof o.fw !== 'string' || typeof o.board !== 'string') return 'bad_body';
    if (typeof o.status !== 'object' || o.status === null || !Array.isArray(o.events)) return 'bad_body';
    if (o.events.length > 64) return 'too_many_events';
    for (const e of o.events as unknown[]) {
      if (typeof e !== 'object' || e === null) return 'bad_event';
      const ev = e as Record<string, unknown>;
      if (typeof ev.type !== 'string' || !isU32(ev.eid) || ev.eid === 0 || !isU32(ev.boot)) return 'bad_event';
    }
    return null;
  }

  async sync(timerId: string, body: SyncBody): Promise<SyncReply> {
    const timer = this.timers.get(timerId);
    if (!timer) throw new Error(`unknown timer ${timerId}`);
    const now = this.now();
    let dirty = false;

    // ---- identity / reboot detection
    const prevBoot = timer.info?.boot ?? null;
    const info: DeviceInfo = {
      fw: body.fw,
      board: body.board,
      boot: body.boot,
      res_us: isUint(body.res_us) ? body.res_us : 1,
      hist: isUint(body.hist) ? body.hist : 16,
      proto: isUint(body.proto) ? body.proto : 1,
    };
    const rebooted = prevBoot !== null && prevBoot !== body.boot;
    const firstContact = timer.info === null;
    timer.info = info;
    timer.lastSeen = now;
    timer.rssi = typeof body.rssi === 'number' ? body.rssi : null;
    if (rebooted) {
      for (const c of timer.commands.values()) this.replyAck(timer, c, false, 'device_restarted');
      timer.commands.clear();
      for (const s of timer.persisted.sessions) {
        if ((s.status === 'armed' || s.status === 'running') && s.boot !== body.boot) {
          s.status = 'interrupted';
          s.endedAt = now;
          s.notes.push(`${new Date(now).toISOString()} — Timer restarted (boot #${body.boot}); completed laps kept.`);
          dirty = true;
        }
      }
    }
    if (rebooted || firstContact) this.broadcast(timer, this.helloMessage(timer));

    const cfgChanged = JSON.stringify(timer.cfg) !== JSON.stringify(body.cfg);
    if (body.cfg && typeof body.cfg === 'object') timer.cfg = body.cfg;
    if (cfgChanged || rebooted || firstContact) {
      if (timer.cfg) this.broadcast(timer, { type: 'cfg', ...timer.cfg });
    }

    // ---- commands the device has received: no longer resent
    // (kept until their ack arrives or they expire)

    // ---- events, exactly once
    let ackBoot: number | null = null;
    let ackEid = 0;
    for (const ev of body.events) {
      const key = String(ev.boot);
      const mark = timer.persisted.acked[key] ?? 0;
      if (ev.eid > mark) {
        if (ev.eid > mark + 1 && mark > 0) {
          this.noteActive(timer, `Timer dropped ${ev.eid - mark - 1} buffered event(s) (outbox overflow).`);
        }
        this.applyEvent(timer, ev, now);
        timer.persisted.acked[key] = ev.eid;
        dirty = true;
      }
      ackBoot = ev.boot;
      ackEid = Math.max(ackEid, timer.persisted.acked[key]);
    }
    this.pruneAcked(timer, body.boot);

    // ---- status (after events, so lap counts never run ahead of laps)
    timer.status = body.status;
    const statusMsg = this.statusMessage(timer);
    if (statusMsg) this.broadcast(timer, statusMsg);

    this.expireCommands(timer, now);
    if (dirty) await this.persist();

    // ---- reply
    const diag = body.status.diag === true;
    const active = typeof body.status.st === 'string' && ACTIVE.has(body.status.st);
    const pollMs =
      timer.subs.size > 0 && diag
        ? this.poll.diag
        : timer.subs.size > 0 || active || timer.commands.size > 0
          ? this.poll.active
          : this.poll.idle;
    timer.lastPollMs = pollMs;
    const header: Record<string, unknown> = {
      type: 'sync',
      ok: true,
      epoch: this.epoch,
      time: Math.floor(now / 1000),
      poll_ms: pollMs,
    };
    if (ackBoot !== null) {
      header.ack_boot = ackBoot;
      header.ack_eid = ackEid;
    }
    // A device on a different epoch has numbered nothing from us yet.
    const done = body.epoch === this.epoch ? body.cmd_done : 0;
    const commands = [...timer.commands.values()].filter((c) => c.cseq > done).map((c) => c.line);
    return { header, commands };
  }

  /** Keeps watermarks for the current and the previous few boots only. */
  private pruneAcked(timer: Timer, boot: number): void {
    const keys = Object.keys(timer.persisted.acked).map(Number).sort((a, b) => b - a);
    for (const k of keys.slice(8)) if (k !== boot) delete timer.persisted.acked[String(k)];
  }

  private session(timer: Timer, sid: number, now: number): ServerSession {
    let s = timer.persisted.sessions.find((x) => x.sid === sid && x.boot === timer.info?.boot);
    s ??= timer.persisted.sessions.find((x) => x.sid === sid);
    if (s) return s;
    const meta = timer.pendingMeta.get(sid);
    timer.pendingMeta.delete(sid);
    s = {
      id: `${timer.id}-${sid}`,
      sid,
      timerId: timer.id,
      name: meta?.name || `Session ${timer.persisted.sessions.length + 1}`,
      driver: meta?.driver ?? '',
      source: 'remote',
      createdAt: now,
      fw: timer.info?.fw,
      boot: timer.info?.boot,
      board: timer.info?.board,
      config: timer.cfg ?? undefined,
      status: 'armed',
      startT: null,
      laps: [],
      rejected: 0,
      notes: meta ? [] : [`${new Date(now).toISOString()} — Started outside the website (e.g. over USB).`],
      ...(meta?.race ? { race: meta.race } : {}),
    };
    timer.persisted.sessions.push(s);
    if (timer.persisted.sessions.length > this.maxSessions) timer.persisted.sessions.shift();
    return s;
  }

  private noteActive(timer: Timer, text: string): void {
    const s = timer.persisted.sessions.findLast((x) => x.status === 'armed' || x.status === 'running');
    if (s) s.notes.push(`${new Date(this.now()).toISOString()} — ${text}`);
  }

  private applyEvent(timer: Timer, ev: DeviceEvent, now: number): void {
    const { eid: _eid, boot: _boot, ...fields } = ev;
    const sid = isU32(ev.sid) ? ev.sid : 0;
    switch (ev.type) {
      case 'state': {
        const st = String(ev.st);
        if (!STATE_NAMES.has(st)) return;
        if (st === 'idle') {
          for (const s of timer.persisted.sessions) {
            if ((s.status === 'armed' || s.status === 'running') && s.boot === timer.info?.boot) {
              s.status = 'stopped';
              s.endedAt = now;
              s.notes.push(`${new Date(now).toISOString()} — Reset on the timer; results kept.`);
            }
          }
        } else if (sid) {
          const s = this.session(timer, sid, now);
          if (s.status !== 'interrupted') {
            if (st === 'stopped' && s.status !== 'stopped') s.endedAt = now;
            s.status = st as ServerSession['status'];
          }
        }
        break;
      }
      case 'first':
        if (sid && isUint(ev.t)) {
          const s = this.session(timer, sid, now);
          s.startT = ev.t;
          if (s.status === 'armed') s.status = 'running';
        }
        break;
      case 'lap':
        if (sid && isUint(ev.lap) && isUint(ev.t) && isUint(ev.us)) {
          const s = this.session(timer, sid, now);
          if (!s.laps.some((l) => l.lap === ev.lap)) {
            s.laps.push({ lap: ev.lap, t: ev.t, us: ev.us });
            s.laps.sort((a, b) => a.lap - b.lap);
          }
          if (s.status === 'armed') s.status = 'running';
        }
        break;
      case 'reject':
        if (sid) this.session(timer, sid, now).rejected++;
        break;
      case 'finish':
        if (sid && isUint(ev.laps) && isUint(ev.us) && isUint(ev.t)) {
          const f: Finish = { laps: ev.laps, us: ev.us, t: ev.t, why: ev.why === 'time' ? 'time' : 'laps' };
          this.session(timer, sid, now).finish = f;
        }
        break;
      case 'ack': {
        const cmd = isU32(ev.id) ? timer.commands.get(ev.id) : undefined;
        if (cmd) {
          timer.commands.delete(cmd.cseq);
          this.replyAck(timer, cmd, ev.ok === true, typeof ev.err === 'string' ? ev.err : undefined);
        }
        return; // acks go only to the browser that sent the command
      }
      default:
        break; // warn, err, beam: forwarded only
    }
    this.broadcast(timer, fields as BrowserMessage);
  }

  // ======================================================================
  // Browser side

  private helloMessage(timer: Timer): BrowserMessage {
    const i = timer.info!;
    return {
      type: 'hello',
      dev: timer.id,
      fw: i.fw,
      proto: i.proto,
      boot: i.boot,
      board: i.board,
      res_us: i.res_us,
      hist: i.hist,
      ...(i.board.startsWith('esp32') ? { race: 1 } : {}),
    };
  }

  /** Full status if the device sent counters, otherwise a heartbeat. */
  private statusMessage(timer: Timer): BrowserMessage | null {
    const s = timer.status;
    if (!s || typeof s.st !== 'string') return null;
    if (typeof s.edges === 'number') return { type: 'status', ...s };
    const { up, st, sid, laps, beam, raw, warn, diag } = s;
    return { type: 'hb', up, st, sid, laps, beam, raw, warn, diag };
  }

  private broadcast(timer: Timer, msg: BrowserMessage): void {
    for (const s of timer.subs) s.send(msg);
  }

  private sendTo(timer: Timer, client: string, msg: BrowserMessage): void {
    for (const s of timer.subs) if (s.client === client) s.send(msg);
  }

  private replyAck(timer: Timer, c: PendingCommand, ok: boolean, err?: string): void {
    this.sendTo(timer, c.client, { type: 'ack', id: c.clientId, cmd: c.cmd, ok, ...(err ? { err } : {}) });
  }

  /** Adds a browser stream. It immediately receives the cached device state. */
  subscribe(timerId: string, sub: Subscriber): () => void {
    const timer = this.timers.get(timerId);
    if (!timer) throw new Error(`unknown timer ${timerId}`);
    timer.subs.add(sub);
    if (timer.info && this.isOnline(timer)) this.sendCached(timer, sub);
    return () => timer.subs.delete(sub);
  }

  private sendCached(timer: Timer, sub: Subscriber): void {
    sub.send(this.helloMessage(timer));
    if (timer.cfg) sub.send({ type: 'cfg', ...timer.cfg });
    const statusMsg = this.statusMessage(timer);
    if (statusMsg) sub.send(statusMsg);
  }

  isOnline(timer: Timer): boolean {
    if (timer.lastSeen === null) return false;
    return this.now() - timer.lastSeen <= Math.max(5000, timer.lastPollMs * 2 + 3000);
  }

  /**
   * A command from a browser. Read-only commands and `sync` are answered from
   * the backend's state; the rest are queued for the device.
   */
  command(timerId: string, client: string, line: unknown, meta?: unknown): CommandResult {
    const timer = this.timers.get(timerId);
    if (!timer) return { ok: false, status: 404, error: 'unknown_timer' };
    if (typeof line !== 'object' || line === null) return { ok: false, status: 400, error: 'bad_command' };
    const l = line as Record<string, unknown>;
    const cmd = l.cmd;
    if (typeof cmd !== 'string' || !ALLOWED_COMMANDS.has(cmd)) return { ok: false, status: 400, error: 'bad_command' };
    if (!isU32(l.id)) return { ok: false, status: 400, error: 'bad_command' };
    const clientId = l.id;
    const online = this.isOnline(timer);

    const reply = (ok: boolean, err?: string) =>
      this.sendTo(timer, client, { type: 'ack', id: clientId, cmd, ok, ...(err ? { err } : {}) });

    switch (cmd) {
      case 'hello':
      case 'status':
      case 'get_config':
        if (!timer.info || !online) {
          reply(false, 'timer_offline');
          return { ok: true, queued: false };
        }
        if (cmd === 'hello') {
          for (const s of timer.subs) if (s.client === client) this.sendCached(timer, s);
        } else if (cmd === 'status') {
          const statusMsg = this.statusMessage(timer);
          if (statusMsg) this.sendTo(timer, client, statusMsg);
        } else if (timer.cfg) {
          this.sendTo(timer, client, { type: 'cfg', ...timer.cfg });
        }
        reply(true);
        return { ok: true, queued: false };
      case 'sync': {
        const sid = isU32(l.sid) ? l.sid : 0;
        const from = isU32(l.from) ? Math.max(1, l.from) : 1;
        const s = timer.persisted.sessions.findLast((x) => x.sid === sid);
        if (!s) {
          reply(false, 'sid_mismatch');
          return { ok: true, queued: false };
        }
        for (const lap of s.laps) {
          if (lap.lap >= from) this.sendTo(timer, client, { type: 'lap', sid, lap: lap.lap, t: lap.t, us: lap.us, replay: true });
        }
        reply(true);
        return { ok: true, queued: false };
      }
    }

    if (!online) return { ok: false, status: 409, error: 'timer_offline' };

    // Rebuild the device line from known numeric/boolean fields only, so the
    // device always receives a flat object without strings or escapes.
    const cseq = timer.persisted.nextCseq++;
    const deviceLine: Record<string, unknown> = { cmd };
    for (const k of UINT_FIELDS) {
      if (k in l) {
        if (!isU32(l[k])) return { ok: false, status: 400, error: `bad_field_${k}` };
        deviceLine[k] = l[k];
      }
    }
    for (const k of BOOL_FIELDS) {
      if (k in l) {
        if (typeof l[k] !== 'boolean') return { ok: false, status: 400, error: `bad_field_${k}` };
        deviceLine[k] = l[k];
      }
    }
    deviceLine.id = cseq;

    if (cmd === 'start') {
      const sid = deviceLine.sid;
      if (!isU32(sid) || sid === 0) return { ok: false, status: 400, error: 'bad_field_sid' };
      const m = parseMeta(meta);
      if (m === 'invalid') return { ok: false, status: 400, error: 'bad_meta' };
      if (m) timer.pendingMeta.set(sid, m);
    }

    timer.commands.set(cseq, { cseq, line: deviceLine, client, clientId, cmd, at: this.now() });
    return { ok: true, queued: true, cseq };
  }

  private expireCommands(timer: Timer, now: number): void {
    for (const c of [...timer.commands.values()]) {
      if (now - c.at > this.ttl) {
        timer.commands.delete(c.cseq);
        this.replyAck(timer, c, false, 'timeout');
      }
    }
  }

  /** Periodic housekeeping (call about once a second). */
  tick(): void {
    const now = this.now();
    for (const t of this.timers.values()) this.expireCommands(t, now);
  }

  // ======================================================================
  // Queries

  timerList(): TimerSummary[] {
    return [...this.timers.values()].map((t) => ({
      id: t.id,
      name: t.name,
      online: this.isOnline(t),
      lastSeenMs: t.lastSeen,
      fw: t.info?.fw ?? null,
      board: t.info?.board ?? null,
      boot: t.info?.boot ?? null,
      state: typeof t.status?.st === 'string' ? t.status.st : null,
      sid: isU32(t.status?.sid) ? (t.status!.sid as number) : 0,
      laps: isU32(t.status?.laps) ? (t.status!.laps as number) : 0,
      rssi: t.rssi,
      viewers: t.subs.size,
    }));
  }

  sessions(timerId: string): ServerSession[] | null {
    const t = this.timers.get(timerId);
    return t ? t.persisted.sessions : null;
  }

  sessionBySid(timerId: string, sid: number): ServerSession | null {
    return this.timers.get(timerId)?.persisted.sessions.findLast((s) => s.sid === sid) ?? null;
  }

  races(timerId: string): (RaceResult & { name: string; heats: number })[] | null {
    const sessions = this.sessions(timerId);
    if (!sessions) return null;
    return groupRaces(sessions).map((g) => ({
      name: g.race.name,
      heats: g.heats.length,
      ...rankHeats(
        g.race,
        g.heats.map((s) => ({ id: s.id, driver: s.driver, name: s.name, laps: s.laps, finish: s.finish ?? null })),
      ),
    }));
  }
}

function cleanText(v: unknown, max: number): string | null {
  if (v === undefined) return '';
  if (typeof v !== 'string' || v.length > max) return null;
  return v.replace(/[\u0000-\u001f]/g, ' ').trim();
}

function parseMeta(meta: unknown): SessionMeta | null | 'invalid' {
  if (meta === undefined || meta === null) return null;
  if (typeof meta !== 'object') return 'invalid';
  const m = meta as Record<string, unknown>;
  const name = cleanText(m.name, 120);
  const driver = cleanText(m.driver, 120);
  if (name === null || driver === null) return 'invalid';
  let race: RaceInfo | undefined;
  if (m.race !== undefined && m.race !== null) {
    const r = m.race as Record<string, unknown>;
    const rn = cleanText(r.name, 120);
    if (rn === null || !isU32(r.laps) || !isU32(r.timeLimitMs) || r.laps > 10000 || r.timeLimitMs > 86_400_000) {
      return 'invalid';
    }
    race = { name: rn, laps: r.laps, timeLimitMs: r.timeLimitMs };
  }
  return { name, driver, ...(race ? { race } : {}) };
}
