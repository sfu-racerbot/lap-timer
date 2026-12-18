// HTTP API of the reference backend as a Web-standard fetch handler
// (Request -> Response). The same handler can run under Node (server.ts) or,
// after replacing the store, in a Cloudflare Worker. API: docs/NETWORK_API.md.

import { safeEqual, signResponse, verifyDeviceRequest } from './auth.ts';
import { TimerHub, type Subscriber } from './hub.ts';
import type { BrowserMessage, SyncBody } from './types.ts';

export interface AppOptions {
  hub: TimerHub;
  /** If set, POST /timers/:id/commands requires "Authorization: Bearer <token>". */
  operatorToken?: string;
  /** If set, every /api/v1/timers route requires a viewer or operator token. */
  viewerToken?: string;
  /** Origins allowed for cross-origin browser requests (exact match). */
  corsOrigins?: string[];
  now?: () => number;
  keepAliveMs?: number;
}

const MAX_DEVICE_BODY = 64 * 1024;
const MAX_BROWSER_BODY = 8 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const CLIENT_RE = /^[A-Za-z0-9_-]{8,64}$/;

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
  const openStreams = new Set<() => void>();
  const now = opts.now ?? Date.now;
  const keepAliveMs = opts.keepAliveMs ?? 15000;
  const enc = new TextEncoder();

  function bearer(req: Request): string | null {
    const h = req.headers.get('authorization');
    return h && h.startsWith('Bearer ') ? h.slice(7).trim() : null;
  }

  function canView(req: Request): boolean {
    if (!opts.viewerToken) return true;
    const t = bearer(req);
    return !!t && (safeEqual(t, opts.viewerToken) || (!!opts.operatorToken && safeEqual(t, opts.operatorToken)));
  }

  function canOperate(req: Request): boolean {
    if (!opts.operatorToken) return canView(req);
    const t = bearer(req);
    return !!t && safeEqual(t, opts.operatorToken);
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
    if (!canOperate(req)) return json({ error: 'unauthorized' }, 401, h);
    const raw = await readLimited(req, MAX_BROWSER_BODY);
    if (!raw) return json({ error: 'body_too_large' }, 413, h);
    let body: { client?: unknown; line?: unknown; meta?: unknown };
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      return json({ error: 'bad_json' }, 400, h);
    }
    if (typeof body.client !== 'string' || !CLIENT_RE.test(body.client)) return json({ error: 'bad_client' }, 400, h);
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
      const path = url.pathname.replace(/\/+$/, '') || '/';
      try {
        if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });

        if (path === '/api/v1/device/sync') {
          return req.method === 'POST' ? await deviceSync(req) : json({ error: 'method_not_allowed' }, 405);
        }
        if (path === '/api/v1/health') return json({ ok: true, epoch: hub.epoch, api: 1 }, 200, cors(req));

        if (!path.startsWith('/api/v1/timers')) return json({ error: 'not_found' }, 404);
        const h = cors(req);
        if (!canView(req)) return json({ error: 'unauthorized' }, 401, h);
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
