// Cloudflare Access identity for browser requests (optional).
//
// When the API sits behind a Cloudflare Access application, Access signs every
// request it lets through with a JWT in the `Cf-Access-Jwt-Assertion` header
// (RS256, keys published at https://<team>.cloudflareaccess.com/cdn-cgi/access/certs).
// Verifying it here means a request that bypassed Access (e.g. a workers.dev
// URL, or a misconfigured route) is still refused. Web-standard APIs only, so
// this runs in Node and in Workers.

export interface AccessIdentity {
  email: string;
}

export interface AccessOptions {
  /** e.g. "sfuracerbot.cloudflareaccess.com" (no scheme). */
  teamDomain: string;
  /** Application Audience (AUD) tag from the Access application. */
  audience: string;
  fetch?: typeof fetch;
  now?: () => number; // ms
  /** How long fetched signing keys are reused (default 1 h). */
  keyCacheMs?: number;
}

interface Jwk extends JsonWebKey {
  kid?: string;
}

const b64urlToBytes = (s: string): Uint8Array<ArrayBuffer> => {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

const b64urlJson = (s: string): Record<string, unknown> => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

export class AccessVerifier {
  private keys = new Map<string, CryptoKey>();
  private keysAt = 0;
  private loading: Promise<void> | null = null;
  private readonly opts: Required<Omit<AccessOptions, 'fetch'>> & { fetch: typeof fetch };

  constructor(opts: AccessOptions) {
    if (!/^[a-z0-9.-]+$/i.test(opts.teamDomain) || !opts.audience) throw new Error('AccessVerifier: bad team domain or audience');
    this.opts = {
      teamDomain: opts.teamDomain,
      audience: opts.audience,
      fetch: opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a)),
      now: opts.now ?? Date.now,
      keyCacheMs: opts.keyCacheMs ?? 3_600_000,
    };
  }

  private async loadKeys(force: boolean): Promise<void> {
    if (!force && this.keys.size && this.opts.now() - this.keysAt < this.opts.keyCacheMs) return;
    this.loading ??= (async () => {
      try {
        const res = await this.opts.fetch(`https://${this.opts.teamDomain}/cdn-cgi/access/certs`);
        if (!res.ok) throw new Error(`Access certs: HTTP ${res.status}`);
        const body = (await res.json()) as { keys?: Jwk[] };
        const next = new Map<string, CryptoKey>();
        for (const k of body.keys ?? []) {
          if (k.kty !== 'RSA' || !k.kid) continue;
          next.set(
            k.kid,
            await crypto.subtle.importKey('jwk', k, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']),
          );
        }
        this.keys = next;
        this.keysAt = this.opts.now();
      } finally {
        this.loading = null;
      }
    })();
    await this.loading;
  }

  /** The signed-in user, or null if the request carries no valid Access token. */
  async identify(req: Request): Promise<AccessIdentity | null> {
    const jwt = req.headers.get('cf-access-jwt-assertion');
    if (!jwt) return null;
    const parts = jwt.split('.');
    if (parts.length !== 3) return null;
    let header: Record<string, unknown>;
    let claims: Record<string, unknown>;
    try {
      header = b64urlJson(parts[0]);
      claims = b64urlJson(parts[1]);
    } catch {
      return null;
    }
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;
    let key = this.keys.get(header.kid);
    try {
      if (!key) {
        await this.loadKeys(this.keys.size > 0); // unknown kid: keys may have rotated
        key = this.keys.get(header.kid);
      } else {
        await this.loadKeys(false);
        key = this.keys.get(header.kid) ?? key;
      }
    } catch {
      return null; // cannot verify: fail closed
    }
    if (!key) return null;
    const ok = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      b64urlToBytes(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    if (!ok) return null;

    const nowS = this.opts.now() / 1000;
    const aud = claims.aud;
    const audOk = Array.isArray(aud) ? aud.includes(this.opts.audience) : aud === this.opts.audience;
    if (!audOk) return null;
    if (claims.iss !== `https://${this.opts.teamDomain}`) return null;
    if (typeof claims.exp !== 'number' || claims.exp < nowS - 30) return null;
    if (typeof claims.nbf === 'number' && claims.nbf > nowS + 30) return null;
    if (typeof claims.email !== 'string' || !claims.email) return null; // service tokens carry no email
    return { email: claims.email.toLowerCase() };
  }
}
