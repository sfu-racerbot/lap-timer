import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { signRequest, signResponse } from '../src/auth.ts';
import { TimerHub } from '../src/hub.ts';
import { MemoryStore } from '../src/store.ts';

const SECRET = 'a'.repeat(64);
const BASE = 'http://backend';
let hub: TimerHub;
let app: ReturnType<typeof createApp>;

function syncBody(over: Record<string, unknown> = {}) {
  return JSON.stringify({
    proto: 1, dev: 'lt-01', fw: '2.0.0-esp32', board: 'esp32', boot: 3, res_us: 1, hist: 16, epoch: 0, cmd_done: 0,
    status: { up: 5, st: 'idle', sid: 0, laps: 0, raw: 1, beam: 0, warn: false, edges: 0, det: 0, acc: 0, rej: 0, noise: 0, ovf: 0, diag: false },
    cfg: { blocked_level: 0, pullup: true, debounce_us: 1000, min_lap_ms: 3000, block_warn_ms: 2000 },
    events: [],
    ...over,
  });
}

async function deviceRequest(body: string, opts: { ts?: number; secret?: string; dev?: string } = {}) {
  const ts = opts.ts ?? Math.floor(Date.now() / 1000);
  const sig = await signRequest(opts.secret ?? SECRET, 'POST', '/api/v1/device/sync', ts, body);
  const res = await app.fetch(
    new Request(`${BASE}/api/v1/device/sync`, {
      method: 'POST',
      headers: { 'x-rb-device': opts.dev ?? 'lt-01', 'x-rb-timestamp': String(ts), 'x-rb-signature': sig },
      body,
    }),
  );
  return { res, sig, text: await res.text() };
}

beforeEach(async () => {
  hub = await TimerHub.create({ devices: [{ id: 'lt-01', secret: SECRET }], store: new MemoryStore(), epoch: 5 });
  app = createApp({ hub, operatorToken: 'operator-token', corsOrigins: ['https://sfuracerbot.ca'], keepAliveMs: 50 });
});

describe('device endpoint', () => {
  it('accepts a signed sync and signs its NDJSON reply', async () => {
    const { res, sig, text } = await deviceRequest(syncBody());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/x-ndjson');
    expect(res.headers.get('x-rb-signature')).toBe(await signResponse(SECRET, sig, text));
    const header = JSON.parse(text.split('\n')[0]);
    expect(header).toMatchObject({ type: 'sync', ok: true, epoch: 5 });
    expect(Math.abs(header.time - Date.now() / 1000)).toBeLessThan(5);
  });

  it('rejects bad signatures, unknown devices and skewed clocks with the server time', async () => {
    const bad = await deviceRequest(syncBody(), { secret: 'b'.repeat(64) });
    expect(bad.res.status).toBe(401);
    expect(JSON.parse(bad.text)).toMatchObject({ type: 'error', error: 'bad_signature' });
    const unknown = await deviceRequest(syncBody({ dev: 'zz' }), { dev: 'zz' });
    expect(JSON.parse(unknown.text).error).toBe('unknown_device');
    const skew = await deviceRequest(syncBody(), { ts: 1_600_000_000 });
    expect(skew.res.status).toBe(401);
    const body = JSON.parse(skew.text);
    expect(body.error).toBe('clock_skew');
    expect(typeof body.time).toBe('number'); // lets a timer without NTP fix its clock
    expect(bad.res.headers.get('x-rb-signature')).toBeNull();
  });

  it('rejects a body for another device, malformed bodies and oversized bodies', async () => {
    const other = await deviceRequest(syncBody({ dev: 'lt-02' }));
    expect(other.res.status).toBe(400);
    expect(JSON.parse(other.text).error).toBe('device_mismatch');
    const malformed = await deviceRequest('{"dev":"lt-01"}');
    expect(malformed.res.status).toBe(400);
    const huge = await deviceRequest(syncBody({ pad: 'x'.repeat(70 * 1024) }));
    expect(huge.res.status).toBe(413);
  });

  it('only accepts POST', async () => {
    const res = await app.fetch(new Request(`${BASE}/api/v1/device/sync`));
    expect(res.status).toBe(405);
  });
});

