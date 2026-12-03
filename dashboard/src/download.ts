import { csvFileName, sessionsToCsv } from './engine/csv';
import type { Session } from './engine/session';

export function downloadCsv(sessions: readonly Session[]): void {
  const blob = new Blob([sessionsToCsv(sessions)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = csvFileName(sessions);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
