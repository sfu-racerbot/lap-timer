import { useEffect, useRef, useState } from 'react';
import type { Lap } from '../engine/session';
import { formatLapTime } from '../engine/format';

/** Lap time per lap: line + points, best lap in green, dashed average. */
export function LapChart({ laps, height = 220 }: { laps: readonly Lap[]; height?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [hover, setHover] = useState<Lap | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(240, e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  if (laps.length === 0) {
    return (
      <div ref={ref} className="grid place-items-center text-sm text-mute" style={{ height }}>
        Lap times appear here after the first completed lap.
      </div>
    );
  }

  const pad = { l: 64, r: 16, t: 14, b: 28 };
  const w = width - pad.l - pad.r;
  const h = height - pad.t - pad.b;
  const times = laps.map((l) => l.us);
  const best = Math.min(...times);
  const avg = times.reduce((a, b) => a + b, 0) / times.length;
  let lo = Math.min(...times);
  let hi = Math.max(...times);
  const span = Math.max(hi - lo, 200_000);
  lo -= span * 0.15;
  hi += span * 0.15;
  const first = laps[0].lap;
  const last = laps[laps.length - 1].lap;
  const x = (lap: number) => pad.l + (last === first ? w / 2 : ((lap - first) / (last - first)) * w);
  const y = (us: number) => pad.t + (1 - (us - lo) / (hi - lo)) * h;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => lo + f * (hi - lo));
  const xStep = Math.max(1, Math.ceil((last - first + 1) / Math.floor(w / 36)));
  const path = laps.map((l, i) => `${i ? 'L' : 'M'}${x(l.lap).toFixed(1)},${y(l.us).toFixed(1)}`).join(' ');

  return (
    <div ref={ref} className="relative">
      <svg width={width} height={height} role="img" aria-label={`Lap times for ${laps.length} laps`}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={pad.l + w} y1={y(t)} y2={y(t)} stroke="var(--color-line)" strokeWidth={1} />
            <text x={pad.l - 8} y={y(t)} dy="0.32em" textAnchor="end" fontSize={11} fill="var(--color-mute)" fontFamily="var(--font-mono)">
              {formatLapTime(t)}
            </text>
          </g>
        ))}
        {laps
          .filter((l) => (l.lap - first) % xStep === 0)
          .map((l) => (
            <text key={l.lap} x={x(l.lap)} y={height - 8} textAnchor="middle" fontSize={11} fill="var(--color-mute)" fontFamily="var(--font-mono)">
              {l.lap}
            </text>
          ))}
        <line x1={pad.l} x2={pad.l + w} y1={y(avg)} y2={y(avg)} stroke="var(--color-soft)" strokeDasharray="4 4" strokeWidth={1} opacity={0.6} />
        <text x={pad.l + w} y={y(avg) - 5} textAnchor="end" fontSize={10} fill="var(--color-soft)" fontFamily="var(--font-display)" letterSpacing="0.1em">
          AVG
        </text>
        <path d={path} fill="none" stroke="var(--color-red)" strokeWidth={2} strokeLinejoin="round" />
        {laps.map((l) => (
          <circle
            key={l.lap}
            cx={x(l.lap)}
            cy={y(l.us)}
            r={l.us === best ? 5.5 : hover?.lap === l.lap ? 5 : 3.5}
            fill={l.us === best ? 'var(--color-green)' : 'var(--color-ink)'}
            stroke={l.us === best ? 'var(--color-green)' : 'var(--color-red)'}
            strokeWidth={2}
          />
        ))}
        {/* invisible hit areas */}
        {laps.map((l) => (
          <rect
            key={`h${l.lap}`}
            x={x(l.lap) - Math.max(6, w / laps.length / 2)}
            y={pad.t}
            width={Math.max(12, w / laps.length)}
            height={h}
            fill="transparent"
            onMouseEnter={() => setHover(l)}
            onMouseLeave={() => setHover(null)}
          />
        ))}
      </svg>
      {hover && (
        <div
          className="pointer-events-none absolute rounded border border-line bg-raise px-2.5 py-1.5 text-xs shadow"
          style={{ left: Math.min(x(hover.lap) + 10, width - 150), top: Math.max(0, y(hover.us) - 44) }}
        >
          <div className="label !text-[0.65rem]">Lap {hover.lap}</div>
          <div className="tabular text-sm">{formatLapTime(hover.us)}</div>
        </div>
      )}
    </div>
  );
}
