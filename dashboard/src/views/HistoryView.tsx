import { useState } from 'react';
import { LapChart } from '../components/LapChart';
import { LapTable } from '../components/LapTable';
import { RaceStandings } from '../components/RacePanels';
import { Button, Modal, Panel, SourceBadge, Stat } from '../components/ui';
import { downloadCsv } from '../download';
import { formatLapTime } from '../engine/format';
import { computeStats } from '../engine/stats';
import { useController, useSnapshot } from '../store/useController';

export function HistoryView() {
  const c = useController();
  const { history, session: live } = useSnapshot();
  const sessions = [...history].sort((a, b) => b.createdAt - a.createdAt);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const selected = sessions.find((s) => s.id === selectedId) ?? sessions[0] ?? null;
  const stats = selected ? computeStats(selected.laps) : null;
  const toDelete = sessions.find((s) => s.id === confirmDelete);

  return (
    <div className="grid gap-4 xl:grid-cols-[26rem_minmax(0,1fr)]">
      <Panel
        title="Sessions"
        right={
          <div className="flex gap-1">
            <Button variant="ghost" className="!px-2 !py-1" onClick={() => void c.importServerHistory()} title="Copy sessions stored by the website backend into this browser">
              Import from server
            </Button>
            <Button variant="ghost" className="!px-2 !py-1" onClick={() => c.addExampleSession()}>+ Example</Button>
            <Button variant="ghost" className="!px-2 !py-1" onClick={() => downloadCsv(sessions)} disabled={!sessions.some((s) => s.laps.length)}>
              Export all
            </Button>
          </div>
        }
      >
        {sessions.length === 0 ? (
          <p className="py-6 text-center text-sm text-mute">No saved sessions. Sessions are stored in this browser.</p>
        ) : (
          <ul className="-mx-2 max-h-[70vh] space-y-1 overflow-auto">
            {sessions.map((s) => {
              const st = computeStats(s.laps);
              const active = selected?.id === s.id;
              return (
                <li key={s.id}>
                  <button
                    onClick={() => setSelectedId(s.id)}
                    className={`w-full rounded px-3 py-2.5 text-left transition-colors ${active ? 'bg-raise ring-1 ring-red/60' : 'hover:bg-raise/60'}`}
                  >
                    <div className="flex items-center gap-2">
                      <span className="flex-1 truncate font-medium">{s.name}</span>
                      <SourceBadge source={s.source} />
                    </div>
                    <div className="mt-1 flex justify-between text-xs text-mute">
                      <span>
                        {new Date(s.createdAt).toLocaleString()} {s.driver && `· ${s.driver}`}
                      </span>
                      <span className="tabular">
                        {st.count} laps · {formatLapTime(st.best?.us)}
                      </span>
                    </div>
                    {s.id === live?.id && <div className="mt-1 font-display text-[0.7rem] tracking-wider text-green uppercase">On live board</div>}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>

      {selected && stats && (
        <div className="flex min-w-0 flex-col gap-4">
          <Panel
            title={
              <span className="flex items-center gap-2">
                {selected.name} <SourceBadge source={selected.source} />
              </span>
            }
            right={
              <div className="flex gap-2">
                <Button onClick={() => downloadCsv([selected])} disabled={selected.laps.length === 0}>Export CSV</Button>
                <Button variant="danger" onClick={() => setConfirmDelete(selected.id)}>Delete</Button>
              </div>
            }
          >
            <div className="grid grid-cols-2 gap-5 sm:grid-cols-5">
              <Stat label="Laps" value={stats.count} />
              <Stat label="Best" value={formatLapTime(stats.best?.us)} tone="green" />
              <Stat label="Average" value={formatLapTime(stats.averageUs)} />
              <Stat
                label="Status"
                value={<span className="font-display text-xl uppercase">{selected.finish ? 'finished' : selected.status}</span>}
                sub={selected.finish ? `total ${formatLapTime(selected.finish.us)}` : undefined}
              />
              <Stat label="Firmware" value={<span className="text-base">{selected.fw ?? '—'}</span>} sub={selected.driver || undefined} />
            </div>
            {selected.notes.length > 0 && (
              <ul className="mt-4 space-y-1 border-t border-line pt-3 text-xs text-mute">
                {selected.notes.map((n, i) => <li key={i}>{n}</li>)}
              </ul>
            )}
          </Panel>
          <RaceStandings history={history} selected={selected} />
          <Panel title="Lap times">
            <LapChart laps={selected.laps} />
          </Panel>
          <Panel title="Laps">
            <LapTable laps={selected.laps} maxHeight="32rem" />
          </Panel>
        </div>
      )}

      <Modal open={!!toDelete} title="Delete session?" onClose={() => setConfirmDelete(null)}>
        <p className="text-sm text-soft">
          “{toDelete?.name}” and its {toDelete?.laps.length} laps will be permanently removed from this browser. Export it first if you need it.
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setConfirmDelete(null)}>Cancel</Button>
          <Button variant="primary" onClick={() => { if (toDelete) c.deleteSession(toDelete.id); setConfirmDelete(null); setSelectedId(null); }}>
            Delete
          </Button>
        </div>
      </Modal>
    </div>
  );
}
