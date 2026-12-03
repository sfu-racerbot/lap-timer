import type { Lap } from '../engine/session';
import { formatDelta, formatLapTime } from '../engine/format';

export function LapTable({ laps, maxHeight = '24rem' }: { laps: readonly Lap[]; maxHeight?: string }) {
  if (laps.length === 0) return <p className="py-6 text-center text-sm text-mute">No completed laps yet.</p>;
  const best = Math.min(...laps.map((l) => l.us));
  const rows = [...laps].reverse();
  return (
    <div className="overflow-auto" style={{ maxHeight }}>
      <table className="w-full text-sm">
        <thead className="sticky top-0 bg-panel">
          <tr className="border-b border-line text-left">
            <th className="label py-2 pr-3 font-semibold">Lap</th>
            <th className="label py-2 pr-3 text-right font-semibold">Time</th>
            <th className="label py-2 pr-3 text-right font-semibold">Δ Best</th>
            <th className="label hidden py-2 text-right font-semibold sm:table-cell">µs (device)</th>
          </tr>
        </thead>
        <tbody className="tabular">
          {rows.map((l, i) => {
            const isBest = l.us === best;
            return (
              <tr key={l.lap} className={`border-b border-line/60 ${i === 0 ? 'flash' : ''}`}>
                <td className="py-1.5 pr-3 text-soft">{l.lap}</td>
                <td className={`py-1.5 pr-3 text-right ${isBest ? 'font-semibold text-green' : ''}`}>
                  {formatLapTime(l.us)}
                  {isBest && <span className="ml-2 font-display text-[0.7rem] tracking-wider">BEST</span>}
                </td>
                <td className="py-1.5 pr-3 text-right text-mute">{isBest ? '—' : formatDelta(l.us - best)}</td>
                <td className="hidden py-1.5 text-right text-xs text-mute sm:table-cell">{l.us.toLocaleString('en-US')}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
