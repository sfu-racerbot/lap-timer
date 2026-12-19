// Race-control unlock: the browser (WebCrypto) and the firmware
// (firmware/test/test_blecore_crypto) must compute the same values.
import { describe, expect, it } from 'vitest';
import { authMac, deriveAuthKey, equalConstantTime, hexToBytes, passcodeProblem } from '../src/transport/bleAuth';

const SALT = '000102030405060708090a0b0c0d0e0f';
const NONCE = '00112233445566778899aabbccddeeff';

describe('Bluetooth race-control authorisation', () => {
  it('matches the firmware vector (PBKDF2 3 iterations + HMAC)', async () => {
    const key = await deriveAuthKey('race-control-42', SALT, 3);
    expect(await authMac(key, NONCE)).toBe('4e909f6a79d80c886bee82861fa763dacf900f345e9bc328916c083aa51398fa');
  });

  it('matches an independent implementation at the production iteration count', async () => {
    // Computed with Node's crypto.pbkdf2Sync + createHmac (10000 iterations = BLE_AUTH_ITERATIONS).
    expect(await authMac(await deriveAuthKey('race-control-42', SALT, 10000), NONCE)).toBe(
      '6960e268fc893cad5c7001e96ea407ed8029733decc470410e63f5868fe5ab59',
    );
  });

  it('gives a different answer for a wrong passcode or another nonce', async () => {
    const good = await authMac(await deriveAuthKey('race-control-42', SALT, 3), NONCE);
    expect(await authMac(await deriveAuthKey('race-control-43', SALT, 3), NONCE)).not.toBe(good);
    expect(await authMac(await deriveAuthKey('race-control-42', SALT, 3), NONCE.replace(/f$/, '0'))).not.toBe(good);
  });

  it('keeps the derived key non-extractable', async () => {
    const key = await deriveAuthKey('race-control-42', SALT, 3);
    expect(key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
  });

  it('applies the firmware passcode rules', () => {
    expect(passcodeProblem('race-control-42')).toBeNull();
    expect(passcodeProblem('short')).toMatch(/at least 8/);
    expect(passcodeProblem('x'.repeat(65))).toMatch(/at most 64/);
    expect(passcodeProblem('has"quote1')).toMatch(/not allowed/);
    expect(passcodeProblem('back\\slash1')).toMatch(/not allowed/);
    expect(passcodeProblem('naïve-pass1')).toMatch(/ASCII/);
  });

  it('helpers', () => {
    expect(Array.from(hexToBytes('00ff10'))).toEqual([0, 255, 16]);
    expect(() => hexToBytes('abc')).toThrow();
    expect(equalConstantTime('abcd', 'abcd')).toBe(true);
    expect(equalConstantTime('abcd', 'abce')).toBe(false);
    expect(equalConstantTime('ab', 'abc')).toBe(false);
  });
});
