import type { DataSource } from '../engine/session';

export interface TransportCallbacks {
  onData(text: string): void;
  onClose(reason: string, isError: boolean): void;
}

/** A byte-stream link to a lap timer: Web Serial or the simulated device. */
export interface Transport {
  readonly kind: DataSource;
  readonly label: string;
  open(cb: TransportCallbacks): Promise<void>;
  write(text: string): Promise<void>;
  close(): Promise<void>;
}
