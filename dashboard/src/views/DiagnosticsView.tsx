import { useEffect, useState } from 'react';
import { SimPanel } from '../components/SimPanel';
import { Button, Panel } from '../components/ui';
import { BlePanel } from '../components/BluetoothPanels';
import { sensorPinLabel } from '../components/RacePanels';
import { formatDuration } from '../engine/format';
import { useController, useFrameClock, useSnapshot } from '../store/useController';

function Big({ label, value, tone = 'text-text', sub }: { label: string; value: string | number; tone?: string; sub?: string }) {
  return (
    <div className="rounded border border-line bg-raise p-3">
      <div className="label">{label}</div>
      <div className={`tabular mt-1 text-3xl font-semibold ${tone}`}>{value}</div>
      {sub && <div className="mt-1 text-xs text-mute">{sub}</div>}
    </div>
  );
}

export function DiagnosticsView() {
  const c = useController();
  const { link, log, errors, sim } = useSnapshot();
  const [hideHeartbeat, setHideHeartbeat] = useState(true);
  const connected = link.status === 'connected';
  const perfNow = useFrameClock(connected, 250);

  // Diagnostic mode streams status at 5 Hz while this view is open.
  useEffect(() => {
    if (!connected) return;
    void c.setDiagnostics(true);
    return () => void c.setDiagnostics(false);
  }, [c, connected]);

  const k = link.counters;
  const cfg = link.config;
  const deviceNow = c.engine.clock.deviceNowUs(perfNow);
  const sinceUs = k?.since_us !== undefined && link.countersAtMs !== null ? k.since_us + (perfNow - link.countersAtMs) * 1000 : null;
  const rows = hideHeartbeat ? log.filter((l) => l.kind !== 'hb' && l.kind !== 'status') : log;

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="flex min-w-0 flex-col gap-4">
        {link.blockWarn && (
          <div className="rounded-md border border-red bg-red/10 p-4 text-sm" role="alert">
            <div className="font-display text-base font-bold tracking-wider text-red uppercase">Beam blocked continuously</div>
            <p className="mt-1 text-soft">
              The receiver has reported “no beam” for longer than {cfg ? (cfg.block_warn_ms / 1000).toFixed(1) : '—'} s. A single digital receiver cannot tell
              which of these is the cause — check each: an object in the beam path, emitter misalignment, or the emitter not powered.
              If the beam is visibly on the receiver, the polarity setting may be inverted.
            </p>
          </div>
        )}

        {link.device?.ble === 1 && <BlePanel />}

        <Panel title="Sensor" right={<span className="text-xs text-mute">{connected ? 'diagnostic stream 5 Hz' : 'not connected'}</span>}>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Big label={`Raw pin ${sensorPinLabel(link.device?.board)}`} value={link.raw ?? '—'} sub={link.raw === null ? undefined : link.raw ? 'HIGH' : 'LOW'} />
            <Big
              label="Beam state"
              value={link.beam === null ? '—' : link.beam ? 'BLOCKED' : 'CLEAR'}
              tone={link.beam === null ? 'text-mute' : link.beam ? 'text-red' : 'text-green'}
            />
            <Big label="Polarity" value={cfg ? (cfg.blocked_level ? 'HIGH' : 'LOW') : '—'} sub="pin level = blocked" />
            <Big label="Pull-up" value={cfg ? (cfg.pullup ? 'ON' : 'OFF') : '—'} sub={cfg ? `debounce ${cfg.debounce_us} µs` : undefined} />
          </div>
          <p className="mt-3 text-xs text-mute">
            Alignment: with the beam on the receiver, “Beam state” must read CLEAR; break it by hand and it must read BLOCKED. If it is inverted, change polarity in Settings.
          </p>
        </Panel>

        <Panel
          title="Crossing counters"
          right={
            <Button variant="ghost" className="!px-2 !py-1" onClick={() => void c.clearCounters()} disabled={!connected}>
              Clear counters
            </Button>
          }
        >
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
            <Big label="Detected crossings" value={k?.det ?? '—'} sub="debounced beam breaks" />
            <Big label="Accepted" value={k?.acc ?? '—'} tone="text-green" sub="start + completed laps" />
            <Big label="Rejected (min lap)" value={k?.rej ?? '—'} tone="text-amber" />
            <Big label="Rejected noise" value={k?.noise ?? '—'} tone="text-amber" sub="pulses shorter than debounce" />
            <Big label="Raw edges" value={k?.edges ?? '—'} sub={k?.ovf ? `${k.ovf} buffer overflow(s)` : 'ISR edge count'} />
            <Big label="Since last crossing" value={sinceUs !== null ? `${(sinceUs / 1e6).toFixed(1)} s` : '—'} />
          </div>
        </Panel>

        <Panel
          title="Serial message log"
          right={
            <label className="flex items-center gap-2 text-xs text-mute">
              <input type="checkbox" checked={hideHeartbeat} onChange={(e) => setHideHeartbeat(e.target.checked)} /> hide heartbeat/status
            </label>
          }
        >
          <div className="tabular h-80 overflow-auto rounded border border-line bg-ink p-2 text-[0.72rem] leading-relaxed">
            {rows.length === 0 && <div className="text-mute">No messages yet.</div>}
            {[...rows].reverse().slice(0, 250).map((l) => (
              <div key={l.id} className="flex gap-2 whitespace-pre-wrap break-all">
                <span className="shrink-0 text-mute">{new Date(l.at).toLocaleTimeString()}</span>
                <span className={`w-7 shrink-0 ${l.dir === 'tx' ? 'text-amber' : l.dir === 'rx' ? 'text-green' : 'text-soft'}`}>
                  {l.dir === 'tx' ? '→' : l.dir === 'rx' ? '←' : '•'}
                </span>
                <span className={l.kind === 'invalid' ? 'text-red' : 'text-soft'}>{l.text}</span>
              </div>
            ))}
          </div>
        </Panel>
      </div>

      <div className="flex min-w-0 flex-col gap-4">
        <Panel title="Device">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
            <dt className="text-mute">Connection</dt>
            <dd className="text-right">{link.status}{link.stale ? ' (no data)' : ''}</dd>
            <dt className="text-mute">Port</dt>
            <dd className="truncate text-right" title={link.portLabel}>{link.portLabel || '—'}</dd>
            <dt className="text-mute">Device</dt>
            <dd className="truncate text-right">{link.device?.dev ?? '—'}</dd>
            <dt className="text-mute">Firmware</dt>
            <dd className="tabular text-right">{link.device ? `${link.device.fw} (proto ${link.device.proto})` : '—'}</dd>
            <dt className="text-mute">Boot #</dt>
            <dd className="tabular text-right">{link.device?.boot ?? '—'}</dd>
            <dt className="text-mute">Uptime</dt>
            <dd className="tabular text-right">{connected ? formatDuration(deviceNow) : '—'}</dd>
            <dt className="text-mute">Device state</dt>
            <dd className="text-right">{link.deviceState ?? '—'}</dd>
            <dt className="text-mute">Lines received</dt>
            <dd className="tabular text-right">{link.rx.lines}</dd>
            <dt className="text-mute">Invalid / duplicate</dt>
            <dd className="tabular text-right">{link.rx.parseErrors} / {link.rx.duplicates}</dd>
            <dt className="text-mute">Sequence gaps</dt>
            <dd className="tabular text-right">{link.rx.gaps}</dd>
          </dl>
        </Panel>

        {sim && <SimPanel />}

        <Panel title="Connection errors" right={<span className="text-xs text-mute">{errors.length}</span>}>
          {errors.length === 0 ? (
            <p className="text-sm text-mute">None.</p>
          ) : (
            <ul className="max-h-72 space-y-2 overflow-auto text-xs">
              {[...errors].reverse().map((e) => (
                <li key={e.id} className="border-l-2 border-red/70 pl-2">
                  <div className="text-mute">{new Date(e.at).toLocaleTimeString()}</div>
                  <div className="text-soft">{e.text}</div>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </div>
  );
}
