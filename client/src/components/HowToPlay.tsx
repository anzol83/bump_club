import { Move, Shrink, Trophy, Zap } from 'lucide-react';

const STEPS = [
  { icon: Move, title: 'Move', body: 'WASD or arrow keys. On phones, drag the joystick.' },
  { icon: Zap, title: 'Dash to bump', body: 'Space (or the BUMP button) launches you forward. Hit someone mid-dash to send them flying. 2s cooldown.' },
  { icon: Shrink, title: 'Mind the edge', body: 'Leave the arena and you are out. After 30 seconds the arena starts shrinking.' },
  { icon: Trophy, title: 'Last one standing', body: 'Survive everyone else to win — 1v1 duels or up to 8 players. Rematch in one tap.' },
];

export function HowToPlay({ compact = false }: { compact?: boolean }) {
  return (
    <ol className={`grid gap-3 ${compact ? '' : 'sm:grid-cols-2 lg:grid-cols-4'}`}>
      {STEPS.map(({ icon: Icon, title, body }, i) => (
        <li key={title} className="flex gap-4 rounded-2xl border border-line/70 bg-surface/60 p-5">
          <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-bg text-accent">
            <Icon size={18} aria-hidden="true" />
          </div>
          <div>
            <p className="text-sm font-bold">
              <span className="mr-2 font-mono text-muted tabular">{String(i + 1).padStart(2, '0')}</span>
              {title}
            </p>
            <p className="mt-1 text-sm leading-relaxed text-muted">{body}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}
