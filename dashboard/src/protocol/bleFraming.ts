// Bluetooth LE message fragmentation (docs/BLUETOOTH_PROTOCOL.md, "Framing").
// Mirrors firmware/lib/BleCore/src/BleFraming.{h,cpp}.
//
// One ATT write or notification carries at most ATT_MTU - 3 bytes: 20 with
// the default MTU. Each protocol message (one JSON line, without the newline)
// is split into frames:
//
//   byte 0   bit 7 START, bit 6 END, bits 5..0 frame counter (mod 64)
//   byte 1.. part of the message
//
// The counter exposes a lost or duplicated frame, so a damaged message is
// discarded instead of being joined to the next one. Lost messages are then
// recovered by the protocol's sequence numbers and the sync command.

export const FRAME_START = 0x80;
export const FRAME_END = 0x40;
export const FRAME_COUNTER_MASK = 0x3f;
/** ATT payload with the default ATT_MTU of 23: what every peer supports. */
export const DEFAULT_ATT_PAYLOAD = 20;

export class FrameEncoder {
  private counter = 0;

  reset(): void {
    this.counter = 0;
  }

  /** Splits one message into frames of at most `maxFrame` bytes (header included). */
  encode(message: Uint8Array, maxFrame = DEFAULT_ATT_PAYLOAD): Uint8Array<ArrayBuffer>[] {
    if (maxFrame < 2) throw new RangeError('maxFrame must be at least 2');
    if (message.length === 0) return [];
    const frames: Uint8Array<ArrayBuffer>[] = [];
    const step = maxFrame - 1;
    for (let off = 0; off < message.length; off += step) {
      const part = message.subarray(off, Math.min(message.length, off + step));
      const f = new Uint8Array(part.length + 1);
      f[0] = this.counter | (off === 0 ? FRAME_START : 0) | (off + part.length === message.length ? FRAME_END : 0);
      f.set(part, 1);
      frames.push(f);
      this.counter = (this.counter + 1) & FRAME_COUNTER_MASK;
    }
    return frames;
  }
}

export interface FrameStats {
  lostFrames: number;
  malformed: number;
  oversize: number;
}

export type FrameResult = { kind: 'pending' } | { kind: 'complete'; message: Uint8Array } | { kind: 'ignored' };

export class FrameAssembler {
  readonly stats: FrameStats = { lostFrames: 0, malformed: 0, oversize: 0 };
  private parts: Uint8Array[] = [];
  private length = 0;
  private expect: number | null = null;
  private inMessage = false;
  private skipping = false;

  constructor(private readonly maxMessage = 1024) {}

  reset(): void {
    this.parts = [];
    this.length = 0;
    this.expect = null;
    this.inMessage = false;
    this.skipping = false;
  }

  push(frame: Uint8Array): FrameResult {
    if (frame.length === 0) {
      this.stats.malformed++;
      return { kind: 'ignored' };
    }
    const h = frame[0];
    const counter = h & FRAME_COUNTER_MASK;
    const start = (h & FRAME_START) !== 0;
    const end = (h & FRAME_END) !== 0;

    const gap = this.expect !== null && counter !== this.expect;
    this.expect = (counter + 1) & FRAME_COUNTER_MASK;
    if (gap) {
      this.stats.lostFrames++;
      this.drop();
      this.skipping = false;
    }

    if (start) {
      if (this.inMessage) this.stats.malformed++;
      this.drop();
      this.inMessage = true;
      this.skipping = false;
    } else if (!this.inMessage) {
      if (!gap && !this.skipping) this.stats.malformed++;
      if (end) this.skipping = false;
      return { kind: 'ignored' };
    }

    const payload = frame.subarray(1);
    if (this.length + payload.length > this.maxMessage) {
      this.stats.oversize++;
      this.drop();
      this.skipping = !end;
      return { kind: 'ignored' };
    }
    this.parts.push(payload.slice());
    this.length += payload.length;
    if (!end) return { kind: 'pending' };

    const message = new Uint8Array(this.length);
    let off = 0;
    for (const p of this.parts) {
      message.set(p, off);
      off += p.length;
    }
    this.drop();
    return { kind: 'complete', message };
  }

  private drop(): void {
    this.parts = [];
    this.length = 0;
    this.inMessage = false;
  }
}
