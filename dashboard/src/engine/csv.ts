import type { Session } from './session';

export const CSV_COLUMNS = [
  'session_name',
  'driver',
  'source',
  'session_started',
  'session_status',
  'firmware',
  'lap',
  'lap_time_ms',
  'lap_time_us',
  'crossing_timestamp_us',
  'delta_to_best_ms',
  'is_best',
] as const;

function escapeCell(value: string | number): string {
  let s = String(value);
  // Prevent spreadsheet formula injection from user-entered names.
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** One row per lap. Times come straight from the Arduino measurements. */
export function sessionsToCsv(sessions: readonly Session[]): string {
  const rows: string[] = [CSV_COLUMNS.join(',')];
  for (const s of sessions) {
    const best = s.laps.length ? Math.min(...s.laps.map((l) => l.us)) : 0;
    const started = new Date(s.createdAt).toISOString();
    for (const l of s.laps) {
      rows.push(
        [
          s.name,
          s.driver,
          s.source === 'simulation' ? 'SIMULATION' : s.source === 'bluetooth' ? 'bluetooth' : s.source === 'remote' ? 'network' : 'arduino',
          started,
          s.status,
          s.fw ?? '',
          l.lap,
          (l.us / 1000).toFixed(3),
          l.us,
          l.t,
          ((l.us - best) / 1000).toFixed(3),
          l.us === best ? 'yes' : 'no',
        ]
          .map(escapeCell)
          .join(','),
      );
    }
  }
  return rows.join('\r\n') + '\r\n';
}

export function csvFileName(sessions: readonly Session[]): string {
  const base =
    sessions.length === 1
      ? `${sessions[0].name || 'session'}-${new Date(sessions[0].createdAt).toISOString().slice(0, 16)}`
      : `racerbot-sessions-${new Date().toISOString().slice(0, 10)}`;
  const sim = sessions.some((s) => s.source === 'simulation') ? '-SIMULATED' : '';
  return `${base.replace(/[^a-z0-9_-]+/gi, '_')}${sim}.csv`;
}
