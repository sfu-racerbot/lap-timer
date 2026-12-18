import { afterEach, describe, expect, it } from 'vitest';
import { parseDeviceLine } from '../src/protocol/parse';
import { defaultPrefs, loadPrefs } from '../src/store/storage';
import { RemoteTransport } from '../src/transport/remote';

/** A scripted backend: one SSE stream per connection, recorded command POSTs. */
function fakeServer() {
  const posts: { url: string; body: unknown; auth: string | null }[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  let streamStatus = 200;
  let commandStatus = 202;
  let commandError = '';
  const enc = new TextEncoder();
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/stream')) {
      if (streamStatus !== 200) return new Response('{}', { status: streamStatus });
      const body = new ReadableStream<Uint8Array>({ start: (c) => void streams.push(c) });
      init?.signal?.addEventListener('abort', () => {
        try {
          streams.at(-1)?.close();
        } catch {
          /* closed */
        }
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    posts.push({ url, body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get('authorization') });
    return commandStatus < 300
      ? new Response('{"ok":true,"queued":true,"cseq":1}', { status: commandStatus })
      : new Response(JSON.stringify({ error: commandError }), { status: commandStatus });
  }) as typeof fetch;
  return {
    fetchImpl,
    posts,
    streams,
    push: (text: string, i = streams.length - 1) => streams[i].enqueue(enc.encode(text)),
    end: (i = streams.length - 1) => streams[i].close(),
    setStreamStatus: (s: number) => (streamStatus = s),
    setCommand: (status: number, error = '') => {
      commandStatus = status;
      commandError = error;
    },
  };
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
let transports: RemoteTransport[] = [];
afterEach(async () => {
  for (const t of transports) await t.close();
  transports = [];
});

function make(server: ReturnType<typeof fakeServer>, token?: string) {
  const t = new RemoteTransport({
    apiBase: 'https://api.example/api/v1/',
    timerId: 'lt-01',
    token,
    fetch: server.fetchImpl,
    clientId: 'client-0123456789',
    random: () => 0,
  });
  transports.push(t);
  return t;
}

describe('RemoteTransport', () => {
  it('turns SSE events into protocol lines, handling split chunks and comments', async () => {
    const server = fakeServer();
    const data: string[] = [];
    const t = make(server);
    await t.open({ onData: (d) => data.push(d), onClose: () => undefined });
    server.push(': connected\n\ndata: {"type":"hello","seq":1');
    server.push(',"dev":"lt-01"}\n\n: keepalive\n\nda');
    server.push('ta: {"type":"cfg","seq":2}\r\n\r\n');
    await tick();
    expect(data).toEqual(['{"type":"hello","seq":1,"dev":"lt-01"}\n', '{"type":"cfg","seq":2}\n']);
  });

  it('posts commands with the client id, the bearer token and session meta on start only', async () => {
    const server = fakeServer();
    const t = make(server, 'tok-123');
    await t.open({ onData: () => undefined, onClose: () => undefined });
    t.setSessionMeta({ name: 'Heat 1', driver: 'Car A', race: { name: 'Final', laps: 3, timeLimitMs: 0 } });
    await t.write('\n'); // controller's serial flush: ignored
    await t.write('{"cmd":"start","sid":9,"race_laps":3,"id":4}\n');
    await t.write('{"cmd":"stop","id":5}\n');
    expect(server.posts).toHaveLength(2);
    expect(server.posts[0]).toEqual({
      url: 'https://api.example/api/v1/timers/lt-01/commands',
      body: {
        client: 'client-0123456789',
        line: { cmd: 'start', sid: 9, race_laps: 3, id: 4 },
        meta: { name: 'Heat 1', driver: 'Car A', race: { name: 'Final', laps: 3, timeLimitMs: 0 } },
      },
      auth: 'Bearer tok-123',
    });
    expect(server.posts[1].body).toEqual({ client: 'client-0123456789', line: { cmd: 'stop', id: 5 } });
    expect(t.ackTimeoutMs).toBeGreaterThan(8000); // longer than the backend's command TTL
  });

  it('reports a clear error when the timer is offline or the token is missing', async () => {
    const server = fakeServer();
    const t = make(server);
    await t.open({ onData: () => undefined, onClose: () => undefined });
    server.setCommand(409, 'timer_offline');
    await expect(t.write('{"cmd":"stop","id":1}\n')).rejects.toThrow(/offline/);
    server.setCommand(401, 'unauthorized');
    await expect(t.write('{"cmd":"stop","id":2}\n')).rejects.toThrow(/operator token/);
  });

  it('reconnects after the stream drops and starts a fresh line', async () => {
    const server = fakeServer();
    const data: string[] = [];
    const t = make(server);
    await t.open({ onData: (d) => data.push(d), onClose: () => undefined });
    server.push('data: {"type":"hello","seq":1}\n\ndata: {"type":"hb","se');
    server.end();
    await tick(400); // backoff with random() = 0 -> 250 ms
    expect(server.streams).toHaveLength(2);
    server.push('data: {"type":"hello","seq":1}\n\n');
    await tick();
    expect(data).toEqual(['{"type":"hello","seq":1}\n', '\n', '{"type":"hello","seq":1}\n']);
  });

  it('fails fast on an unknown timer, and stops retrying on an auth error', async () => {
    const server = fakeServer();
    server.setStreamStatus(404);
    await expect(make(server).open({ onData: () => undefined, onClose: () => undefined })).rejects.toThrow(/not registered/);

    const s2 = fakeServer();
    const closes: string[] = [];
    const t = make(s2);
    await t.open({ onData: () => undefined, onClose: (r) => closes.push(r) });
    s2.setStreamStatus(401);
    s2.end();
    await tick(400);
    expect(closes).toEqual(['Not authorised: check the access token.']);
  });
});

describe('single sign-on (Cloudflare Access) expiry', () => {
  it('reports an expired sign-in instead of a network error', async () => {
    const redirects: (RequestRedirect | undefined)[] = [];
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      redirects.push(init?.redirect);
      return new Response(null, { status: 302, headers: { location: 'https://team.cloudflareaccess.com/login' } });
    }) as typeof fetch;
    const t = new RemoteTransport({ apiBase: '/lap-timer/api/v1', timerId: 'lt-01', fetch: fetchImpl, clientId: 'client-0123456789' });
    transports.push(t);
    await expect(t.open({ onData: () => undefined, onClose: () => undefined })).rejects.toThrow(/reload the page to sign in/);
    await expect(t.write('{"cmd":"stop","id":1}\n')).rejects.toThrow(/reload the page to sign in/);
    const { listTimers } = await import('../src/transport/remote');
    await expect(listTimers('/lap-timer/api/v1', undefined, fetchImpl)).rejects.toThrow(/reload the page to sign in/);
    expect(redirects.every((r) => r === 'manual')).toBe(true);
  });
});

