// HTTP API of the reference backend as a Web-standard fetch handler
// (Request -> Response). The same handler can run under Node (server.ts) or,
// after replacing the store, in a Cloudflare Worker. API: docs/NETWORK_API.md.

import type { AccessIdentity } from './access.ts';
import { safeEqual, signResponse, verifyDeviceRequest } from './auth.ts';
import { TimerHub, type Subscriber } from './hub.ts';
import type { BrowserMessage, SyncBody } from './types.ts';

export interface AppOptions {
  hub: TimerHub;
  /** If set, POST /timers/:id/commands requires "Authorization: Bearer <token>". */
  operatorToken?: string;
  /** If set, every /api/v1/timers route requires a viewer or operator token. */
  viewerToken?: string;
  /**
   * Anyone may view timers, sessions and races, without a token or sign-in.
   * Control (start/stop/reset/set_config/diag/...) still needs the operator
   * token or an operator's Access identity; with neither configured, nobody
   * can control timers (fail closed). Cannot be combined with viewerToken.
   */
  publicView?: boolean;
  /** Origins allowed for cross-origin browser requests (exact match). */
  corsOrigins?: string[];
  now?: () => number;
  keepAliveMs?: number;
  /**
   * Path prefix the API is mounted under, e.g. "/lap-timer" when a Worker
   * route serves https://sfuracerbot.ca/lap-timer/api/v1/... The device still
   * signs the path "/api/v1/device/sync" (docs/NETWORK_API.md §1.1).
   */
  basePath?: string;
  /**
   * Optional single sign-on (Cloudflare Access, see access.ts). When set, a
   * browser request needs a valid identity (or a configured bearer token).
   */
  access?: { identify(req: Request): Promise<AccessIdentity | null> };
  /** With access: emails allowed to control timers. Empty = every signed-in user. */
  operatorEmails?: string[];
}

const MAX_DEVICE_BODY = 64 * 1024;
const MAX_BROWSER_BODY = 8 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const CLIENT_RE = /^[A-Za-z0-9_-]{8,64}$/;
/**
 * Commands the backend answers from its own state, only to the asking client
 * (hub.command). They change nothing, so viewing rights are enough. Every
 * other command reaches the timer and needs operating rights.
 */
export const READ_ONLY_COMMANDS: ReadonlySet<string> = new Set(['hello', 'status', 'get_config', 'sync']);

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

async function readLimited(req: Request, limit: number): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > limit) return null;
  const buf = new Uint8Array(await req.arrayBuffer());
  return buf.byteLength > limit ? null : buf;
}

