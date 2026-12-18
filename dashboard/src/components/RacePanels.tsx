import { formatLapTime } from '../engine/format';
import type { Session } from '../engine/session';
import { describeFormat, groupRaces, rankHeats } from '../race/race';
import { Panel } from './ui';

/** Sensor input name for the connected board (the ESP32 pin is configurable, default GPIO 27). */
export function sensorPinLabel(board: string | undefined | null): string {
  return board?.startsWith('esp32') ? 'GPIO 27' : 'D2';
}

/** Standings for every heat of the selected session's race (same name and format). */
export function RaceStandings({ history, selected }: { history: readonly Session[]; selected: Session }) {
  if (!selected.race) return null;
  const group = groupRaces(history).find((g) => g.heats.some((h) => h.id === selected.id));
  if (!group) return null;
  const result = rankHeats(
    group.race,
    group.heats.map((h) => ({ id: h.id, driver: h.driver || h.name, name: h.name, laps: h.laps, finish: h.finish ?? null, status: h.status })),
  );
  return (
    <Panel
      title={`Race: ${group.race.name}`}
      right={<span className="text-xs text-mute">{describeFormat(group.race)} · {group.heats.length} heat{group.heats.length === 1 ? '' : 's'}</span>}
    >
      <table className="w-full text-sm">
        <thead>
          <tr className="label text-left">
            <th className="py-1 pr-2">Pos</th>
            <th className="py-1 pr-2">Driver / heat</th>
            <th className="py-1 pr-2 text-right">Laps</th>
            <th className="py-1 pr-2 text-right">Total</th>
            <th className="py-1 pr-2 text-right">Gap</th>
            <th className="py-1 text-right">Best lap</th>
          </tr>
        </thead>
        <tbody>
          {result.standings.map((s) => (
            <tr key={s.id} className={`border-t border-line ${s.id === selected.id ? 'bg-raise' : ''}`}>
              <td className="tabular py-1.5 pr-2">
                {s.rank === null ? <span className="text-mute">DNF</span> : `${s.rank}${s.tied ? '=' : ''}`}
                {result.winners.includes(s.id) && <span className="ml-1 text-amber" title="Winner">★</span>}
              </td>
              <td className="truncate py-1.5 pr-2">{s.driver}</td>
              <td className="tabular py-1.5 pr-2 text-right">{s.laps}</td>
              <td className="tabular py-1.5 pr-2 text-right">{formatLapTime(s.totalUs)}</td>
              <td className="tabular py-1.5 pr-2 text-right text-mute">{s.gapUs ? `+${(s.gapUs / 1e6).toFixed(3)}` : '—'}</td>
              <td className="tabular py-1.5 text-right">{formatLapTime(s.bestLapUs)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-3 text-xs text-mute">
        One beam cannot tell cars apart, so each heat is one car on track. Heats are compared on device-measured times; a heat
        without a finish is not classified.
      </p>
    </Panel>
  );
}
