import { describe, expect, it } from 'vitest';
import { LineBuffer } from '../src/protocol/lineBuffer';
import { encodeCommand, parseDeviceLine } from '../src/protocol/parse';

describe('LineBuffer', () => {
  it('reassembles messages fragmented across chunks', () => {
    const b = new LineBuffer();
    expect(b.push('{"type":"hb",').lines).toEqual([]);
    expect(b.push('"seq":1}').lines).toEqual([]);
    expect(b.push('\n').lines).toEqual(['{"type":"hb","seq":1}']);
  });

  it('splits multiple messages in one chunk and strips CRLF', () => {
    const b = new LineBuffer();
    expect(b.push('a\r\nb\nc').lines).toEqual(['a', 'b']);
    expect(b.push('\n').lines).toEqual(['c']);
  });

  it('ignores blank lines', () => {
    expect(new LineBuffer().push('\n\r\n  \nx\n').lines).toEqual(['x']);
  });

  it('drops over-length lines without unbounded growth', () => {
    const b = new LineBuffer(16);
    const r1 = b.push('x'.repeat(40));
    expect(r1.overflowed).toBe(1);
    expect(b.push('more garbage\nok\n').lines).toEqual(['ok']);
    expect(b.push('y'.repeat(20) + '\nfine\n')).toEqual({ lines: ['fine'], overflowed: 1 });
  });
});

describe('parseDeviceLine', () => {
  const lap = '{"type":"lap","seq":9,"sid":42,"lap":3,"t":123456789,"us":10250004}';

  it('parses a valid lap event with integer microseconds', () => {
    const r = parseDeviceLine(lap);
    expect(r.ok).toBe(true);
    if (r.ok && r.msg.type === 'lap') {
      expect(r.msg.us).toBe(10250004);
      expect(r.msg.t).toBe(123456789);
    }
  });

  it('accepts 64-bit-range timestamps beyond 2^32', () => {
    expect(parseDeviceLine('{"type":"beam","seq":1,"b":1,"t":4295967296}').ok).toBe(true);
  });

  it.each([
    ['not json', 'hello world'],
    ['truncated', '{"type":"lap","seq":9,"sid":42'],
    ['array', '[1,2,3]'],
    ['unknown type', '{"type":"bogus","seq":1}'],
    ['missing seq', '{"type":"beam","b":1,"t":5}'],
    ['missing field', '{"type":"lap","seq":9,"sid":42,"lap":3,"t":1}'],
    ['negative number', '{"type":"lap","seq":9,"sid":42,"lap":3,"t":1,"us":-5}'],
    ['fractional', '{"type":"lap","seq":9,"sid":42,"lap":3,"t":1,"us":1.5}'],
    ['string number', '{"type":"lap","seq":9,"sid":42,"lap":"3","t":1,"us":5}'],
    ['bad state', '{"type":"state","seq":1,"st":"flying","sid":0,"laps":0,"t":0}'],
    ['bad bit', '{"type":"beam","seq":1,"b":2,"t":5}'],
    ['bootloader garbage', '\u0000ÿþ{"type"'],
  ])('rejects malformed input: %s', (_name, line) => {
    expect(parseDeviceLine(line).ok).toBe(false);
  });
});

describe('encodeCommand', () => {
  it('produces newline-terminated JSON with an id', () => {
    expect(encodeCommand({ cmd: 'start', sid: 7 }, 3)).toBe('{"cmd":"start","sid":7,"id":3}\n');
  });

  it('keeps the longest command within the firmware 160-byte line buffer', () => {
    const line = encodeCommand(
      { cmd: 'set_config', blocked_level: 1, pullup: false, debounce_us: 50000, min_lap_ms: 600000, block_warn_ms: 60000 },
      4294967295,
    );
    expect(line.length - 1).toBeLessThan(160);
    expect(encodeCommand({ cmd: 'sync', sid: 4294967295, from: 4294967295 }, 4294967295).length).toBeLessThan(160);
  });
});
