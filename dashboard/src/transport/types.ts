import type { DataSource } from '../engine/session';

export interface TransportCallbacks {
  onData(text: string): void;
  onClose(reason: string, isError: boolean): void;
  /** Link-level diagnostics (e.g. a damaged Bluetooth frame). Optional. */
  onLog?(text: string, isError: boolean): void;
}

/** A link to a lap timer: Web Serial (USB), Web Bluetooth, or the simulated device. */
export interface Transport {
  readonly kind: DataSource;
  readonly label: string;
  /** How long to wait for a command's ack. Default ACK_TIMEOUT_MS. */
  readonly ackTimeoutMs?: number;
  open(cb: TransportCallbacks): Promise<void>;
  write(text: string): Promise<void>;
  close(): Promise<void>;
}
