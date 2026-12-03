import type { Transport, TransportCallbacks } from './types';

export const BAUD_RATE = 115200;

export function webSerialSupported(): boolean {
  return typeof navigator !== 'undefined' && 'serial' in navigator;
}

const KNOWN_USB: Record<string, string> = {
  '2341': 'Arduino',
  '2a03': 'Arduino',
  '1a86': 'CH340',
  '0403': 'FTDI',
  '10c4': 'CP210x',
};

function hex(n: number | undefined): string {
  return n === undefined ? '????' : n.toString(16).padStart(4, '0');
}

/** USB serial link via the Web Serial API (Chrome / Edge). */
export class WebSerialTransport implements Transport {
  readonly kind = 'serial' as const;
  label = 'USB serial';
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private cb: TransportCallbacks | null = null;
  private closing = false;
  private loopDone: Promise<void> = Promise.resolve();
  private readonly encoder = new TextEncoder();
  private readonly onDisconnect = (e: Event) => {
    if ((e as Event & { target: SerialPort }).target === this.port) {
      void this.fail('USB device unplugged');
    }
  };

  private constructor(private readonly port: SerialPort) {
    const info = port.getInfo();
    const vid = hex(info.usbVendorId);
    const name = KNOWN_USB[vid] ? `${KNOWN_USB[vid]} ` : '';
    this.label = `${name}USB ${vid}:${hex(info.usbProductId)} @ ${BAUD_RATE}`;
  }

  /** Must be called from a user gesture; shows the browser's port picker. */
  static async request(): Promise<WebSerialTransport> {
    if (!webSerialSupported()) {
      throw new Error('Web Serial is not available. Use Chrome or Edge on desktop, served from localhost.');
    }
    const port = await navigator.serial.requestPort();
    return new WebSerialTransport(port);
  }

  async open(cb: TransportCallbacks): Promise<void> {
    this.cb = cb;
    await this.port.open({ baudRate: BAUD_RATE, bufferSize: 4096 });
    navigator.serial.addEventListener('disconnect', this.onDisconnect);
    this.writer = this.port.writable!.getWriter();
    this.loopDone = this.readLoop();
  }

  private async readLoop(): Promise<void> {
    const decoder = new TextDecoder();
    let lost: string | null = null;
    while (this.port.readable && !this.closing && !lost) {
      const reader = this.port.readable.getReader();
      this.reader = reader;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) this.cb?.onData(decoder.decode(value, { stream: true }));
        }
      } catch (err) {
        if (!this.closing) {
          // Framing/parity/overrun errors are recoverable: the stream is
          // re-acquired. A lost device leaves port.readable null.
          const name = err instanceof DOMException ? err.name : '';
          if (name === 'NetworkError') lost = 'Serial port lost';
          else this.cb?.onData('\n'); // discard any half line around the error
        }
      } finally {
        reader.releaseLock();
        this.reader = null;
      }
    }
    if (!this.closing) await this.fail(lost ?? 'Serial port lost', true);
  }

  async write(text: string): Promise<void> {
    if (!this.writer) throw new Error('Serial port is not open');
    await this.writer.write(this.encoder.encode(text));
  }

  private async fail(reason: string, fromReadLoop = false): Promise<void> {
    const cb = this.cb;
    await this.shutdown(fromReadLoop);
    cb?.onClose(reason, true);
  }

  async close(): Promise<void> {
    await this.shutdown(false);
  }

  private async shutdown(fromReadLoop: boolean): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    navigator.serial?.removeEventListener('disconnect', this.onDisconnect);
    try {
      await this.reader?.cancel();
    } catch {
      /* already closed */
    }
    // The port can only close once the read loop has released its lock.
    if (!fromReadLoop) await this.loopDone;
    try {
      this.writer?.releaseLock();
    } catch {
      /* ignore */
    }
    this.writer = null;
    try {
      await this.port.close();
    } catch {
      /* port already gone */
    }
    this.cb = null;
  }
}
