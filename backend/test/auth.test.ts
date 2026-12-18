import { describe, expect, it } from 'vitest';
import { safeEqual, sha256Hex, signRequest, signResponse, verifyDeviceRequest } from '../src/auth.ts';

const enc = new TextEncoder();

describe('device request signing', () => {
  // Same vector as firmware/test/test_netcore_crypto: both sides must agree.
  it('matches the firmware test vector', async () => {
    const body = '{"dev":"lt-01","events":[]}';
    const sig = await signRequest('test-device-secret', 'POST', '/api/v1/device/sync', 1765900000, body);
    expect(sig).toBe('43b093e815d022140c0859efe7227dc1a1d06c9d8d74659dfce60cc3bb579288');
    const rsig = await signResponse('test-device-secret', sig, '{"type":"sync","ok":true}\n');
    expect(rsig).toBe('36605f1a718157bb4a67d89d07676fcdd4b418d9bf14b92c9e3871d4c9dbd29f');
  });

  it('hashes like the firmware SHA-256', async () => {
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  const base = async (over: Partial<Parameters<typeof verifyDeviceRequest>[0]> = {}) => {
    const body = enc.encode('{"x":1}');
    const sig = await signRequest('secret-0123456789', 'POST', '/api/v1/device/sync', 1000, body);
    return verifyDeviceRequest({
      secret: 'secret-0123456789',
      timestamp: '1000',
      signature: sig,
      body,
      nowSeconds: 1000,
      ...over,
    });
  };

  it('accepts a valid signature within the clock window', async () => {
    expect(await base()).toEqual({ ok: true });
    expect(await base({ nowSeconds: 1000 + 300 })).toEqual({ ok: true });
  });

  it('rejects unknown devices, missing headers, skew and tampering', async () => {
    expect(await base({ secret: undefined })).toEqual({ ok: false, error: 'unknown_device' });
    expect(await base({ timestamp: null })).toEqual({ ok: false, error: 'missing_headers' });
    expect(await base({ timestamp: '-5' })).toEqual({ ok: false, error: 'missing_headers' });
    expect(await base({ nowSeconds: 1000 + 301 })).toEqual({ ok: false, error: 'clock_skew' });
    expect(await base({ body: enc.encode('{"x":2}') })).toEqual({ ok: false, error: 'bad_signature' });
    expect(await base({ secret: 'another-secret-value' })).toEqual({ ok: false, error: 'bad_signature' });
  });

  it('compares in constant time and by length', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});
