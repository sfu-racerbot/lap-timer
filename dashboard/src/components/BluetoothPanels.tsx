import { useEffect, useState } from 'react';
import { PASSCODE_MAX, PASSCODE_MIN, passcodeProblem } from '../transport/bleAuth';
import { useController, useSnapshot } from '../store/useController';
import { Button, Field, inputClass, Panel } from './ui';

function Row({ k, v, tone }: { k: string; v: React.ReactNode; tone?: string }) {
  return (
    <div className="flex justify-between gap-3 border-b border-line/60 py-1 text-sm last:border-0">
      <span className="text-mute">{k}</span>
      <span className={`tabular truncate text-right ${tone ?? 'text-text'}`}>{v}</span>
    </div>
  );
}

/**
 * Timing view: shown while connected over Bluetooth without race control.
 * Watching works without it; start/stop/reset/settings need the passcode.
 */
export function UnlockPanel() {
  const c = useController();
  const { ble } = useSnapshot();
  const [pass, setPass] = useState('');
  return (
    <Panel title="Race control locked (Bluetooth)">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await c.unlock(pass)) setPass('');
        }}
      >
        <p className="w-full text-sm text-soft">
          Live timing is shown to anyone connected. To start, stop or reset sessions or change sensor settings over Bluetooth, enter the
          operator passcode set on the timer. It is checked by the ESP32 and is never stored by this page.
        </p>
        <div className="min-w-[14rem] flex-1">
          <Field label="Operator passcode">
            <input
              type="password"
              autoComplete="current-password"
              className={inputClass}
              value={pass}
              maxLength={PASSCODE_MAX}
              onChange={(e) => setPass(e.target.value)}
            />
          </Field>
        </div>
        <Button variant="primary" type="submit" disabled={ble.unlocking || pass.length < PASSCODE_MIN}>
          {ble.unlocking ? 'Unlocking…' : 'Unlock race control'}
        </Button>
      </form>
    </Panel>
  );
}

/** Diagnostics: Bluetooth link of the ESP32 (ble_status) and of this browser. */
export function BlePanel() {
  const c = useController();
  const { link, ble } = useSnapshot();
  const b = link.ble;
  const connected = link.status === 'connected';
  useEffect(() => {
    if (!connected) return;
    void c.requestBleStatus();
    const t = setInterval(() => void c.requestBleStatus(), 5000);
    return () => clearInterval(t);
  }, [c, connected]);

  return (
    <Panel
      title="Bluetooth link (ESP32)"
      right={
        <Button variant="ghost" className="!px-2 !py-1" disabled={!connected} onClick={() => void c.requestBleStatus()}>
          Refresh
        </Button>
      }
    >
      {!b ? (
        <p className="text-sm text-mute">Waiting for ble_status…</p>
      ) : (
        <div className="grid gap-x-6 md:grid-cols-2">
          <div>
            <Row k="Advertised name" v={b.name} />
            <Row k="Address" v={b.addr} />
            <Row k="Client" v={b.conn ? (b.sub ? 'connected, subscribed' : 'connected') : 'none (advertising)'} tone={b.conn ? 'text-green' : 'text-mute'} />
            <Row k="ATT MTU / frame" v={b.conn ? `${b.mtu} / ${Math.max(20, b.mtu - 3)} bytes` : '—'} />
            <Row k="Passcode" v={b.pass_set ? 'set' : 'not set (race control over Bluetooth disabled)'} tone={b.pass_set ? undefined : 'text-amber'} />
            <Row k="Bluetooth client unlocked" v={b.authed ? 'yes' : 'no'} />
            {b.lock_ms > 0 && <Row k="Unlock blocked" v={`${Math.ceil(b.lock_ms / 1000)} s (wrong passcodes)`} tone="text-red" />}
          </div>
          <div>
            <Row k="Connections since boot" v={b.connects} />
            <Row k="Waiting to send" v={`${b.tx_q} bytes`} />
            <Row k="Messages dropped (queue full)" v={b.tx_drop} tone={b.tx_drop ? 'text-amber' : undefined} />
            <Row k="Command frames lost / bad / too long" v={`${b.rx_lost} / ${b.rx_bad} / ${b.rx_big}`} tone={b.rx_lost + b.rx_bad + b.rx_big ? 'text-amber' : undefined} />
            {ble.frames && (
              <Row
                k="This browser: frames in / out / lost"
                v={`${ble.frames.framesRx} / ${ble.frames.framesTx} / ${ble.frames.lostFrames + ble.frames.malformed + ble.frames.oversize}`}
                tone={ble.frames.lostFrames + ble.frames.malformed + ble.frames.oversize ? 'text-amber' : undefined}
              />
            )}
            <Row k="Encryption required" v={b.enc ? 'yes' : 'no'} />
          </div>
        </div>
      )}
      <p className="mt-3 text-xs text-mute">
        Dropped or lost messages are recovered automatically: each message is numbered, and missing laps are requested again from the
        timer’s lap history.
      </p>
    </Panel>
  );
}

