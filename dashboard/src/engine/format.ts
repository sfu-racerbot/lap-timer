// Display formatting. Lap times are shown in milliseconds (truncated, as
// timing systems do); the microsecond values are kept internally and in CSV.

export function formatLapTime(us: number | null | undefined): string {
  if (us === null || us === undefined || !Number.isFinite(us) || us < 0) return '–:––.–––';
  const totalMs = Math.floor(us / 1000);
  const ms = totalMs % 1000;
  const totalS = Math.floor(totalMs / 1000);
  const s = totalS % 60;
  const m = Math.floor(totalS / 60);
  return `${m}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

export function formatDelta(us: number | null | undefined): string {
  if (us === null || us === undefined || !Number.isFinite(us)) return '—';
  const sign = us < 0 ? '−' : '+';
  const ms = Math.floor(Math.abs(us) / 1000);
  return `${sign}${(ms / 1000).toFixed(3)}`;
}

export function formatDuration(us: number | null | undefined): string {
  if (us === null || us === undefined || !Number.isFinite(us) || us < 0) return '––:––:––';
  const s = Math.floor(us / 1_000_000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function formatMs(us: number): string {
  return (us / 1000).toFixed(3);
}
