// Pieces used by the Cloudflare Workers deployment, tested under Node:
// Cloudflare Access JWT verification, the chunked Durable Object store, and
// the app's base path and Access-based roles.

import { beforeAll, describe, expect, it } from 'vitest';
import { AccessVerifier } from '../src/access.ts';
import { createApp } from '../src/app.ts';
import { signRequest } from '../src/auth.ts';
import { TimerHub } from '../src/hub.ts';
import { KvStore, type KvStorage } from '../src/kvStore.ts';
import { MemoryStore } from '../src/store.ts';
import type { PersistedState } from '../src/types.ts';

const TEAM = 'racerbot-test.cloudflareaccess.com';
const AUD = 'aud-tag-0123456789';
let keyPair: CryptoKeyPair;
let otherKey: CryptoKeyPair;
let certs: { keys: JsonWebKey[] };
let certFetches = 0;

const b64url = (bytes: Uint8Array | string) =>
  Buffer.from(typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

async function jwt(claims: Record<string, unknown>, opts: { kid?: string; key?: CryptoKey } = {}) {
  const head = b64url(JSON.stringify({ alg: 'RS256', kid: opts.kid ?? 'k1', typ: 'JWT' }));
  const body = b64url(JSON.stringify(claims));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', opts.key ?? keyPair.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
}

const nowS = () => Math.floor(Date.now() / 1000);
const goodClaims = (over: Record<string, unknown> = {}) => ({
  aud: [AUD],
  iss: `https://${TEAM}`,
  email: 'Driver@SFU.ca',
  exp: nowS() + 600,
  iat: nowS(),
  ...over,
});

const certFetch = (async (url: RequestInfo | URL) => {
  expect(String(url)).toBe(`https://${TEAM}/cdn-cgi/access/certs`);
  certFetches++;
  return new Response(JSON.stringify(certs));
}) as typeof fetch;

beforeAll(async () => {
  const gen = () =>
    crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    ) as Promise<CryptoKeyPair>;
  keyPair = await gen();
  otherKey = await gen();
  certs = { keys: [{ ...(await crypto.subtle.exportKey('jwk', keyPair.publicKey)), kid: 'k1' } as JsonWebKey] };
});

const withJwt = (token: string, init: RequestInit = {}) =>
  new Request('https://sfuracerbot.ca/x', { ...init, headers: { 'cf-access-jwt-assertion': token, ...(init.headers ?? {}) } });

describe('AccessVerifier', () => {
  it('accepts a valid Access token and returns the lower-cased email', async () => {
    const v = new AccessVerifier({ teamDomain: TEAM, audience: AUD, fetch: certFetch });
    expect(await v.identify(withJwt(await jwt(goodClaims())))).toEqual({ email: 'driver@sfu.ca' });
  });

  it('rejects wrong audience, issuer, expiry, signature, missing email and garbage', async () => {
    const v = new AccessVerifier({ teamDomain: TEAM, audience: AUD, fetch: certFetch });
    const bad = [
      await jwt(goodClaims({ aud: ['another-app'] })),
      await jwt(goodClaims({ iss: 'https://evil.cloudflareaccess.com' })),
      await jwt(goodClaims({ exp: nowS() - 120 })),
      await jwt(goodClaims({ nbf: nowS() + 600 })),
      await jwt(goodClaims(), { key: otherKey.privateKey }),
      await jwt(goodClaims(), { kid: 'unknown-kid' }),
      await jwt(goodClaims({ email: undefined })), // service token
      'not.a.jwt',
      'a.b',
    ];
    for (const t of bad) expect(await v.identify(withJwt(t))).toBeNull();
    expect(await v.identify(new Request('https://sfuracerbot.ca/x'))).toBeNull();
  });

  it('caches signing keys and fails closed when they cannot be fetched', async () => {
    certFetches = 0;
    const v = new AccessVerifier({ teamDomain: TEAM, audience: AUD, fetch: certFetch });
    const t = await jwt(goodClaims());
    await v.identify(withJwt(t));
    await v.identify(withJwt(t));
    expect(certFetches).toBe(1);
    const down = new AccessVerifier({ teamDomain: TEAM, audience: AUD, fetch: (async () => new Response('', { status: 503 })) as typeof fetch });
    expect(await down.identify(withJwt(t))).toBeNull();
  });
});