describe('protocol additions', () => {
  it('parses finish and net messages and the hello capability flags', () => {
    expect(parseDeviceLine('{"type":"finish","seq":3,"sid":9,"laps":3,"t":5,"us":28500000,"why":"laps"}').ok).toBe(true);
    expect(parseDeviceLine('{"type":"finish","seq":3,"sid":9,"laps":3,"t":5,"why":"laps"}').ok).toBe(false);
    const net =
      '{"type":"net","seq":4,"on":true,"wifi":"connected","ssid":"track","ip":"10.0.0.5","rssi":-61,"url":"http://10.0.0.2:8787",' +
      '"dev":"lt-01","key_set":true,"pass_set":true,"tls_ca":false,"pending":0,"dropped":0,"ok":12,"fail":1,"err":"","poll_ms":1000,"time":true}';
    const r = parseDeviceLine(net);
    expect(r.ok).toBe(true);
    expect(parseDeviceLine(net.replace('"rssi":-61', '"rssi":"x"')).ok).toBe(false);
    const hello = parseDeviceLine(
      '{"type":"hello","seq":1,"dev":"d","fw":"2.0.0-esp32","proto":1,"boot":3,"board":"esp32","res_us":1,"hist":16,"race":1,"net":1}',
    );
    expect(hello.ok && hello.msg.type === 'hello' && hello.msg.race).toBe(1);
  });

  it('defaults new preferences when stored prefs predate them', () => {
    expect(loadPrefs()).toEqual(defaultPrefs()); // no localStorage in tests
    expect(defaultPrefs()).toMatchObject({ raceMode: false, raceLaps: 5, apiBase: '/api/v1' });
  });
});
