import { useState } from 'react';
import { LapChart } from '../components/LapChart';
import { UnlockPanel } from '../components/BluetoothPanels';
import { LapTable } from '../components/LapTable';
import { SimPanel } from '../components/SimPanel';
import { Button, Field, inputClass, Modal, Panel, Stat } from '../components/ui';
import { downloadCsv } from '../download';
import { formatDelta, formatDuration, formatLapTime } from '../engine/format';
import { isActive } from '../engine/session';
import { describeFormat } from '../race/race';
import { computeStats, driverBestUs } from '../engine/stats';
import { useController, useFrameClock, useSnapshot } from '../store/useController';

export function TimingView() {
  const c = useController();
  const snap = useSnapshot();
  const { session, link, prefs, history, sim, ble } = snap;
  const [confirmReset, setConfirmReset] = useState(false);

  const laps = session?.laps ?? [];
  const stats = computeStats(laps);
  const running = session?.status === 'running' && link.status === 'connected' && !link.stale;
  const perfNow = useFrameClock(running);
  const deviceNow = running ? c.engine.clock.deviceNowUs(perfNow) : null;

  const lastCrossT = stats.last?.t ?? session?.startT ?? null;
  const liveLapUs = deviceNow !== null && lastCrossT !== null ? Math.max(0, deviceNow - lastCrossT) : null;
  const elapsedUs =
    session?.startT == null
      ? null
      : deviceNow !== null
        ? Math.max(0, deviceNow - session.startT)
        : lastCrossT !== null
          ? lastCrossT - session.startT
          : null;
  const pb = session ? driverBestUs(history, session.driver, session.source) : null;

  const connected = link.status === 'connected';
  const deviceBusy = link.deviceState === 'armed' || link.deviceState === 'running';
  const canStart = connected && !!link.device && !deviceBusy && !isActive(session);
  const canStop = isActive(session);
  const active = isActive(session);
  const race = session?.race ?? (active ? undefined : c.raceInfo());
  const measuredBy = link.device?.board?.startsWith('esp32') ? 'ESP32' : 'Arduino';

  const heroLabel = !session
    ? 'No session'
    : session.status === 'armed'
      ? 'Armed — waiting for first crossing'
      : session.status === 'running'
        ? `Lap ${stats.count + 1} in progress`
        : session.status === 'stopped'
          ? session.finish
            ? `Finished — ${session.finish.laps} laps${session.finish.why === 'time' ? ' (time limit)' : ''}`
            : 'Session stopped'
          : 'Session interrupted';

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="flex min-w-0 flex-col gap-4">
        {link.mode === 'bluetooth' && link.status === 'connected' && !ble.authed && <UnlockPanel />}
        {/* Hero */}
        <section className="relative overflow-hidden rounded-md border border-line bg-panel">
          <div className="absolute inset-y-0 left-0 w-1 bg-red" aria-hidden />
          <div className="grid gap-6 p-5 pl-7 md:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-3">
                <span className="label !text-soft">{heroLabel}</span>
                {session?.source === 'simulation' && (
                  <span className="rounded bg-amber px-1.5 py-0.5 font-display text-[0.7rem] font-bold tracking-wider text-ink uppercase">Simulated</span>
                )}
              </div>
              <div
                className={`tabular mt-2 text-[clamp(3.2rem,9vw,7.5rem)] leading-none font-semibold tracking-tight ${
                  running ? 'text-text' : 'text-text/40'
                }`}
                aria-live="off"
              >
                {formatLapTime(running ? liveLapUs : session?.status === 'armed' ? 0 : stats.last?.us ?? null)}
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                {running ? (
                  <span className="rounded border border-line px-2 py-0.5 font-display font-semibold tracking-wider text-mute uppercase">
                    Live · browser estimate
                  </span>
                ) : stats.last ? (
                  <span className="rounded border border-green/40 px-2 py-0.5 font-display font-semibold tracking-wider text-green uppercase">
                    Last lap · {measuredBy} measured
                  </span>
                ) : null}
                {running && <span className="text-mute">Official times appear when the {measuredBy} reports each crossing.</span>}
              </div>
            </div>

            <div className="grid grid-cols-2 content-center gap-x-6 gap-y-5 border-line md:border-l md:pl-6">
              <Stat
                label="Laps"
                value={race?.laps ? `${stats.count} / ${race.laps}` : stats.count}
                sub={race ? describeFormat(race) : undefined}
              />
              <Stat label="Elapsed" value={formatDuration(elapsedUs)} sub={running ? 'estimated' : undefined} />
              <Stat
                label="Last lap"
                value={formatLapTime(stats.last?.us)}
                sub={
                  stats.lastDeltaUs !== null ? (
                    <span className={`tabular ${stats.lastDeltaUs < 0 ? 'text-green' : 'text-red'}`}>
                      {formatDelta(stats.lastDeltaUs)} vs prev best
                    </span>
                  ) : undefined
                }
              />
              <Stat label="Best" value={formatLapTime(stats.best?.us)} tone={stats.best ? 'green' : undefined} sub={stats.best ? `lap ${stats.best.lap}` : undefined} />
              <Stat label="Average" value={formatLapTime(stats.averageUs)} />
              <Stat
                label="Δ to PB"
                value={stats.last && pb !== null ? formatDelta(stats.last.us - pb) : '—'}
                sub={pb !== null ? `driver PB ${formatLapTime(pb)}` : 'set a driver name'}
              />
            </div>
          </div>
        </section>

        <Panel title="Lap times" right={laps.length > 0 && <span className="text-xs text-mute">green = best · dashed = average</span>}>
          <LapChart laps={laps} />
        </Panel>

        {session && session.notes.length > 0 && (
          <Panel title="Session events">
            <ul className="space-y-1 text-sm text-soft">
              {session.notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          </Panel>
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-4">
        <Panel title="Session">
          <div className="grid gap-3">
            <Field label="Session name">
              <input className={inputClass} value={prefs.name} placeholder="e.g. Track day — run 3" onChange={(e) => c.setPrefs({ name: e.target.value })} disabled={isActive(session)} />
            </Field>
            <Field label="Driver / vehicle">
              <input className={inputClass} value={prefs.driver} placeholder="e.g. Racerbot v2 autonomy stack" onChange={(e) => c.setPrefs({ driver: e.target.value })} disabled={isActive(session)} />
            </Field>
            <label className="flex items-center gap-3 pt-1 text-sm">
              <input type="checkbox" checked={prefs.raceMode} disabled={active} onChange={(e) => c.setPrefs({ raceMode: e.target.checked })} />
              Race heat (finish automatically)
            </label>
            {prefs.raceMode && (
              <div className="grid grid-cols-3 gap-2">
                <div className="col-span-3">
                  <Field label="Race name" hint="Heats with the same name and format are ranked together.">
                    <input className={inputClass} value={prefs.raceName} placeholder="e.g. Final" disabled={active} onChange={(e) => c.setPrefs({ raceName: e.target.value })} />
                  </Field>
                </div>
                <Field label="Laps">
                  <input type="number" min={0} max={10000} className={inputClass} value={prefs.raceLaps} disabled={active}
                    onChange={(e) => c.setPrefs({ raceLaps: Math.max(0, Math.min(10000, Math.floor(Number(e.target.value) || 0))) })} />
                </Field>
                <div className="col-span-2">
                  <Field label="Time limit (s)" hint="0 = none; finish on the first lap after it">
                    <input type="number" min={0} max={86400} className={inputClass} value={prefs.raceTimeLimitS} disabled={active}
                      onChange={(e) => c.setPrefs({ raceTimeLimitS: Math.max(0, Math.min(86400, Math.floor(Number(e.target.value) || 0))) })} />
                  </Field>
                </div>
                {!c.raceInfo() && <p className="col-span-3 text-xs text-amber">Set a lap count or a time limit.</p>}
              </div>
            )}
            <div className="grid grid-cols-3 gap-2 pt-1">
              <Button variant="go" onClick={() => void c.startSession()} disabled={!canStart}>Start</Button>
              <Button variant="primary" onClick={() => void c.stopSession()} disabled={!canStop}>Stop</Button>
              <Button variant="danger" onClick={() => setConfirmReset(true)} disabled={!session && !deviceBusy}>Reset</Button>
            </div>
            {!connected && <p className="text-xs text-mute">Connect the timer (USB or network) or start simulation to time a session.</p>}
            {session && (
              <div className="flex items-center justify-between border-t border-line pt-3 text-xs text-mute">
                <span>
                  {session.rejected > 0 ? `${session.rejected} crossing(s) rejected (min lap)` : 'No rejected crossings'}
                </span>
                <Button variant="ghost" className="!px-2 !py-1" onClick={() => downloadCsv([session])} disabled={laps.length === 0}>
                  Export CSV
                </Button>
              </div>
            )}
          </div>
        </Panel>

        {sim && <SimPanel />}

        <Panel title="Lap history" right={<span className="text-xs text-mute">{laps.length} laps</span>}>
          <LapTable laps={laps} />
        </Panel>
      </div>

      <Modal open={confirmReset} title="Reset session?" onClose={() => setConfirmReset(false)}>
        <p className="text-sm text-soft">
          This clears the session on the timer and the live board
          {session ? ` (“${session.name}”, ${laps.length} lap${laps.length === 1 ? '' : 's'})` : ''}.
        </p>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => setConfirmReset(false)}>Cancel</Button>
          {session && laps.length > 0 && (
            <Button onClick={() => { setConfirmReset(false); void c.resetSession(true); }}>Reset, keep in history</Button>
          )}
          <Button variant="primary" onClick={() => { setConfirmReset(false); void c.resetSession(false); }}>
            {session && laps.length > 0 ? 'Reset & discard results' : 'Reset'}
          </Button>
        </div>
      </Modal>
    </div>
  );
}
