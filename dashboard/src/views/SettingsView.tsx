import { useEffect, useState } from 'react';
import { BluetoothSettings } from '../components/BluetoothPanels';
import { sensorPinLabel } from '../components/RacePanels';
import { Button, Field, inputClass, Panel } from '../components/ui';
import type { DeviceConfig } from '../protocol/types';
import { useController, useSnapshot } from '../store/useController';

export function SettingsView() {
  const c = useController();
  const { link } = useSnapshot();
  const [form, setForm] = useState<DeviceConfig | null>(link.config);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (link.config) setForm(link.config);
  }, [link.config]);

  const connected = link.status === 'connected';
  const busy = link.deviceState === 'armed' || link.deviceState === 'running';
  const disabled = !connected || busy || !form || saving;
  const pin = sensorPinLabel(link.device?.board);
  const deviceName = link.device?.board?.startsWith('esp32') ? 'ESP32' : 'Arduino';

  const set = <K extends keyof DeviceConfig>(k: K, v: DeviceConfig[K]) => setForm((f) => (f ? { ...f, [k]: v } : f));
  const num = (k: 'debounce_us' | 'min_lap_ms' | 'block_warn_ms') => (e: React.ChangeEvent<HTMLInputElement>) =>
    set(k, Math.max(0, Math.round(Number(e.target.value) || 0)));

  const valid =
    !!form &&
    form.debounce_us <= 50000 &&
    form.min_lap_ms >= 100 &&
    form.min_lap_ms <= 600000 &&
    form.block_warn_ms >= 100 &&
    form.block_warn_ms <= 60000;

  return (
    <div className="grid max-w-5xl gap-4 lg:grid-cols-2">
      <Panel title={`Sensor configuration (stored on the ${deviceName})`}>
        {!form ? (
          <p className="text-sm text-mute">Connect the timer or start simulation to load its configuration.</p>
        ) : (
          <form
            className="grid gap-4"
            onSubmit={async (e) => {
              e.preventDefault();
              setSaving(true);
              await c.applyConfig(form);
              setSaving(false);
            }}
          >
            <Field label={`Beam blocked when ${pin} reads`} hint="Unverified for the purchased receiver — confirm with the Diagnostics view.">
              <div className="grid grid-cols-2 gap-2">
                {([0, 1] as const).map((lvl) => (
                  <button
                    type="button"
                    key={lvl}
                    disabled={disabled}
                    onClick={() => set('blocked_level', lvl)}
                    className={`rounded border px-3 py-2 font-display text-sm font-semibold tracking-wider uppercase disabled:opacity-50 ${
                      form.blocked_level === lvl ? 'border-red bg-red/15 text-text' : 'border-line text-mute'
                    }`}
                  >
                    {lvl ? 'HIGH (active-high)' : 'LOW (active-low)'}
                  </button>
                ))}
              </div>
            </Field>
            <label className="flex items-center gap-3 text-sm">
              <input type="checkbox" checked={form.pullup} disabled={disabled} onChange={(e) => set('pullup', e.target.checked)} />
              Internal pull-up on {pin} (needed for open-collector outputs)
            </label>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Minimum lap (ms)" hint="100 – 600000">
                <input type="number" className={inputClass} value={form.min_lap_ms} onChange={num('min_lap_ms')} disabled={disabled} />
              </Field>
              <Field label="Debounce (µs)" hint="0 – 50000">
                <input type="number" className={inputClass} value={form.debounce_us} onChange={num('debounce_us')} disabled={disabled} />
              </Field>
              <Field label="Blocked warning (ms)" hint="100 – 60000">
                <input type="number" className={inputClass} value={form.block_warn_ms} onChange={num('block_warn_ms')} disabled={disabled} />
              </Field>
            </div>
            <div className="flex items-center gap-3">
              <Button variant="primary" type="submit" disabled={disabled || !valid}>
                {saving ? 'Saving…' : 'Apply to device'}
              </Button>
              <Button variant="ghost" onClick={() => link.config && setForm(link.config)} disabled={disabled}>
                Revert
              </Button>
            </div>
            {busy && <p className="text-xs text-amber">Stop the session before changing sensor settings.</p>}
            {!valid && <p className="text-xs text-red">One or more values are out of range.</p>}
          </form>
        )}
      </Panel>

      <Panel title="How these settings work">
        <ul className="space-y-3 text-sm text-soft">
          <li>
            <b className="text-text">Debounce</b> — a beam break must last this long to count. The lap timestamp is still the
            <i> leading edge</i> of the break, so debounce adds no timing error. Vehicle body blocks typically last tens of ms.
          </li>
          <li>
            <b className="text-text">Minimum lap</b> — crossings closer than this to the previous accepted crossing are rejected
            (double triggers from wings, wheels or a slow pass). Set it comfortably below your fastest realistic lap.
          </li>
          <li>
            <b className="text-text">Blocked warning</b> — the dashboard warns when the beam stays blocked this long.
          </li>
          <li>Settings are saved on the timer (UNO: EEPROM, ESP32: flash) and survive power cycles. They can only be changed while no session is armed or running.</li>
        </ul>
      </Panel>
      <BluetoothSettings />
    </div>
  );
}
