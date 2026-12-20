// Race-control unlock for the Bluetooth link (docs/BLUETOOTH_PROTOCOL.md,
// "Race-control authorisation"). Mirrors firmware/lib/BleCore/src/BleAuth.cpp.
//
// The operator types the passcode; it is never part of the dashboard build,
// never stored in localStorage and never sent over Bluetooth. Only a MAC over
// the timer's single-use nonce is sent:
//   key = PBKDF2-HMAC-SHA256(passcode, salt, iterations, 32 bytes)
//   mac = hex HMAC-SHA256(key, "rb-ble-auth-v1\n" + nonce)

export const PASSCODE_MIN = 8;
export const PASSCODE_MAX = 64;
const LABEL = 'rb-ble-auth-v1\n';

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('Web Crypto is not available (the page must be served over HTTPS or from localhost).');
  return s;
}

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  if (!/^(?:[0-9a-f]{2})*$/i.test(hex)) throw new Error('invalid hex');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Why the passcode is not acceptable to the firmware, or null if it is. */
export function passcodeProblem(pass: string): string | null {
  if (pass.length < PASSCODE_MIN) return `Use at least ${PASSCODE_MIN} characters.`;
  if (pass.length > PASSCODE_MAX) return `Use at most ${PASSCODE_MAX} characters.`;
  if (!/^[\x20-\x7e]*$/.test(pass)) return 'Use plain ASCII letters, digits, spaces and symbols only.';
  if (/["\\]/.test(pass)) return 'The characters " and \\ are not allowed.';
  return null;
}

/** Non-extractable HMAC key derived from the passcode. */
export async function deriveAuthKey(passcode: string, saltHex: string, iterations: number): Promise<CryptoKey> {
  const s = subtle();
  const base = await s.importKey('raw', new TextEncoder().encode(passcode), 'PBKDF2', false, ['deriveKey']);
  return s.deriveKey(
    { name: 'PBKDF2', salt: hexToBytes(saltHex), iterations, hash: 'SHA-256' },
    base,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign'],
  );
}

export async function authMac(key: CryptoKey, nonceHex: string): Promise<string> {
  const sig = await subtle().sign('HMAC', key, new TextEncoder().encode(LABEL + nonceHex));
  return bytesToHex(new Uint8Array(sig));
}

/** Constant-time comparison of two hex strings (used by the simulated timer). */
export function equalConstantTime(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
