import { useState } from 'react';
import { Header, type ViewName } from './components/Header';
import { Toasts } from './components/ui';
import { useSnapshot } from './store/useController';
import { webSerialSupported } from './transport/webSerial';
import { DiagnosticsView } from './views/DiagnosticsView';
import { HistoryView } from './views/HistoryView';
import { SettingsView } from './views/SettingsView';
import { TimingView } from './views/TimingView';

export function App() {
  const [view, setView] = useState<ViewName>('timing');
  const { ble } = useSnapshot();
  const usb = webSerialSupported();
  return (
    <div className="min-h-screen">
      <Header view={view} onView={setView} />
      <main className="mx-auto max-w-[1500px] px-4 py-5 sm:px-6">
        {(!usb || !ble.support.ok) && (
          <div className="mb-4 rounded border border-amber/50 bg-amber/10 px-4 py-2.5 text-sm text-soft" role="status">
            {!usb && !ble.support.ok ? (
              <>
                <b className="text-text">This browser cannot connect to the timer.</b> {ble.support.message} USB (Web Serial) also needs Chrome or Edge on a
                computer. Simulation and saved history still work.
              </>
            ) : !ble.support.ok ? (
              <>
                <b className="text-text">Bluetooth unavailable:</b> {ble.support.message} Connect USB still works.
              </>
            ) : (
              <>
                USB is not available in this browser (Web Serial needs Chrome or Edge on a computer). <b className="text-text">Connect Bluetooth</b> works
                with the ESP32 timer; the UNO needs USB.
              </>
            )}
          </div>
        )}
        {view === 'timing' && <TimingView />}
        {view === 'diagnostics' && <DiagnosticsView />}
        {view === 'history' && <HistoryView />}
        {view === 'settings' && <SettingsView />}
      </main>
      <Toasts />
    </div>
  );
}
