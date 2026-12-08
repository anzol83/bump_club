import { LogOut, RotateCcw, Trophy } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '../Button';
import { ShapeIcon } from '../ShapeIcon';
import { leaveRoom, requestRematch } from '../../services/roomStore';
import type { MatchResults, RoomState } from '../../types/protocol';

function fmt(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function ResultsPanel({ results, room, playerId }: { results: MatchResults; room: RoomState; playerId: string }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const isHost = room.hostId === playerId;
  const winner = results.stats.find((s) => s.id === results.winnerId) ?? null;
  const iWon = results.winnerId === playerId;

  useEffect(() => heading.current?.focus(), []);

  return (
    <div className="absolute inset-0 z-30 flex items-end justify-center overflow-y-auto bg-bg/70 p-0 backdrop-blur-[3px] animate-fade sm:items-center sm:p-6">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="results-title"
        className="w-full max-w-lg rounded-t-3xl border border-line bg-surface p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] shadow-2xl animate-rise sm:rounded-3xl sm:p-8"
      >
        <p className="flex items-center gap-2 text-xs font-semibold tracking-[0.16em] text-muted uppercase">
          <Trophy size={14} className="text-accent" aria-hidden="true" /> {results.mode === 'duel' ? '1v1 · ' : ''}Match over · {fmt(results.durationMs)}
        </p>
        <h2 id="results-title" ref={heading} tabIndex={-1} className="mt-3 flex items-center gap-3 text-4xl font-black tracking-tight focus:outline-none">
          {winner ? (
            <>
              <ShapeIcon shape={winner.shape} color={winner.color} size={44} />
              <span className="min-w-0 truncate">{iWon ? 'You win!' : `${winner.name} wins`}</span>
            </>
          ) : (
            'Nobody survived'
          )}
        </h2>
        {iWon && <p className="mt-2 font-bold tracking-[0.04em] text-accent">{results.mode === 'duel' ? 'Duel won. Bumped clean out.' : 'Last one standing. Bumped them all.'}</p>}

        <div className="mt-6 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Match statistics</caption>
            <thead>
              <tr className="text-[10px] tracking-[0.14em] text-muted uppercase">
                <th scope="col" className="pb-2 font-semibold">#</th>
                <th scope="col" className="pb-2 font-semibold">Player</th>
                <th scope="col" className="pb-2 text-right font-semibold" title="Knockouts">KOs</th>
                <th scope="col" className="pb-2 text-right font-semibold" title="Dash hits landed">Hits</th>
                <th scope="col" className="pb-2 text-right font-semibold">Dashes</th>
                <th scope="col" className="pb-2 text-right font-semibold">Time</th>
              </tr>
            </thead>
            <tbody className="tabular">
              {results.stats.map((s) => (
                <tr key={s.id} className={`border-t border-line/60 ${s.id === playerId ? 'text-ink' : 'text-ink/85'}`}>
                  <td className={`py-2.5 pr-2 font-mono ${s.placement === 1 ? 'text-accent' : 'text-muted'}`}>{s.placement}</td>
                  <td className="py-2.5 pr-2">
                    <span className="flex min-w-0 items-center gap-2">
                      <ShapeIcon shape={s.shape} color={s.color} size={18} />
                      <span className="truncate font-semibold">{s.name}</span>
                      {s.id === playerId && <span className="text-[10px] font-semibold tracking-[0.1em] text-accent">YOU</span>}
                    </span>
                  </td>
                  <td className="py-2.5 text-right font-mono">{s.knockouts}</td>
                  <td className="py-2.5 text-right font-mono">{s.hitsLanded}</td>
                  <td className="py-2.5 text-right font-mono">{s.dashes}</td>
                  <td className="py-2.5 text-right font-mono text-muted">{fmt(s.survivedMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {error && <p className="mt-4 text-sm text-danger">{error}</p>}
        <div className="mt-7 flex flex-col gap-2 sm:flex-row-reverse">
          {isHost ? (
            <Button
              size="lg"
              className="flex-1"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                const r = await requestRematch();
                setBusy(false);
                if (!r.ok) setError(r.error ?? 'Could not restart');
              }}
            >
              <RotateCcw size={18} /> Play again
            </Button>
          ) : (
            <Button size="lg" className="flex-1" disabled>
              Waiting for host…
            </Button>
          )}
          <Button
            size="lg"
            variant="secondary"
            onClick={() => {
              leaveRoom();
              navigate('/');
            }}
          >
            <LogOut size={16} /> Leave
          </Button>
        </div>
      </section>
    </div>
  );
}
