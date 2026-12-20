// Bluetooth LE fragmentation and reassembly. Mirrors
// firmware/test/test_blecore_framing (the wire format must match byte for byte).
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ATT_PAYLOAD,
  FRAME_END,
  FRAME_START,
  FrameAssembler,
  FrameEncoder,
} from '../src/protocol/bleFraming';
import { mulberry32 } from '../src/sim/exampleSession';

const enc = new TextEncoder();
const dec = new TextDecoder();
const LAP = '{"type":"lap","seq":42,"sid":3735928559,"lap":7,"t":42961523310,"us":12345678}';

function complete(a: FrameAssembler, frames: Uint8Array[]): string[] {
  const out: string[] = [];
  for (const f of frames) {
    const r = a.push(f);
    if (r.kind === 'complete') out.push(dec.decode(r.message));
  }
  return out;
}

describe('BLE framing', () => {
  it('splits a message into frames that fit the default 20-byte ATT payload', () => {
    const frames = new FrameEncoder().encode(enc.encode(LAP));
    expect(frames.length).toBe(Math.ceil(LAP.length / 19));
    frames.forEach((f, i) => {
      expect(f.length).toBeLessThanOrEqual(DEFAULT_ATT_PAYLOAD);
      expect(f[0] & 0x3f).toBe(i);
      expect(!!(f[0] & FRAME_START)).toBe(i === 0);
      expect(!!(f[0] & FRAME_END)).toBe(i === frames.length - 1);
    });
    expect(complete(new FrameAssembler(), frames)).toEqual([LAP]);
  });

  it('matches the firmware wire format byte for byte', () => {
    const frames = new FrameEncoder().encode(enc.encode('{"cmd":"ping","id":1}'));
    // 21 bytes -> 19 + 2: START|counter 0, then END|counter 1
    expect(Array.from(frames[0].slice(0, 3))).toEqual([0x80, 0x7b, 0x22]);
    expect(Array.from(frames[1])).toEqual([0x41, 0x31, 0x7d]);
  });

  it('uses one frame when the negotiated MTU is large enough', () => {
    const frames = new FrameEncoder().encode(enc.encode(LAP), 244);
    expect(frames).toHaveLength(1);
    expect(frames[0][0]).toBe(FRAME_START | FRAME_END);
  });

  it('keeps the counter running across messages and wraps at 64', () => {
    const e = new FrameEncoder();
    const a = new FrameAssembler();
    for (let i = 0; i < 300; i++) expect(complete(a, e.encode(enc.encode(`{"n":${i}}`)))).toEqual([`{"n":${i}}`]);
    expect(a.stats).toEqual({ lostFrames: 0, malformed: 0, oversize: 0 });
  });

  it('reassembles UTF-8 split in the middle of a character', () => {
    const text = '{"name":"Équipe Zoë — 🏁"}';
    const frames = new FrameEncoder().encode(enc.encode(text), 4);
    expect(complete(new FrameAssembler(), frames)).toEqual([text]);
  });

  it('drops only the damaged message when a frame is lost, and recovers on the next one', () => {
    const e = new FrameEncoder();
    const a = new FrameAssembler();
    const lost = e.encode(enc.encode(LAP));
    expect(complete(a, lost.filter((_, i) => i !== 2))).toEqual([]);
    expect(complete(a, e.encode(enc.encode('{"type":"hb"}')))).toEqual(['{"type":"hb"}']);
    expect(a.stats.lostFrames).toBe(1);
  });

  it('never joins two messages when an END frame is lost', () => {
    const e = new FrameEncoder();
    const a = new FrameAssembler();
    const first = e.encode(enc.encode(LAP));
    const second = e.encode(enc.encode(LAP.replace('"lap":7', '"lap":8')));
    const out = complete(a, [...first.slice(0, -1), ...second]);
    expect(out).toEqual([LAP.replace('"lap":7', '"lap":8')]);
  });

  it('detects duplicated frames', () => {
    const e = new FrameEncoder();
    const a = new FrameAssembler();
    const f = e.encode(enc.encode(LAP));
    expect(complete(a, [f[0], f[1], f[1], ...f.slice(2)])).toEqual([]);
    expect(a.stats.lostFrames).toBe(1);
  });

  it('ignores empty and out-of-place frames', () => {
    const a = new FrameAssembler();
    expect(a.push(new Uint8Array(0)).kind).toBe('ignored');
    expect(a.push(Uint8Array.of(0x05, 0x41)).kind).toBe('ignored');
    expect(a.stats.malformed).toBe(2);
    expect(a.push(Uint8Array.of(0xc6, 0x7b, 0x7d)).kind).toBe('complete');
  });

  it('drops an oversize message whole and counts it once', () => {
    const e = new FrameEncoder();
    const a = new FrameAssembler(64);
    const big = e.encode(enc.encode('x'.repeat(500)));
    expect(complete(a, big)).toEqual([]);
    expect(a.stats).toEqual({ lostFrames: 0, malformed: 0, oversize: 1 });
    expect(complete(a, e.encode(enc.encode('{}')))).toEqual(['{}']);
  });

  it('survives random loss without ever delivering a corrupted message (fuzz)', () => {
    const rand = mulberry32(99);
    const e = new FrameEncoder();
    const a = new FrameAssembler();
    const sent: string[] = [];
    const got: string[] = [];
    for (let i = 0; i < 2000; i++) {
      const msg = JSON.stringify({ type: 'lap', seq: i, pad: 'p'.repeat(Math.floor(rand() * 120)) });
      sent.push(msg);
      for (const f of e.encode(enc.encode(msg), 20 + Math.floor(rand() * 3) * 40)) {
        if (rand() < 0.02) continue; // lost
        const r = a.push(rand() < 0.01 ? new Uint8Array(0) : f);
        if (r.kind === 'complete') got.push(dec.decode(r.message));
      }
    }
    expect(got.length).toBeGreaterThan(1000);
    for (const m of got) expect(sent).toContain(m); // every delivered message is intact
  });
});