describe('browser endpoints', () => {
  it('lists timers and reports health', async () => {
    await deviceRequest(syncBody());
    const timers = await (await app.fetch(new Request(`${BASE}/api/v1/timers`))).json();
    expect(timers).toEqual([expect.objectContaining({ id: 'lt-01', online: true, board: 'esp32', state: 'idle' })]);
    const health = await (await app.fetch(new Request(`${BASE}/api/v1/health`))).json();
    expect(health).toEqual({ ok: true, epoch: 5, api: 1 });
  });

  it('requires the operator token for commands', async () => {
    await deviceRequest(syncBody());
    const post = (auth?: string) =>
      app.fetch(
        new Request(`${BASE}/api/v1/timers/lt-01/commands`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
          body: JSON.stringify({ client: 'client-12345678', line: { cmd: 'stop', id: 1 } }),
        }),
      );
    expect((await post()).status).toBe(401);
    expect((await post('Bearer wrong-token-xx')).status).toBe(401);
    const ok = await post('Bearer operator-token');
    expect(ok.status).toBe(202);
    expect(await ok.json()).toEqual({ ok: true, queued: true, cseq: 1 });
  });

  it('rejects malformed command requests', async () => {
    const post = (body: string) =>
      app.fetch(
        new Request(`${BASE}/api/v1/timers/lt-01/commands`, {
          method: 'POST',
          headers: { authorization: 'Bearer operator-token' },
          body,
        }),
      );
    expect((await post('nope')).status).toBe(400);
    expect((await post(JSON.stringify({ client: 'x', line: { cmd: 'stop', id: 1 } }))).status).toBe(400);
    const offline = await post(JSON.stringify({ client: 'client-12345678', line: { cmd: 'stop', id: 1 } }));
    expect(offline.status).toBe(409);
    expect(await offline.json()).toEqual({ error: 'timer_offline' });
  });

  it('gates reads behind the viewer token when one is configured', async () => {
    const gated = createApp({ hub, viewerToken: 'viewer-token', operatorToken: 'operator-token' });
    expect((await gated.fetch(new Request(`${BASE}/api/v1/timers`))).status).toBe(401);
    const ok = await gated.fetch(new Request(`${BASE}/api/v1/timers`, { headers: { authorization: 'Bearer viewer-token' } }));
    expect(ok.status).toBe(200);
    const op = await gated.fetch(new Request(`${BASE}/api/v1/timers`, { headers: { authorization: 'Bearer operator-token' } }));
    expect(op.status).toBe(200);
    // The device endpoint has its own authentication and is not gated.
    expect((await gated.fetch(new Request(`${BASE}/api/v1/health`))).status).toBe(200);
  });

  describe('public viewing', () => {
    const cmd = (a: ReturnType<typeof createApp>, line: Record<string, unknown>, auth?: string) =>
      a.fetch(
        new Request(`${BASE}/api/v1/timers/lt-01/commands`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
          body: JSON.stringify({ client: 'client-12345678', line }),
        }),
      );

    it('lets anyone read and use read-only commands, but control needs the operator token', async () => {
      const pub = createApp({ hub, publicView: true, operatorToken: 'operator-token' });
      await deviceRequest(syncBody());
      expect((await pub.fetch(new Request(`${BASE}/api/v1/timers`))).status).toBe(200);
      expect((await pub.fetch(new Request(`${BASE}/api/v1/timers/lt-01/sessions`))).status).toBe(200);
      expect((await pub.fetch(new Request(`${BASE}/api/v1/timers/lt-01/races`))).status).toBe(200);
      for (const c of ['hello', 'status', 'get_config']) expect((await cmd(pub, { cmd: c, id: 1 })).status).toBe(200);
      expect((await cmd(pub, { cmd: 'sync', id: 2, sid: 7 })).status).toBe(200);
      for (const c of ['start', 'stop', 'reset', 'set_config', 'diag', 'clear_counters', 'ping']) {
        expect((await cmd(pub, { cmd: c, id: 3, sid: 9 })).status).toBe(401);
        expect((await cmd(pub, { cmd: c, id: 3, sid: 9 }, 'Bearer wrong-token-xx')).status).toBe(401);
      }
      // Unknown or missing commands are refused before reaching the hub.
      expect((await cmd(pub, { cmd: 'format_flash', id: 4 })).status).toBe(401);
      expect((await cmd(pub, { id: 4 })).status).toBe(401);
      expect((await cmd(pub, { cmd: 'stop', id: 5 }, 'Bearer operator-token')).status).toBe(202);
    });

    it('fails closed: with no operator token, nobody can control timers', async () => {
      const pub = createApp({ hub, publicView: true });
      await deviceRequest(syncBody());
      expect((await pub.fetch(new Request(`${BASE}/api/v1/timers`))).status).toBe(200);
      expect((await cmd(pub, { cmd: 'stop', id: 1 })).status).toBe(401);
      expect((await cmd(pub, { cmd: 'hello', id: 2 })).status).toBe(200);
    });

    it('refuses to combine public viewing with a viewer token', () => {
      expect(() => createApp({ hub, publicView: true, viewerToken: 'viewer-token' })).toThrow(/publicView/);
    });

    it('still requires a viewer token for read-only commands when viewing is gated', async () => {
      const gated = createApp({ hub, viewerToken: 'viewer-token', operatorToken: 'operator-token' });
      await deviceRequest(syncBody());
      expect((await cmd(gated, { cmd: 'hello', id: 1 })).status).toBe(401);
      expect((await cmd(gated, { cmd: 'hello', id: 1 }, 'Bearer viewer-token')).status).toBe(200);
      expect((await cmd(gated, { cmd: 'stop', id: 2 }, 'Bearer viewer-token')).status).toBe(401);
    });
  });

  it('streams device-protocol messages as Server-Sent Events', async () => {
    await deviceRequest(syncBody());
    const ac = new AbortController();
    const res = await app.fetch(
      new Request(`${BASE}/api/v1/timers/lt-01/stream?client=client-12345678`, { signal: ac.signal }),
    );
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const reader = res.body!.getReader();
    let text = '';
    while (!text.includes('"type":"status"')) text += new TextDecoder().decode((await reader.read()).value);
    const events = text
      .split('\n\n')
      .filter((b) => b.startsWith('data: '))
      .map((b) => JSON.parse(b.slice(6)));
    expect(events.map((e) => [e.type, e.seq])).toEqual([
      ['hello', 1],
      ['cfg', 2],
      ['status', 3],
    ]);
    // Keep-alive comments keep proxies from closing an idle stream.
    while (!text.includes(': keepalive')) text += new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    reader.releaseLock();
  });

  it('returns 404 for unknown timers and bad client ids', async () => {
    expect((await app.fetch(new Request(`${BASE}/api/v1/timers/nope/sessions`))).status).toBe(404);
    expect((await app.fetch(new Request(`${BASE}/api/v1/timers/lt-01/stream?client=x`))).status).toBe(400);
    expect((await app.fetch(new Request(`${BASE}/api/v1/timers/lt-01/sessions/123`))).status).toBe(404);
    expect((await app.fetch(new Request(`${BASE}/elsewhere`))).status).toBe(404);
  });

  it('allows configured origins only (CORS)', async () => {
    const allowed = await app.fetch(new Request(`${BASE}/api/v1/timers`, { headers: { origin: 'https://sfuracerbot.ca' } }));
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://sfuracerbot.ca');
    const other = await app.fetch(new Request(`${BASE}/api/v1/timers`, { headers: { origin: 'https://evil.example' } }));
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
    const pre = await app.fetch(
      new Request(`${BASE}/api/v1/timers/lt-01/commands`, { method: 'OPTIONS', headers: { origin: 'https://sfuracerbot.ca' } }),
    );
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-headers')).toContain('authorization');
  });
});
