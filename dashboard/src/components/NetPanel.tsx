import { useEffect, useState } from 'react';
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

/** ESP32 Wi-Fi / backend link status. Read over USB only: the timer refuses net_* commands from the network. */
export function NetPanel() {
  const c = useController();
  const { link } = useSnapshot();
  const n = link.net;
  const usb = link.mode === 'serial';
  useEffect(() => {
    if (!usb || link.status !== 'connected') return;
    void c.requestNetStatus();
    const t = setInterval(() => void c.requestNetStatus(), 5000);
    return () => clearInterval(t);
  }, [c, usb, link.status]);

  return (
    <Panel
      title="Network link (ESP32)"
      right={usb ? <Button variant="ghost" className="!px-2 !py-1" onClick={() => void c.requestNetStatus()}>Refresh</Button> : undefined}
    >
      {!usb ? (
        <p className="text-sm text-mute">
          {link.mode === 'remote'
            ? 'Connected through the website backend, so the timer’s Wi-Fi link is working. Wi-Fi details are shown only over USB.'
            : 'Network status is available when the ESP32 is connected over USB.'}
        </p>
      ) : !n ? (
        <p className="text-sm text-mute">Waiting for net_status…</p>
      ) : (
        <div className="grid gap-x-6 md:grid-cols-2">
          <div>
            <Row k="Network" v={n.on ? 'enabled' : 'disabled'} tone={n.on ? 'text-green' : 'text-mute'} />
            <Row k="Wi-Fi" v={n.wifi} tone={n.wifi === 'connected' ? 'text-green' : 'text-amber'} />
            <Row k="SSID / IP" v={`${n.ssid || '—'} · ${n.ip || '—'}`} />
            <Row k="Signal" v={n.wifi === 'connected' ? `${n.rssi} dBm` : '—'} />
            <Row k="Device id" v={n.dev || '—'} />
            <Row k="Secrets" v={`key ${n.key_set ? 'set' : 'missing'} · password ${n.pass_set ? 'set' : 'none'}`} tone={n.key_set ? undefined : 'text-red'} />
          </div>
          <div>
            <Row k="Backend" v={n.url || '—'} />
            <Row k="TLS root CA" v={n.url.startsWith('https') ? (n.tls_ca ? 'built in' : 'missing') : 'n/a (http)'} tone={n.url.startsWith('https') && !n.tls_ca ? 'text-red' : undefined} />
            <Row k="Syncs ok / failed" v={`${n.ok} / ${n.fail}`} />
            <Row k="Unsent events" v={n.pending} tone={n.pending > 0 ? 'text-amber' : undefined} />
            <Row k="Dropped (buffer full)" v={n.dropped} tone={n.dropped > 0 ? 'text-red' : undefined} />
            <Row k="Poll / clock" v={`${n.poll_ms} ms · ${n.time ? 'synced' : 'not synced'}`} />
            {n.err && <Row k="Last error" v={n.err} tone="text-red" />}
          </div>
        </div>
      )}
    </Panel>
  );
}

/** Settings → where the website backend lives, which timer to use, and the operator token. */
export function NetworkSettings() {
  const c = useController();
  const { prefs, remote, link } = useSnapshot();
  const [apiBase, setApiBase] = useState(prefs.apiBase);
  const [timerId, setTimerId] = useState(prefs.timerId);
  const [token, setToken] = useState('');
  const connected = link.status !== 'disconnected';

  return (
    <Panel title="Network timer (website backend)" className="lg:col-span-2">
      <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            c.setPrefs({ apiBase: apiBase.trim() || '/api/v1', timerId: timerId.trim() });
            if (token) c.setRemoteToken(token);
            setToken('');
            void c.refreshTimers();
          }}
        >
          <Field label="API base URL" hint="Same-origin '/api/v1' when the dashboard is served by the backend; otherwise the full https URL.">
            <input className={inputClass} value={apiBase} onChange={(e) => setApiBase(e.target.value)} disabled={connected} />
          </Field>
          <Field label="Timer id" hint="As registered on the backend (npm run add-device).">
            <input className={inputClass} value={timerId} onChange={(e) => setTimerId(e.target.value)} disabled={connected} />
          </Field>
          <Field label={`Access token ${remote.hasToken ? '(set for this tab)' : ''}`} hint="Operator token to start/stop; viewers may not need one. Kept only in this browser tab.">
            <input type="password" autoComplete="off" className={inputClass} value={token} onChange={(e) => setToken(e.target.value)} placeholder={remote.hasToken ? '••••••••' : ''} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" type="submit">Save & list timers</Button>
            {remote.hasToken && <Button variant="ghost" onClick={() => c.setRemoteToken('')}>Forget token</Button>}
            {!connected && <Button onClick={() => void c.connectRemote()}>Connect</Button>}
          </div>
        </form>
        <div>
          <div className="label mb-2">Timers on the backend</div>
          {remote.timersError && <p className="text-sm text-red">{remote.timersError}</p>}
          {!remote.timers ? (
            <p className="text-sm text-mute">Save to load the list.</p>
          ) : remote.timers.length === 0 ? (
            <p className="text-sm text-mute">No timers registered.</p>
          ) : (
            <ul className="space-y-1">
              {remote.timers.map((t) => (
                <li key={t.id} className="flex items-center gap-3 rounded border border-line px-3 py-2 text-sm">
                  <span className={`h-2 w-2 rounded-full ${t.online ? 'bg-green' : 'bg-mute/50'}`} />
                  <span className="flex-1 truncate">{t.id}</span>
                  <span className="text-xs text-mute">{t.online ? (t.state ?? 'online') : 'offline'}</span>
                  <Button
                    variant="ghost"
                    className="!px-2 !py-1"
                    disabled={connected}
                    onClick={() => {
                      setTimerId(t.id);
                      c.setPrefs({ timerId: t.id });
                      void c.connectRemote(t.id);
                    }}
                  >
                    Use
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-3 text-xs text-mute">
            Production hosting on sfuracerbot.ca is not configured yet; see docs/DEPLOYMENT.md. The reference backend runs locally with
            <code className="mx-1">npm start</code> in <code>backend/</code>.
          </p>
        </div>
      </div>
    </Panel>
  );
}
