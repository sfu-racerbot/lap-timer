import { useState } from 'react';
import { Header, type ViewName } from './components/Header';
import { Toasts } from './components/ui';
import { webSerialSupported } from './transport/webSerial';
import { DiagnosticsView } from './views/DiagnosticsView';
import { HistoryView } from './views/HistoryView';
import { SettingsView } from './views/SettingsView';
import { TimingView } from './views/TimingView';

export function App() {
  const [view, setView] = useState<ViewName>('timing');
  return (
    <div className="min-h-screen">
      <Header view={view} onView={setView} />
      <main className="mx-auto max-w-[1500px] px-4 py-5 sm:px-6">
        {!webSerialSupported() && (
          <div className="mb-4 rounded border border-amber/50 bg-amber/10 px-4 py-2.5 text-sm text-soft">
            This browser has no Web Serial support, so the Arduino cannot be connected. Use Chrome or Edge on a desktop. Simulation and history still work.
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
