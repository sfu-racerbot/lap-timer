import type { VirtualDevice } from '../sim/virtualDevice';
import type { Transport, TransportCallbacks } from './types';

/**
 * Connects the dashboard to a VirtualDevice. Output is re-chunked at random
 * boundaries, as a real serial port would deliver it, so the line
 * reassembly code is exercised in simulation too.
 */
export class SimTransport implements Transport {
  readonly kind = 'simulation' as const;
  readonly label = 'Simulated lap timer';
  private cb: TransportCallbacks | null = null;
  private pending = '';
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly device: VirtualDevice,
    private readonly random: () => number = Math.random,
  ) {}

  async open(cb: TransportCallbacks): Promise<void> {
    this.cb = cb;
    this.device.onOutput = (text) => this.queue(text);
  }

  private queue(text: string): void {
    this.pending += text;
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 0);
  }

  private flush(): void {
    this.flushTimer = null;
    let data = this.pending;
    this.pending = '';
    while (data.length && this.cb) {
      const n = Math.max(1, Math.floor(this.random() * 96));
      this.cb.onData(data.slice(0, n));
      data = data.slice(n);
    }
  }

  async write(text: string): Promise<void> {
    if (!this.cb) throw new Error('Simulated link is not open');
    setTimeout(() => this.device.receive(text), 2);
  }

  async close(): Promise<void> {
    this.detach();
  }

  /** Simulates the USB link dropping while the device keeps running. */
  drop(): void {
    const cb = this.cb;
    this.detach();
    cb?.onClose('Simulated USB connection loss', true);
  }

  private detach(): void {
    if (this.device.onOutput) this.device.onOutput = null;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.pending = '';
    this.cb = null;
  }
}