/** Settings → Bluetooth: unlock state, and setting the passcode over USB. */
export function BluetoothSettings() {
  const c = useController();
  const { link, ble } = useSnapshot();
  const [pass, setPass] = useState('');
  const [confirm, setConfirm] = useState('');
  const usbEsp32 = link.status === 'connected' && link.mode === 'serial' && link.device?.ble === 1;
  const problem = pass ? passcodeProblem(pass) : null;
  const busy = link.deviceState === 'armed' || link.deviceState === 'running';

  return (
    <Panel title="Bluetooth (ESP32)" className="lg:col-span-2">
      <div className="grid gap-6 md:grid-cols-2">
        <div className="space-y-3 text-sm text-soft">
          <p>
            Click <b className="text-text">Connect Bluetooth</b> and choose the timer named <code>RB-LapTimer-…</code>. No Wi-Fi, server or
            account is involved: the browser talks to the ESP32 directly, and results are kept in this browser.
          </p>
          <p>
            Needs Chrome or Edge on Windows, macOS, ChromeOS or Android, with the page opened over HTTPS (or from localhost). Browsers on
            iPhone and iPad, Firefox and Safari do not support Web Bluetooth; use USB from a computer instead.
          </p>
          <p>
            {!ble.support.ok ? (
              <span className="text-amber">{ble.support.message}</span>
            ) : link.mode === 'bluetooth' ? (
              ble.authed ? (
                <span className="text-green">Connected over Bluetooth; race control unlocked.</span>
              ) : (
                <span className="text-amber">Connected over Bluetooth; race control locked (view only).</span>
              )
            ) : (
              'This browser supports Web Bluetooth.'
            )}
          </p>
          {ble.rememberedKey && (
            <p>
              The unlock is remembered in this tab so the dashboard can unlock again after a reconnect.{' '}
              <Button variant="ghost" className="!px-2 !py-1" onClick={() => c.forgetBleKey()}>
                Forget it
              </Button>
            </p>
          )}
        </div>
        <form
          className="grid gap-3"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await c.setBlePasscode(pass)) {
              setPass('');
              setConfirm('');
            }
          }}
        >
          <div className="label">Race-control passcode (set over USB)</div>
          {!usbEsp32 && <p className="text-sm text-mute">Connect the ESP32 with Connect USB to set or change the passcode.</p>}
          <Field label="New passcode" hint={`${PASSCODE_MIN}–${PASSCODE_MAX} characters; not " or \\. A few random words is a good choice.`}>
            <input type="password" autoComplete="new-password" className={inputClass} value={pass} maxLength={PASSCODE_MAX} disabled={!usbEsp32} onChange={(e) => setPass(e.target.value)} />
          </Field>
          <Field label="Repeat passcode">
            <input type="password" autoComplete="new-password" className={inputClass} value={confirm} maxLength={PASSCODE_MAX} disabled={!usbEsp32} onChange={(e) => setConfirm(e.target.value)} />
          </Field>
          {problem && <p className="text-xs text-red">{problem}</p>}
          {pass && confirm && pass !== confirm && <p className="text-xs text-red">The passcodes do not match.</p>}
          {busy && <p className="text-xs text-amber">Stop the session first.</p>}
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" type="submit" disabled={!usbEsp32 || busy || !!problem || !pass || pass !== confirm}>
              Save passcode on the ESP32
            </Button>
            <Button variant="ghost" disabled={!usbEsp32} onClick={() => void c.clearBlePasscode()}>
              Remove passcode
            </Button>
          </div>
          <p className="text-xs text-mute">
            The ESP32 stores only a salted key derived from the passcode. Without a passcode, Bluetooth clients can watch but not control
            the timer. Share it only with race officials.
          </p>
        </form>
      </div>
    </Panel>
  );
}
