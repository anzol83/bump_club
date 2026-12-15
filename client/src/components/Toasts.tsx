import { useToasts } from '../services/toasts';

/** Notification stack. Position comes from the parent so the HUD and the lobby can place it differently. */
export function Toasts({ style, className = '' }: { style?: React.CSSProperties; className?: string }) {
  const toasts = useToasts();
  return (
    <div className={`pointer-events-none z-40 flex flex-col items-center gap-1.5 px-4 ${className}`} style={style} aria-live="polite" data-testid="toasts">
      {toasts.map((t) => (
        <p
          key={t.id}
          className={`animate-pop rounded-md px-3 py-1.5 text-xs font-bold shadow-lg sm:text-sm ${
            t.kind === 'warn' ? 'bg-danger text-bg' : t.kind === 'point' ? 'bg-accent text-bg' : t.kind === 'ko' ? 'bg-surface-2 text-ink' : 'bg-surface-2 text-muted'
          }`}
        >
          {t.text}
        </p>
      ))}
    </div>
  );
}