describe('KvStore (Durable Object storage)', () => {
  class FakeStorage implements KvStorage {
    map = new Map<string, unknown>();
    puts = 0;
    async get<T>(key: string) {
      return structuredClone(this.map.get(key)) as T | undefined;
    }
    async put(entries: Record<string, unknown>) {
      this.puts++;
      expect(Object.keys(entries).length).toBeLessThanOrEqual(128);
      for (const [k, v] of Object.entries(entries)) {
        if (typeof v === 'string') expect(new TextEncoder().encode(v).length).toBeLessThanOrEqual(128 * 1024);
        this.map.set(k, structuredClone(v));
      }
    }
    async delete(keys: string[]) {
      let n = 0;
      for (const k of keys) if (this.map.delete(k)) n++;
      return n;
    }
  }

  const state = (laps: number): PersistedState =>
    ({
      version: 1,
      timers: {
        'lt-01': {
          acked: { '3': 9 },
          nextCseq: 4,
          sessions: [{ id: 'lt-01-1', sid: 1, laps: Array.from({ length: laps }, (_, i) => ({ lap: i + 1, t: i * 1e6, us: 1e6 })), name: 'é ✓' }],
        },
      },
    }) as unknown as PersistedState;

  it('round-trips small and multi-chunk states and removes stale chunks', async () => {
    const s = new FakeStorage();
    const store = new KvStore(s);
    expect(await store.load()).toBeNull();
    await store.save(state(3));
    expect(await store.load()).toEqual(state(3));
    await store.save(state(20_000)); // ~1 MB of JSON: many chunks
    expect(await store.load()).toEqual(state(20_000));
    const chunkKeys = () => [...s.map.keys()].filter((k) => k !== 'state:manifest');
    expect(chunkKeys().every((k) => k.startsWith('state:2:'))).toBe(true);
    await store.save(state(1));
    expect(chunkKeys()).toEqual(['state:3:0']);
    expect(await new KvStore(s).load()).toEqual(state(1)); // a fresh instance (object restarted)
  });

  it('works as the hub store: laps survive a restart', async () => {
    const storage = new FakeStorage();
    const secret = 'c'.repeat(64);
    const mk = async () => TimerHub.create({ devices: [{ id: 'lt-01', secret }], store: new KvStore(storage), epoch: 1 });
    const hub = await mk();
    await hub.sync('lt-01', {
      proto: 1, dev: 'lt-01', fw: 'x', board: 'esp32', boot: 5, res_us: 1, hist: 16, epoch: 1, cmd_done: 0,
      status: { st: 'running', sid: 9 }, cfg: { blocked_level: 0, pullup: true, debounce_us: 1000, min_lap_ms: 3000, block_warn_ms: 2000 },
      events: [
        { type: 'state', eid: 1, boot: 5, st: 'armed', sid: 9, laps: 0, t: 1 },
        { type: 'first', eid: 2, boot: 5, sid: 9, t: 100 },
        { type: 'lap', eid: 3, boot: 5, sid: 9, lap: 1, t: 5_000_100, us: 5_000_000 },
      ],
    });
    const again = await mk();
    expect(again.sessionBySid('lt-01', 9)?.laps).toEqual([{ lap: 1, t: 5_000_100, us: 5_000_000 }]);
  });
});

describe('app under a base path, with Access roles', () => {
  const SECRET = 'd'.repeat(64);
  let hub: TimerHub;

  async function app(extra: Parameters<typeof createApp>[0] extends infer O ? Partial<O> : never = {}) {
    hub = await TimerHub.create({ devices: [{ id: 'lt-01', secret: SECRET }], store: new MemoryStore(), epoch: 2 });
    return createApp({ hub, basePath: '/lap-timer', ...extra });
  }

  it('serves the API only under the base path; the device signs the unprefixed path', async () => {
    const a = await app();
    expect((await a.fetch(new Request('https://sfuracerbot.ca/lap-timer/api/v1/health'))).status).toBe(200);
    expect((await a.fetch(new Request('https://sfuracerbot.ca/api/v1/health'))).status).toBe(404);
    expect((await a.fetch(new Request('https://sfuracerbot.ca/lap-timerx/api/v1/health'))).status).toBe(404);

    const body = JSON.stringify({
      proto: 1, dev: 'lt-01', fw: 'x', board: 'esp32', boot: 1, res_us: 1, hist: 16, epoch: 0, cmd_done: 0,
      status: { st: 'idle' }, cfg: { blocked_level: 0, pullup: true, debounce_us: 1000, min_lap_ms: 3000, block_warn_ms: 2000 }, events: [],
    });
    const ts = nowS();
    const res = await a.fetch(
      new Request('https://sfuracerbot.ca/lap-timer/api/v1/device/sync', {
        method: 'POST',
        headers: {
          'x-rb-device': 'lt-01',
          'x-rb-timestamp': String(ts),
          'x-rb-signature': await signRequest(SECRET, 'POST', '/api/v1/device/sync', ts, body),
        },
        body,
      }),
    );
    expect(res.status).toBe(200);
  });

  it('requires an Access identity to view, and an operator email to control', async () => {
    const access = new AccessVerifier({ teamDomain: TEAM, audience: AUD, fetch: certFetch });
    const a = await app({ access, operatorEmails: ['Lead@SFU.ca'] });
    const url = 'https://sfuracerbot.ca/lap-timer/api/v1/timers';
    expect((await a.fetch(new Request(url))).status).toBe(401);
    const viewer = await jwt(goodClaims({ email: 'fan@sfu.ca' }));
    const lead = await jwt(goodClaims({ email: 'lead@sfu.ca' }));
    expect((await a.fetch(withJwtAt(url, viewer))).status).toBe(200);

    const cmd = (token: string) =>
      a.fetch(withJwtAt(`${url}/lt-01/commands`, token, { method: 'POST', body: JSON.stringify({ client: 'client-12345678', line: { cmd: 'stop', id: 1 } }) }));
    expect((await cmd(viewer)).status).toBe(401);
    expect((await cmd(lead)).status).toBe(409); // authorised; the timer has not synced yet
  });

  it('keeps bearer tokens working next to Access (e.g. for scripts)', async () => {
    const access = new AccessVerifier({ teamDomain: TEAM, audience: AUD, fetch: certFetch });
    const a = await app({ access, operatorToken: 'script-token' });
    const res = await a.fetch(
      new Request('https://sfuracerbot.ca/lap-timer/api/v1/timers', { headers: { authorization: 'Bearer script-token' } }),
    );
    expect(res.status).toBe(200);
  });
});

function withJwtAt(url: string, token: string, init: RequestInit = {}) {
  return new Request(url, { ...init, headers: { 'cf-access-jwt-assertion': token } });
}
