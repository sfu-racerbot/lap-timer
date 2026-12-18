import type { DataSource } from '../engine/session';

export interface TransportCallbacks {
  onData(text: string): void;
  onClose(reason: string, isError: boolean): void;
}

/** A link to a lap timer: Web Serial, the simulated device, or a network
 * timer through the backend (RemoteTransport). */
export interface Transport {
  readonly kind: DataSource;
  readonly label: string;
  /** How long to wait for a command's ack. Default ACK_TIMEOUT_MS. */
  readonly ackTimeoutMs?: number;
  /** Session details to send with the next start (network timers only). */
  setSessionMeta?(meta: { name: string; driver: string; race?: { name: string; laps: number; timeLimitMs: number } }): void;
  open(cb: TransportCallbacks): Promise<void>;
  write(text: string): Promise<void>;
  close(): Promise<void>;
}
