import { useController, useSnapshot } from '../store/useController';
import { Button, Field, inputClass, Panel } from './ui';

export function SimPanel() {
  const c = useController();
  const { sim, link } = useSnapshot();
  if (!sim) return null;
  const auto = sim.autoLaps;
  return (
    <Panel
      title={<span className="text-amber">Simulation controls</span>}
      right={<span className="font-display text-xs font-bold tracking-wider text-amber uppercase">Not real data</span>}
      className="border-amber/50"
    >
      <div className="grid grid-cols-2 gap-2">
        <Button onClick={() => c.simPass()} disabled={sim.linkDropped}>Vehicle crossing</Button>
        <Button onClick={() => c.simNoise()}>Noise burst</Button>
        <Button variant={sim.obstructed ? 'primary' : 'secondary'} onClick={() => c.simSetObstructed(!sim.obstructed)}>
          {sim.obstructed ? 'Clear beam' : 'Block beam'}
        </Button>
        <Button variant={auto.bounce ? 'primary' : 'secondary'} onClick={() => c.simSetAutoLaps({ bounce: !auto.bounce })} title="Each pass also produces a second block 60 ms later (should be rejected)">
          Bounce {auto.bounce ? 'on' : 'off'}
        </Button>
        {sim.linkDropped ? (
          <Button variant="go" onClick={() => void c.simReconnect()}>Reconnect USB</Button>
        ) : (
          <Button onClick={() => c.simDropLink()}>Drop USB link</Button>
        )}
        <Button onClick={() => c.simResetDevice()}>{sim.booting ? 'Booting…' : 'Reset device'}</Button>
      </div>

      <div className="mt-4 border-t border-line pt-4">
        <div className="mb-3 flex items-center justify-between">
          <span className="label">Continuous laps</span>
          <Button variant={auto.enabled ? 'go' : 'secondary'} className="!py-1" onClick={() => c.simSetAutoLaps({ enabled: !auto.enabled })}>
            {auto.enabled ? 'Running' : 'Off'}
          </Button>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Mean lap (s)">
            <input
              type="number"
              min={1}
              step={0.5}
              className={inputClass}
              value={auto.meanMs / 1000}
              onChange={(e) => c.simSetAutoLaps({ meanMs: Math.max(1000, Number(e.target.value) * 1000 || 1000) })}
            />
          </Field>
          <Field label="Variation ± (s)">
            <input
              type="number"
              min={0}
              step={0.1}
              className={inputClass}
              value={auto.jitterMs / 1000}
              onChange={(e) => c.simSetAutoLaps({ jitterMs: Math.max(0, Number(e.target.value) * 1000 || 0) })}
            />
          </Field>
        </div>
      </div>

      <div className="mt-4 border-t border-line pt-4">
        <Button className="w-full" onClick={() => c.addExampleSession()}>Generate example session</Button>
        <p className="mt-2 text-xs text-mute">
          Runs a simulated device on a fast-forwarded clock through the same parser and engine, then saves the result to History.
          {link.status !== 'connected' && ' Works while disconnected.'}
        </p>
      </div>
    </Panel>
  );
}