export function createApp(opts: AppOptions) {
  const { hub } = opts;
  if (opts.publicView && opts.viewerToken) throw new Error('createApp: publicView and viewerToken cannot both be set');
  const openStreams = new Set<() => void>();
  const now = opts.now ?? Date.now;
  const keepAliveMs = opts.keepAliveMs ?? 15000;
  const enc = new TextEncoder();

  function bearer(req: Request): string | null {
    const h = req.headers.get('authorization');
    return h && h.startsWith('Bearer ') ? h.slice(7).trim() : null;
  }

  const basePath = (opts.basePath ?? '').replace(/\/+$/, '');
  const operatorEmails = (opts.operatorEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean);

  function tokenIs(req: Request, token: string | undefined): boolean {
    const t = bearer(req);
    return !!t && !!token && safeEqual(t, token);
  }

  async function canView(req: Request): Promise<boolean> {
    if (tokenIs(req, opts.viewerToken) || tokenIs(req, opts.operatorToken)) return true;
    if (opts.publicView) return true;
    if (opts.access) return (await opts.access.identify(req)) !== null;
    return !opts.viewerToken;
  }

  async function canOperate(req: Request): Promise<boolean> {
    if (tokenIs(req, opts.operatorToken)) return true;
    if (opts.access) {
      const who = await opts.access.identify(req);
      return !!who && (operatorEmails.length === 0 || operatorEmails.includes(who.email));
    }
    if (opts.publicView) return false; // public read never implies control
    return opts.operatorToken ? false : canView(req);
  }

  function cors(req: Request): Record<string, string> {
    const origin = req.headers.get('origin');
    if (!origin || !opts.corsOrigins?.includes(origin)) return {};
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-max-age': '600',
      vary: 'Origin',
    };
  }

  // ------------------------------------------------------------ device

  async function deviceSync(req: Request): Promise<Response> {
    const deviceId = req.headers.get('x-rb-device') ?? '';
    const nowS = Math.floor(now() / 1000);
    const deny = (error: string, status = 401) =>
      new Response(JSON.stringify({ type: 'error', error, time: nowS }) + '\n', {
        status,
        headers: { 'content-type': 'application/x-ndjson' },
      });
    const body = await readLimited(req, MAX_DEVICE_BODY);
    if (!body) return deny('body_too_large', 413);
    const signature = req.headers.get('x-rb-signature');
    const result = await verifyDeviceRequest({
      secret: ID_RE.test(deviceId) ? hub.secretFor(deviceId) : undefined,
      timestamp: req.headers.get('x-rb-timestamp'),
      signature,
      body,
      nowSeconds: nowS,
    });
    if (!result.ok) return deny(result.error);

    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return deny('bad_json', 400);
    }
    const invalid = TimerHub.validateSyncBody(parsed);
    if (invalid) return deny(invalid, 400);
    const sync = parsed as SyncBody;
    if (sync.dev !== deviceId) return deny('device_mismatch', 400);

    const reply = await hub.sync(deviceId, sync);
    const text = [reply.header, ...reply.commands].map((l) => JSON.stringify(l)).join('\n') + '\n';
    const sig = await signResponse(hub.secretFor(deviceId)!, signature!.toLowerCase(), text);
    return new Response(text, {
      status: 200,
      headers: { 'content-type': 'application/x-ndjson', 'x-rb-signature': sig, 'cache-control': 'no-store' },
    });
  }

  // ------------------------------------------------------------ browser

  function stream(req: Request, timerId: string, client: string): Response {
    let unsubscribe: (() => void) | null = null;
    let keepAlive: ReturnType<typeof setInterval> | null = null;
    const stop = () => {
      unsubscribe?.();
      unsubscribe = null;
      if (keepAlive) clearInterval(keepAlive);
      keepAlive = null;
    };
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        let seq = 0;
        const write = (text: string) => {
          try {
            controller.enqueue(enc.encode(text));
          } catch {
            stop();
          }
        };
        const sub: Subscriber = {
          client,
          send(msg: BrowserMessage) {
            // seq is per stream: every (re)connection starts with hello at 1.
            const { type, ...rest } = msg;
            write(`data: ${JSON.stringify({ type, seq: ++seq, ...rest })}\n\n`);
          },
        };
        write(': connected\n\n');
        unsubscribe = hub.subscribe(timerId, sub);
        keepAlive = setInterval(() => write(': keepalive\n\n'), keepAliveMs);
        const close = () => {
          stop();
          openStreams.delete(close);
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        };
        openStreams.add(close);
        req.signal?.addEventListener('abort', close);
      },
      cancel() {
        stop();
      },
    });
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
        ...cors(req),
      },
    });
  }

  async function postCommand(req: Request, timerId: string): Promise<Response> {
    const h = cors(req);
    const raw = await readLimited(req, MAX_BROWSER_BODY);
    if (!raw) return json({ error: 'body_too_large' }, 413, h);
    let body: { client?: unknown; line?: unknown; meta?: unknown };
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return json({ error: 'bad_json' }, 400, h);
    }
    if (typeof body.client !== 'string' || !CLIENT_RE.test(body.client)) return json({ error: 'bad_client' }, 400, h);
    const cmd = typeof body.line === 'object' && body.line !== null ? (body.line as { cmd?: unknown }).cmd : undefined;
    // Viewing rights were checked by the router; anything else needs control rights.
    if (!(typeof cmd === 'string' && READ_ONLY_COMMANDS.has(cmd)) && !(await canOperate(req))) {
      return json({ error: 'unauthorized' }, 401, h);
    }
    const r = hub.command(timerId, body.client, body.line, body.meta);
    if (!r.ok) return json({ error: r.error }, r.status, h);
    return json({ ok: true, queued: r.queued, ...(r.cseq ? { cseq: r.cseq } : {}) }, r.queued ? 202 : 200, h);
  }

  // ------------------------------------------------------------ router

  return {
    /** Ends every browser stream (graceful shutdown); clients reconnect. */
    closeStreams(): void {
      for (const close of [...openStreams]) close();
    },
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      let path = url.pathname.replace(/\/+$/, '') || '/';
      if (basePath) {
        if (path !== basePath && !path.startsWith(basePath + '/')) return json({ error: 'not_found' }, 404);
        path = path.slice(basePath.length) || '/';
      }
      try {
        if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });

        if (path === '/api/v1/device/sync') {
          return req.method === 'POST' ? await deviceSync(req) : json({ error: 'method_not_allowed' }, 405);
        }
        if (path === '/api/v1/health') return json({ ok: true, epoch: hub.epoch, api: 1 }, 200, cors(req));

        if (!path.startsWith('/api/v1/timers')) return json({ error: 'not_found' }, 404);
        const h = cors(req);
        if (!(await canView(req))) return json({ error: 'unauthorized' }, 401, h);
        const parts = path.split('/').slice(4); // after /api/v1/timers
        if (parts.length === 0) return json(hub.timerList(), 200, h);
        const timerId = decodeURIComponent(parts[0]);
        if (!ID_RE.test(timerId) || !hub.hasTimer(timerId)) return json({ error: 'unknown_timer' }, 404, h);
        const rest = parts.slice(1).join('/');

        if (rest === 'stream' && req.method === 'GET') {
          const client = url.searchParams.get('client') ?? '';
          if (!CLIENT_RE.test(client)) return json({ error: 'bad_client' }, 400, h);
          return stream(req, timerId, client);
        }
        if (rest === 'commands' && req.method === 'POST') return await postCommand(req, timerId);
        if (rest === 'sessions' && req.method === 'GET') return json(hub.sessions(timerId), 200, h);
        if (rest.startsWith('sessions/') && req.method === 'GET') {
          const sid = Number(rest.slice('sessions/'.length));
          const s = Number.isSafeInteger(sid) ? hub.sessionBySid(timerId, sid) : null;
          return s ? json(s, 200, h) : json({ error: 'not_found' }, 404, h);
        }
        if (rest === 'races' && req.method === 'GET') return json(hub.races(timerId), 200, h);
        return json({ error: 'not_found' }, 404, h);
      } catch (err) {
        console.error('request failed', req.method, path, err);
        return json({ error: 'internal' }, 500);
      }
    },
  };
}
