// Estimates the device's current time from heartbeat samples, used only for
// the browser's live (estimated) timers. Official lap times always come from
// device timestamps.
//
// offset = arrival time (ms) - device uptime (ms). Serial latency only ever
// makes a sample arrive late, so the minimum offset over recent samples is
// the best estimate.

const WINDOW = 10;

export class ClockSync {
  private offsets: number[] = [];

  sample(arrivalMs: number, deviceUs: number): void {
    this.offsets.push(arrivalMs - deviceUs / 1000);
    if (this.offsets.length > WINDOW) this.offsets.shift();
  }

  reset(): void {
    this.offsets = [];
  }

  get synced(): boolean {
    return this.offsets.length > 0;
  }

  /** Estimated device time (us) at local time nowMs, or null before sync. */
  deviceNowUs(nowMs: number): number | null {
    if (this.offsets.length === 0) return null;
    return (nowMs - Math.min(...this.offsets)) * 1000;
  }
}
