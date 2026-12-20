import { useEffect, useRef, type ReactNode } from 'react';
import { useController, useSnapshot } from '../store/useController';

export function Panel({ title, right, children, className = '' }: { title?: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-md border border-line bg-panel ${className}`}>
      {(title || right) && (
        <header className="flex items-center justify-between gap-3 border-b border-line px-4 py-2.5">
          <h2 className="label">{title}</h2>
          {right}
        </header>
      )}
      <div className="p-4">{children}</div>
    </section>
  );
}

type Tone = 'green' | 'red' | 'amber' | 'mute' | 'white';
const TONE: Record<Tone, string> = {
  green: 'bg-green',
  red: 'bg-red',
  amber: 'bg-amber',
  mute: 'bg-mute/50',
  white: 'bg-text',
};

export function Pill({ label, value, tone, pulse }: { label: string; value: string; tone: Tone; pulse?: boolean }) {
  return (
    <div className="flex items-center gap-2 rounded border border-line bg-raise px-2.5 py-1.5" role="status" aria-label={`${label}: ${value}`}>
      <span className={`h-2 w-2 shrink-0 rounded-full ${TONE[tone]} ${pulse ? 'animate-pulse' : ''}`} />
      <span className="label !text-[0.65rem]">{label}</span>
      <span className="font-display text-sm font-semibold uppercase tracking-wider text-text">{value}</span>
    </div>
  );
}

type Variant = 'primary' | 'secondary' | 'danger' | 'ghost' | 'go';
const VARIANT: Record<Variant, string> = {
  primary: 'bg-red text-white hover:bg-red/85',
  go: 'bg-green text-ink hover:bg-green/85',
  secondary: 'border border-line bg-raise text-text hover:border-mute',
  danger: 'border border-red/60 text-red hover:bg-red/10',
  ghost: 'text-soft hover:text-text hover:bg-raise',
};

export function Button({
  variant = 'secondary',
  className = '',
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant }) {
  return (
    <button
      type="button"
      {...props}
      className={`inline-flex items-center justify-center gap-2 rounded px-3.5 py-2 font-display text-sm font-semibold uppercase tracking-wider transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${VARIANT[variant]} ${className}`}
    />
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="label mb-1.5 block">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-mute">{hint}</span>}
    </label>
  );
}

export const inputClass =
  'w-full rounded border border-line bg-ink px-3 py-2 text-sm text-text placeholder:text-mute/70 focus:border-red focus:outline-none disabled:opacity-50';

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'green' | 'red' }) {
  const color = tone === 'green' ? 'text-green' : tone === 'red' ? 'text-red' : 'text-text';
  return (
    <div className="min-w-0">
      <div className="label">{label}</div>
      <div className={`tabular mt-1 truncate text-2xl font-medium ${color}`}>{value}</div>
      {sub && <div className="mt-0.5 text-xs text-mute">{sub}</div>}
    </div>
  );
}

export function Modal({ open, title, children, onClose }: { open: boolean; title: string; children: ReactNode; onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      className="m-auto w-[min(92vw,30rem)] rounded-md border border-line bg-panel p-0 text-text backdrop:bg-black/70"
    >
      <div className="border-b border-line px-5 py-3">
        <h2 className="font-display text-lg font-semibold uppercase tracking-wider">{title}</h2>
      </div>
      <div className="px-5 py-4">{children}</div>
    </dialog>
  );
}

export function Toasts() {
  const { toasts } = useSnapshot();
  const c = useController();
  return (
    <div className="fixed right-4 bottom-4 z-50 flex w-[min(92vw,26rem)] flex-col gap-2" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`flex items-start gap-3 rounded border bg-raise px-4 py-3 text-sm shadow-lg ${
            t.kind === 'error' ? 'border-red/70' : t.kind === 'success' ? 'border-green/60' : 'border-line'
          }`}
        >
          <span className="flex-1">{t.text}</span>
          <button className="text-mute hover:text-text" onClick={() => c.dismissToast(t.id)} aria-label="Dismiss">
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}

export function SourceBadge({ source }: { source: 'serial' | 'bluetooth' | 'simulation' | 'remote' }) {
  if (source === 'bluetooth' || source === 'remote') {
    return (
      <span className="rounded border border-line px-1.5 py-0.5 font-display text-[0.7rem] font-semibold uppercase tracking-wider text-soft">
        {source === 'bluetooth' ? 'Bluetooth' : 'Network'}
      </span>
    );
  }
  return source === 'simulation' ? (
    <span className="rounded bg-amber px-1.5 py-0.5 font-display text-[0.7rem] font-bold uppercase tracking-wider text-ink">Sim</span>
  ) : (
    <span className="rounded border border-line px-1.5 py-0.5 font-display text-[0.7rem] font-semibold uppercase tracking-wider text-soft">Arduino</span>
  );
}
