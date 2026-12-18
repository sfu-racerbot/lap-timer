// VirtualTimer — a software stand-in for the ESP32's network side.
//
// It drives the dashboard's VirtualDevice (a TypeScript port of the firmware's
// timing core, in ESP32 mode) and reproduces firmware/src/esp32/main_esp32.cpp's
// net task: an outbox with (boot, eid) identities, signed sync requests,
// response-signature checks, acks and command delivery. Used by the
// integration tests and by `npm run sim:timer`. No hardware needed.
//
// Dev-only: imports dashboard sources, so it runs under vitest or tsx.

import { VirtualDevice, type SimClock } from '../../dashboard/src/sim/virtualDevice';
import { safeEqual, signRequest, signResponse, SIGNED_SYNC_PATH } from '../src/auth.ts';

type Fetch = (req: Request) => Promise<Response>;

const RELIABLE = new Set(['first', 'lap', 'reject', 'state', 'finish', 'warn', 'err', 'beam']);

export interface VirtualTimerOptions {
  id: string;
  secret: string;
  baseUrl: string; // e.g. http://127.0.0.1:8787
  fetch: Fetch;
  clock: SimClock; // device clock (ms)
  unixSeconds?: () => number;
  outboxCapacity?: number;
  random?: () => number;
  /** Boot id source (see VirtualDevice); must not repeat for one device id. */
  nextBoot?: () => number;
}

export class VirtualTimer {
  readonly device: VirtualDevice;
  outbox: Record<string, unknown>[] = [];
  dropped = 0;
  syncs = 0;
  failures = 0;
  lastError = '';
  /** Fault injection: server processes the request but the reply is lost. */
  loseNextResponse = false;
  /** Fault injection: network unreachable. */
  offline = false;

  private boot = 0;
  private nextEid = 1;
  private status: Record<string, unknown> = {};
  private cfg: Record<string, unknown> = {};
  private lastCseq = 0;
  private epoch = 0;
  private partial = '';
  pollMs = 1000;

  constructor(private readonly opts: VirtualTimerOptions) {
    this.device = new VirtualDevice(opts.clock, { board: 'esp32', random: opts.random, startNearRollover: true, nextBoot: opts.nextBoot });
    this.device.onOutput = (text) => this.onSerial(text);
  }

  /** Advances the simulated device (call after moving the clock). */
  step(): void {
    this.device.step();
  }

  get bootId(): number {
    return this.boot;
  }

  private onSerial(text: string): void {
    this.partial += text;
    let nl: number;
    while ((nl = this.partial.indexOf('\n')) >= 0) {
      const line = this.partial.slice(0, nl);
      this.partial = this.partial.slice(nl + 1);
      if (line.trim()) this.onMessage(JSON.parse(line) as Record<string, unknown>);
    }
  }

  private onMessage(msg: Record<string, unknown>): void {
    const { type, seq: _seq, ...fields } = msg;
    switch (type) {
      case 'hello':
        if (msg.boot !== this.boot) {
          this.boot = msg.boot as number;
          this.nextEid = 1; // new boot: eids restart (events keep their old boot)
        }
        break;
      case 'cfg':
        this.cfg = fields;
        break;
      case 'hb':
      case 'status':
        this.status = { ...this.status, ...fields };
        break;
      case 'ack':
        // Network commands carry the backend's cseq (> 0) as id.
        if ((msg.id as number) > 0) this.push({ type: 'ack', ...fields });
        break;
      default:
        if (RELIABLE.has(type as string)) this.push({ type, ...fields });
    }
  }

  private push(ev: Record<string, unknown>): void {
    const cap = this.opts.outboxCapacity ?? 64;
    if (this.outbox.length >= cap) {
      // Same policy as the firmware: drop the oldest non-result event first.
      const results = new Set(['first', 'lap', 'finish', 'reject']);
      const i = this.outbox.findIndex((e) => !results.has(e.type as string));
      this.outbox.splice(i >= 0 ? i : 0, 1);
      this.dropped++;
    }
    this.outbox.push({ ...ev, eid: this.nextEid++, boot: this.boot });
  }

  /** One sync round trip, as the firmware's net task does it. */
  async sync(): Promise<boolean> {
    // The firmware's snapshot always holds the full status (with counters);
    // id 0 marks this as a local request, so its ack is not queued.
    // Like the firmware, the net task runs only once setup() has finished.
    if (this.device.booting || !this.boot) return this.fail('booting');
    this.device.receive('{"cmd":"status","id":0}\n');
    const first = this.outbox[0];
    const batch = first ? this.outbox.filter((e) => e.boot === first.boot).slice(0, 16) : [];
    const body = JSON.stringify({
      proto: 1,
      dev: this.opts.id,
      fw: '2.0.0-esp32-sim',
      board: 'esp32-simulated',
      boot: this.boot,
      res_us: 1,
      hist: 16,
      epoch: this.epoch,
      cmd_done: this.lastCseq,
      rssi: -55,
      status: this.status,
      cfg: this.cfg,
      dropped: this.dropped,
      events: batch,
    });
    const ts = this.opts.unixSeconds ? this.opts.unixSeconds() : Math.floor(Date.now() / 1000);
    const sig = await signRequest(this.opts.secret, 'POST', SIGNED_SYNC_PATH, ts, body);
    if (this.offline) return this.fail('offline');
    let res: Response;
    try {
      res = await this.opts.fetch(
        new Request(this.opts.baseUrl + SIGNED_SYNC_PATH, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-rb-device': this.opts.id,
            'x-rb-timestamp': String(ts),
            'x-rb-signature': sig,
          },
          body,
        }),
      );
    } catch (err) {
      return this.fail(`transport: ${(err as Error).message}`);
    }
    const text = await res.text();
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      return this.fail('response lost');
    }
    if (res.status !== 200) return this.fail(`http ${res.status}: ${text.trim()}`);
    const expected = await signResponse(this.opts.secret, sig, text);
    if (!safeEqual(expected, res.headers.get('x-rb-signature') ?? '')) return this.fail('bad response signature');

    const lines = text.split('\n').filter((l) => l.trim());
    const header = JSON.parse(lines[0]) as Record<string, number | boolean | string>;
    if (header.epoch !== this.epoch) {
      this.epoch = header.epoch as number;
      this.lastCseq = 0;
    }
    if (typeof header.poll_ms === 'number') this.pollMs = header.poll_ms;
    if (typeof header.ack_boot === 'number') {
      this.outbox = this.outbox.filter(
        (e) => !(e.boot === header.ack_boot && (e.eid as number) <= (header.ack_eid as number)),
      );
    }
    for (const l of lines.slice(1)) {
      const cmd = JSON.parse(l) as { id: number };
      if (cmd.id <= this.lastCseq) continue;
      this.lastCseq = cmd.id;
      this.device.receive(l + '\n');
    }
    this.syncs++;
    return true;
  }

  private fail(reason: string): false {
    this.failures++;
    this.lastError = reason;
    return false;
  }
}
