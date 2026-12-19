import { LOGO_URL, TEAM_NAME } from '../branding';
import { webSerialSupported } from '../transport/webSerial';
import { useController, useSnapshot } from '../store/useController';
import { Button, Pill } from './ui';

export type ViewName = 'timing' | 'diagnostics' | 'history' | 'settings';

const VIEWS: { id: ViewName; label: string }[] = [
  { id: 'timing', label: 'Timing' },
  { id: 'diagnostics', label: 'Diagnostics' },
  { id: 'history', label: 'History' },
  { id: 'settings', label: 'Settings' },
];

export function Header({ view, onView }: { view: ViewName; onView(v: ViewName): void }) {
  const c = useController();
  const { link, session, sim, ble } = useSnapshot();
  const isBle = link.mode === 'bluetooth';

  const linkPill =
    link.status === 'connected'
      ? link.stale
        ? { value: 'No data', tone: 'amber' as const, pulse: true }
        : { value: sim ? 'Simulated' : isBle ? 'Bluetooth' : 'USB', tone: sim ? ('amber' as const) : ('green' as const) }
      : link.status === 'connecting' || ble.reconnecting
        ? { value: ble.reconnecting ? 'Reconnecting' : 'Connecting', tone: 'amber' as const, pulse: true }
        : { value: 'Offline', tone: 'mute' as const };
  const idle = link.status === 'disconnected' && !ble.reconnecting;

  const sensorPill =
    link.status !== 'connected' || link.beam === null
      ? { value: '—', tone: 'mute' as const }
      : link.blockWarn
        ? { value: 'Blocked!', tone: 'red' as const, pulse: true }
        : link.beam
          ? { value: 'Blocked', tone: 'white' as const }
          : { value: 'Clear', tone: 'green' as const };

  const st = session?.status ?? link.deviceState ?? 'idle';
  const sessionTone = st === 'running' ? 'green' : st === 'armed' ? 'amber' : st === 'interrupted' ? 'red' : 'mute';

  return (
    <header className="sticky top-0 z-30 border-b border-line bg-ink/95 backdrop-blur">
      {sim && (
        <div className="sim-hatch py-1 text-center">
          <span className="rounded-sm bg-ink px-3 py-0.5 font-display text-xs font-bold tracking-[0.2em] text-amber uppercase">
            Simulation mode — simulated data, not real measurements
          </span>
        </div>
      )}
      <div className="mx-auto flex max-w-[1500px] flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3 sm:px-6">
        <div className="flex items-center gap-3">
          {LOGO_URL ? (
            <img src={LOGO_URL} alt={TEAM_NAME} className="h-9 w-auto" />
          ) : (
            <span className="h-8 w-1.5 -skew-x-12 bg-red" aria-hidden />
          )}
          <div className="leading-none">
            <div className="font-display text-2xl font-bold tracking-wide uppercase">{TEAM_NAME}</div>
            <div className="label mt-0.5 !text-[0.62rem] !tracking-[0.3em]">Lap timing system</div>
          </div>
        </div>

        <nav className="order-3 flex w-full gap-1 overflow-x-auto lg:order-none lg:w-auto" aria-label="Views">
          {VIEWS.map((v) => (
            <button
              key={v.id}
              onClick={() => onView(v.id)}
              aria-current={view === v.id ? 'page' : undefined}
              className={`border-b-2 px-3 py-1.5 font-display text-sm font-semibold tracking-wider uppercase transition-colors ${
                view === v.id ? 'border-red text-text' : 'border-transparent text-mute hover:text-soft'
              }`}
            >
              {v.label}
            </button>
          ))}
        </nav>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Pill label="Link" {...linkPill} />
          <Pill label="Sensor" {...sensorPill} />
          <Pill label="Session" value={st} tone={sessionTone} pulse={st === 'armed'} />
          {isBle && link.status === 'connected' && (
            <Pill label="Control" value={ble.authed ? 'Unlocked' : 'View only'} tone={ble.authed ? 'green' : 'amber'} />
          )}
          {idle ? (
            <>
              <Button
                variant="primary"
                onClick={() => void c.connectSerial()}
                disabled={!webSerialSupported()}
                title={webSerialSupported() ? 'Choose the timer’s USB serial port (UNO or ESP32)' : 'Web Serial needs Chrome or Edge on a computer'}
              >
                Connect USB
              </Button>
              <Button
                variant="primary"
                onClick={() => void c.connectBluetooth()}
                disabled={!ble.support.ok}
                title={ble.support.ok ? 'Choose the ESP32 timer (RB-LapTimer-…) over Bluetooth' : ble.support.message}
              >
                Connect Bluetooth
              </Button>
              <Button onClick={() => void c.startSimulation()}>Simulation</Button>
            </>
          ) : (
            <Button onClick={() => void c.disconnect()}>{sim ? 'Exit simulation' : ble.reconnecting ? 'Stop reconnecting' : 'Disconnect'}</Button>
          )}
        </div>
      </div>
      <div className="kerb h-[3px] opacity-80" aria-hidden />
    </header>
  );
}
