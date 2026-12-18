// Request/response authentication between a lap timer and the backend.
// Mirrors firmware/lib/NetCore/src/NetProtocol.cpp (signRequest/signResponse);
// both are checked against the same test vector. Uses WebCrypto only, so it
// runs unchanged in Node and in a Cloudflare Worker.
//
//   canonical = METHOD "\n" PATH "\n" UNIX_SECONDS "\n" hex(sha256(body))
//   X-RB-Signature = hex(HMAC-SHA256(device secret, canonical))
//   response X-RB-Signature = hex(HMAC-SHA256(secret, "RESP\n" + request signature + "\n" + hex(sha256(response body))))

const enc = new TextEncoder();

export const SIGNED_SYNC_PATH = '/api/v1/device/sync';
/** Accepted difference between the device's and the server's clock. */
export const MAX_CLOCK_SKEW_S = 300;

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function bytes(data: string | Uint8Array): Uint8Array<ArrayBuffer> {
  if (typeof data === 'string') return enc.encode(data);
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy;
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', bytes(data)));
}

export async function hmacHex(key: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', k, enc.encode(message)));
}

export async function signRequest(
  key: string,
  method: string,
  path: string,
  unixSeconds: number,
  body: string | Uint8Array,
): Promise<string> {
  return hmacHex(key, `${method}\n${path}\n${unixSeconds}\n${await sha256Hex(body)}`);
}

export async function signResponse(key: string, requestSig: string, body: string | Uint8Array): Promise<string> {
  return hmacHex(key, `RESP\n${requestSig}\n${await sha256Hex(body)}`);
}

/** Constant-time string comparison (for equal-length secrets/signatures). */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type VerifyResult =
  | { ok: true }
  | { ok: false; error: 'missing_headers' | 'clock_skew' | 'bad_signature' | 'unknown_device' };

export async function verifyDeviceRequest(opts: {
  secret: string | undefined;
  timestamp: string | null;
  signature: string | null;
  body: Uint8Array;
  nowSeconds: number;
}): Promise<VerifyResult> {
  if (opts.secret === undefined) return { ok: false, error: 'unknown_device' };
  if (!opts.timestamp || !opts.signature || !/^\d{1,10}$/.test(opts.timestamp)) {
    return { ok: false, error: 'missing_headers' };
  }
  const ts = Number(opts.timestamp);
  if (Math.abs(opts.nowSeconds - ts) > MAX_CLOCK_SKEW_S) return { ok: false, error: 'clock_skew' };
  const expected = await signRequest(opts.secret, 'POST', SIGNED_SYNC_PATH, ts, opts.body);
  return safeEqual(expected, opts.signature.toLowerCase()) ? { ok: true } : { ok: false, error: 'bad_signature' };
}
