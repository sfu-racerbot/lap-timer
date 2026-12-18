// RemoteTransport — connects the dashboard to a network lap timer through the
// backend (docs/NETWORK_API.md). It implements the same Transport interface
// as Web Serial and the simulator: the backend streams device-protocol lines
// (Server-Sent Events over fetch), and commands go out as HTTP POSTs. The
// TimingEngine therefore processes network data with the same parser and
// session logic as USB serial.
//
// The stream reconnects by itself with backoff. Each (re)connection starts
// with a fresh hello (seq 1) from the backend; any laps missed while
// disconnected are recovered by the engine's normal `sync`, which the
// backend answers from its stored results.

import type { Transport, TransportCallbacks } from './types';

export interface RemoteOptions {
  apiBase: string; // e.g. '/api/v1' or 'https://api.example.org/api/v1'
  timerId: string;
  token?: string; // operator/viewer bearer token (local reference backend)
  fetch?: typeof fetch;
  clientId?: string;
  random?: () => number;
  /** Called on stream state changes, for the UI. */
  onLinkChange?: (state: 'connecting' | 'open' | 'retrying', detail?: string) => void;
}

export interface SessionMetaPayload {
  name: string;
  driver: string;
  race?: { name: string; laps: number; timeLimitMs: number };
}

/** Errors that will not fix themselves by retrying. */
class FatalStreamError extends Error {}

/**
 * When the API sits behind single sign-on (Cloudflare Access), an expired
 * sign-in turns every API call into a redirect to the login page. Requests use
 * redirect: 'manual' so this shows up as a clear message, not a CORS error.
 */
export const SIGN_IN_MESSAGE = 'Your sign-in has expired: reload the page to sign in again.';
const isSignInRedirect = (res: Response) => res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400);

export function newClientId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class RemoteTransport implements Transport {
  readonly kind = 'remote' as const;
  readonly label: string;
  /** Network round trips (browser -> backend -> device poll -> back) take longer than USB. */
  readonly ackTimeoutMs = 10_000;
  readonly clientId: string;

  private cb: TransportCallbacks | null = null;
  private abort: AbortController | null = null;
  private closed = false;
  private nextMeta: SessionMetaPayload | null = null;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: RemoteOptions) {
    this.clientId = opts.clientId ?? newClientId();
    this.fetchImpl = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    this.label = `Network timer "${opts.timerId}"`;
  }

  private url(path: string): string {
    return `${this.opts.apiBase.replace(/\/+$/, '')}/timers/${encodeURIComponent(this.opts.timerId)}${path}`;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return this.opts.token ? { authorization: `Bearer ${this.opts.token}`, ...extra } : extra;
  }

  /** Session details sent with the next `start` command (stored by the backend). */
  setSessionMeta(meta: SessionMetaPayload): void {
    this.nextMeta = meta;
  }

  async open(cb: TransportCallbacks): Promise<void> {
    this.cb = cb;
    this.closed = false;
    // The first connection must succeed, so configuration errors surface at once.
    const res = await this.connect();
    void this.run(res);
  }

  private async connect(): Promise<Response> {
    this.abort = new AbortController();
    this.opts.onLinkChange?.('connecting');
    const res = await this.fetchImpl(this.url(`/stream?client=${this.clientId}`), {
      headers: this.headers({ accept: 'text/event-stream' }),
      signal: this.abort.signal,
      cache: 'no-store',
      redirect: 'manual',
    });
    if (isSignInRedirect(res)) throw new FatalStreamError(SIGN_IN_MESSAGE);
    if (res.status === 401 || res.status === 403) throw new FatalStreamError('Not authorised: check the access token.');
    if (res.status === 404) throw new FatalStreamError(`Timer "${this.opts.timerId}" is not registered on the server.`);
    if (!res.ok || !res.body) throw new Error(`Server returned ${res.status}`);
    this.opts.onLinkChange?.('open');
    return res;
  }

  private async run(first: Response): Promise<void> {
    let res: Response | null = first;
    let attempt = 0;
    while (!this.closed) {
      if (res) {
        attempt = 0;
        await this.readStream(res);
        if (this.closed) return;
        this.cb?.onData('\n'); // discard any partial line
      }
      res = null;
      const ceiling = Math.min(30_000, 500 * 2 ** Math.min(attempt, 6));
      const delay = ceiling / 2 + (this.opts.random ?? Math.random)() * (ceiling / 2);
      attempt++;
      this.opts.onLinkChange?.('retrying', `reconnecting in ${(delay / 1000).toFixed(1)} s`);
      await new Promise((r) => setTimeout(r, delay));
      if (this.closed) return;
      try {
        res = await this.connect();
      } catch (err) {
        if (this.closed) return;
        if (err instanceof FatalStreamError) {
          const cb = this.cb;
          this.closed = true;
          cb?.onClose(err.message, true);
          return;
        }
      }
    }
  }

  /** Parses an SSE stream; each `data:` event is one device-protocol line. */
  private async readStream(res: Response): Promise<void> {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let data: string[] = [];
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (line === '') {
            if (data.length) this.cb?.onData(data.join('\n') + '\n');
            data = [];
          } else if (line.startsWith('data:')) {
            data.push(line.slice(5).replace(/^ /, ''));
          } // comments (':') and other fields are ignored
        }
      }
    } catch {
      /* aborted or network error: the caller reconnects */
    } finally {
      reader.releaseLock();
    }
  }

  async write(text: string): Promise<void> {
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line) continue; // the controller writes "\n" to flush serial links
      const cmd = JSON.parse(line) as Record<string, unknown>;
      const meta = cmd.cmd === 'start' ? this.nextMeta : null;
      if (cmd.cmd === 'start') this.nextMeta = null;
      const res = await this.fetchImpl(this.url('/commands'), {
        method: 'POST',
        headers: this.headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({ client: this.clientId, line: cmd, ...(meta ? { meta } : {}) }),
        redirect: 'manual',
      });
      if (isSignInRedirect(res)) throw new Error(SIGN_IN_MESSAGE);
      if (!res.ok) {
        let error = `HTTP ${res.status}`;
        try {
          error = ((await res.json()) as { error?: string }).error ?? error;
        } catch {
          /* not JSON */
        }
        throw new Error(
          error === 'timer_offline'
            ? 'The timer is offline (not reporting to the server).'
            : error === 'unauthorized'
              ? 'Not authorised to control this timer (operator token or operator sign-in required).'
              : `Server rejected the command: ${error}`,
        );
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.abort?.abort();
    this.cb = null;
  }
}

// ------------------------------------------------------------------ REST helpers

export interface TimerSummary {
  id: string;
  name: string;
  online: boolean;
  lastSeenMs: number | null;
  fw: string | null;
  board: string | null;
  state: string | null;
  laps: number;
  rssi: number | null;
  viewers: number;
}

export async function fetchJson<T>(url: string, token?: string, fetchImpl: typeof fetch = fetch): Promise<T> {
  const res = await fetchImpl(url, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    cache: 'no-store',
    redirect: 'manual',
  });
  if (isSignInRedirect(res)) throw new Error(SIGN_IN_MESSAGE);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

export function listTimers(apiBase: string, token?: string, fetchImpl?: typeof fetch): Promise<TimerSummary[]> {
  return fetchJson<TimerSummary[]>(`${apiBase.replace(/\/+$/, '')}/timers`, token, fetchImpl);
}
