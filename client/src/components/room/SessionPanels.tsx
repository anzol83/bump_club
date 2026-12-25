import { Crown, LogOut, RotateCcw, WifiOff } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '../Button';
import { ShapeIcon } from '../ShapeIcon';
import { useCountdown } from '../../hooks/useCountdown';
import { leaveRoom, requestRematch } from '../../services/roomStore';
import { pts, signed, SESSION_TIE_BREAK } from '../../game/scoring';
import type { PublicPlayer, RoomState, Standing } from '../../types/protocol';

function fmt(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const ORDINAL = ['1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th'];

/** Shared sheet: bottom sheet on phones, centred card on larger screens. */
function Sheet({ labelledBy, children, wide = false, testId }: { labelledBy: string; children: ReactNode; wide?: boolean; testId: string }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => ref.current?.querySelector<HTMLElement>('h2')?.focus(), []);
  return (
    <div className="absolute inset-0 z-30 flex items-end justify-center bg-bg/85 animate-fade sm:items-center sm:p-6">
      <section
        ref={ref}
        role="dialog"
        aria-modal="false"
        aria-labelledby={labelledBy}
        data-testid={testId}
        className={`max-h-[calc(100dvh-3.5rem)] w-full overflow-y-auto border-t border-line bg-surface px-5 pt-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] animate-rise sm:max-h-[calc(100dvh-3rem)] sm:rounded-2xl sm:border sm:px-7 sm:pt-6 ${wide ? 'sm:max-w-3xl' : 'sm:max-w-xl'}`}
      >
        {children}
      </section>
    </div>
  );
}

function Who({ p, you, size = 16 }: { p: { name: string; shape: Standing['shape']; color: string }; you: boolean; size?: number }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <ShapeIcon shape={p.shape} color={p.color} size={size} />
      <span className="truncate font-semibold">{p.name}</span>
      {you && <span className="shrink-0 text-[11px] font-bold tracking-[0.1em] text-accent">YOU</span>}
    </span>
  );
}

// ---------------------------------------------------------------------------------------------

/** Between rounds: what just happened, the running totals, and the countdown to the next round. */
export function RoundResultsPanel({ room, playerId }: { room: RoomState; playerId: string }) {
  const s = room.session;
  const last = s.lastRound;
  const secs = useCountdown(s.nextRoundAt);
  if (!last) return null;
  const byId = new Map(s.standings.map((r) => [r.id, r]));
  const winner = last.winnerId ? byId.get(last.winnerId) : null;
  const mine = last.lines.find((l) => l.id === playerId);
  const isLast = last.round >= s.rounds;

  return (
    <Sheet labelledBy="round-title" testId="round-results">
      <div className="flex items-baseline justify-between gap-4">
        <h2 id="round-title" tabIndex={-1} className="font-mono text-sm font-bold tracking-[0.14em] text-muted focus:outline-none">
          ROUND {last.round} / {s.rounds}
        </h2>
        <p className="font-mono text-sm font-bold tabular" aria-live="polite" data-testid="next-round">
          {isLast ? 'Final results next' : secs === null ? '' : secs > 0 ? <>Next round in <span className="text-accent">{secs}</span></> : 'Starting…'}
        </p>
      </div>
      <p className="mt-2 text-3xl font-black tracking-tight sm:text-4xl">
        {winner ? (last.winnerId === playerId ? 'You win the round' : `${winner.name} wins the round`) : 'No winner this round'}
      </p>
      {mine ? (
        <p className="mt-1 text-sm text-muted" data-testid="my-round">
          You: {ORDINAL[mine.placement - 1]} · <span className="font-bold text-ink">{signed(mine.points)}</span> this round · <span className="font-bold text-accent">{pts(mine.sessionPoints)}</span> total
        </p>
      ) : (
        <p className="mt-1 text-sm text-muted" data-testid="my-round">
          You watched this round{isLast ? '' : ' · you play the next one'}.
        </p>
      )}

      <table className="mt-5 w-full text-left text-xs sm:text-sm" data-testid="round-table">
        <caption className="sr-only">Round {last.round} results</caption>
        <thead>
          <tr className="text-[11px] tracking-[0.1em] text-muted uppercase">
            <th scope="col" className="w-9 pb-2 font-semibold">#</th>
            <th scope="col" className="pb-2 font-semibold">Player</th>
            <th scope="col" className="pb-2 text-right font-semibold" title="Placement points: 1st +3, 2nd +2">
              Place
            </th>
            <th scope="col" className="pb-2 text-right font-semibold" title="Knockouts: +1 each">
              KOs
            </th>
            <th scope="col" className="pb-2 text-right font-semibold">Round</th>
            <th scope="col" className="pb-2 pl-3 text-right font-semibold">Total</th>
          </tr>
        </thead>
        <tbody className="tabular">
          {last.lines.map((l) => {
            const p = byId.get(l.id);
            if (!p) return null;
            return (
              <tr key={l.id} data-testid="round-row" data-player={p.name} className={`border-t border-line/60 ${l.id === playerId ? 'bg-surface-2 text-ink' : 'text-ink/85'}`}>
                <td className={`py-2 font-mono ${l.placement === 1 ? 'text-accent' : 'text-muted'}`}>{ORDINAL[l.placement - 1]}</td>
                <td className="max-w-0 py-2 pr-2">
                  <Who p={p} you={false} size={14} />
                </td>
                <td className="py-2 text-right font-mono" data-stat="placement">{signed(l.placementPoints)}</td>
                <td className="py-2 text-right font-mono" data-stat="kos">{signed(l.knockouts)}</td>
                <td className="py-2 text-right font-mono font-bold" data-stat="round">{signed(l.points)}</td>
                <td className="py-2 pl-3 text-right font-mono font-black text-accent" data-stat="total">{l.sessionPoints}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mt-3 text-xs text-muted">1st +3 · 2nd +2 · each knockout +1</p>
    </Sheet>
  );
}

// ---------------------------------------------------------------------------------------------

/** Fewer than two players online between rounds. Seats (and scores) are held; it resumes by itself. */
export function PausedPanel({ room, playerId }: { room: RoomState; playerId: string }) {
  const away = room.players.filter((p) => !p.connected);
  return (
    <Sheet labelledBy="paused-title" testId="paused">
      <h2 id="paused-title" tabIndex={-1} className="text-2xl font-black tracking-tight focus:outline-none">
        Paused
      </h2>
      <p className="mt-1 text-sm text-muted">
        Waiting for a second player. Round {room.session.round + 1} of {room.session.rounds} starts as soon as someone is back.
      </p>
      {away.length > 0 && (
        <ul className="mt-4 divide-y divide-line/60 border-y border-line/60">
          {away.map((p) => (
            <AwayRow key={p.id} p={p} you={p.id === playerId} />
          ))}
        </ul>
      )}
      <LeaveRow />
    </Sheet>
  );
}

function AwayRow({ p, you }: { p: PublicPlayer; you: boolean }) {
  const secs = useCountdown(p.seatExpiresAt);
  return (
    <li className="flex items-center justify-between gap-3 py-2.5 text-sm">
      <span className="flex min-w-0 items-center gap-2">
        <WifiOff size={14} className="shrink-0 text-muted" aria-hidden="true" />
        <Who p={p} you={you} />
      </span>
      <span className="shrink-0 font-mono text-xs text-muted tabular">seat held {secs !== null ? fmt(secs * 1000) : ''}</span>
    </li>
  );
}

function LeaveRow() {
  const navigate = useNavigate();
  return (
    <div className="mt-5 flex justify-end">
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          leaveRoom();
          navigate('/');
        }}
      >
        <LogOut size={14} /> Leave
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------

/** End of the session: overall winner and the full leaderboard (all numbers from the server). */
export function FinalResultsPanel({ room, playerId }: { room: RoomState; playerId: string }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rows = room.session.standings;
  const top = rows[0];
  const isHost = room.hostId === playerId;
  const played = room.session.round;
  const short = played < room.session.rounds;

  return (
    <Sheet labelledBy="final-title" wide testId="final-results">
      <p className="font-mono text-sm font-bold tracking-[0.14em] text-muted">
        SESSION OVER · {played} {played === 1 ? 'ROUND' : 'ROUNDS'}
        {short ? ` OF ${room.session.rounds}` : ''}
      </p>
      {top && (
        <div className="mt-3 flex items-center gap-4">
          <ShapeIcon shape={top.shape} color={top.color} size={52} />
          <div className="min-w-0">
            <h2 id="final-title" tabIndex={-1} className="text-3xl leading-tight font-black tracking-tight break-words focus:outline-none sm:text-5xl" data-testid="session-winner">
              {top.id === playerId ? 'You win the session' : `${top.name} wins`}
            </h2>
            <p className="mt-1 text-sm text-muted">
              <span className="font-bold text-accent">{pts(top.points)}</span> · {top.firsts} round {top.firsts === 1 ? 'win' : 'wins'} · {top.knockouts} {top.knockouts === 1 ? 'knockout' : 'knockouts'}
            </p>
          </div>
        </div>
      )}
      {short && <p className="mt-3 text-sm text-muted">Ended early: not enough players left to keep going.</p>}
      {!rows.some((r) => r.id === playerId) && (
        <p className="mt-3 text-sm text-muted" data-testid="joined-late-note">
          You joined after this session's last round started, so you're not on its leaderboard. You'll play in the next session.
        </p>
      )}

      {/* Wide screens: table */}
      <div className="mt-6 hidden overflow-x-auto sm:block" data-layout="table">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Final session leaderboard</caption>
          <thead>
            <tr className="text-[11px] tracking-[0.1em] text-muted uppercase">
              <th scope="col" className="pb-2 font-semibold">#</th>
              <th scope="col" className="pb-2 font-semibold">Player</th>
              <th scope="col" className="pb-2 text-right font-semibold">Total</th>
              <th scope="col" className="pb-2 text-right font-semibold" title="Points from 1st and 2nd places">Place pts</th>
              <th scope="col" className="pb-2 text-right font-semibold" title="Knockouts (1 point each)">KOs</th>
              <th scope="col" className="pb-2 text-right font-semibold">1st</th>
              <th scope="col" className="pb-2 text-right font-semibold">2nd</th>
              <th scope="col" className="pb-2 text-right font-semibold">Rounds</th>
              <th scope="col" className="pb-2 text-right font-semibold" title="Dash hits landed">Hits</th>
              <th scope="col" className="pb-2 text-right font-semibold">Dashes</th>
            </tr>
          </thead>
          <tbody className="tabular">
            {rows.map((r) => (
              <tr key={r.id} data-testid="final-row" data-player={r.name} className={`border-t border-line/60 ${r.left ? 'text-muted' : r.id === playerId ? 'text-ink' : 'text-ink/85'}`}>
                <td className={`py-2.5 pr-2 font-mono ${r.rank === 1 ? 'text-accent' : 'text-muted'}`}>{r.rank}</td>
                <td className="min-w-36 py-2.5 pr-2">
                  <span className="flex min-w-0 items-center gap-2">
                    <Who p={r} you={r.id === playerId} />
                    {r.rank === 1 && <Crown size={14} className="shrink-0 text-accent" aria-label="Session winner" />}
                    {r.left && <span className="shrink-0 text-[11px] font-bold tracking-[0.1em] text-muted">LEFT</span>}
                  </span>
                </td>
                <td className="py-2.5 text-right font-mono text-base font-black text-accent" data-stat="points">{r.points}</td>
                <td className="py-2.5 text-right font-mono" data-stat="placementPoints">{r.placementPoints}</td>
                <td className="py-2.5 text-right font-mono" data-stat="knockouts">{r.knockouts}</td>
                <td className="py-2.5 text-right font-mono" data-stat="firsts">{r.firsts}</td>
                <td className="py-2.5 text-right font-mono" data-stat="seconds">{r.seconds}</td>
                <td className="py-2.5 text-right font-mono text-muted" data-stat="rounds">{r.roundsPlayed}</td>
                <td className="py-2.5 text-right font-mono text-muted" data-stat="hits">{r.hitsLanded}</td>
                <td className="py-2.5 text-right font-mono text-muted" data-stat="dashes">{r.dashes}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Phones: one row per player, the essentials first */}
      <ol className="mt-5 divide-y divide-line/60 border-y border-line/60 sm:hidden" data-layout="cards" aria-label="Final session leaderboard">
        {rows.map((r) => (
          <li key={r.id} data-testid="final-card" data-player={r.name} className={`py-3 ${r.left ? 'text-muted' : ''}`}>
            <div className="flex items-center gap-3">
              <span className={`w-5 shrink-0 font-mono text-sm ${r.rank === 1 ? 'text-accent' : 'text-muted'}`}>{r.rank}</span>
              <div className="min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-2">
                  <Who p={r} you={r.id === playerId} />
                  {r.rank === 1 && <Crown size={14} className="shrink-0 text-accent" aria-label="Session winner" />}
                  {r.left && <span className="shrink-0 text-[11px] font-bold tracking-[0.1em]">LEFT</span>}
                </span>
              </div>
              <span className="shrink-0 font-mono text-lg font-black text-accent" data-stat="points">
                {r.points}
              </span>
            </div>
            <p className="mt-1 pl-8 font-mono text-xs text-muted tabular">
              <span data-stat="placementPoints">{r.placementPoints}</span> place pts · <span data-stat="knockouts">{r.knockouts}</span> KOs · <span data-stat="firsts">{r.firsts}</span>× 1st · <span data-stat="seconds">{r.seconds}</span>× 2nd · <span data-stat="rounds">{r.roundsPlayed}</span> rounds
            </p>
          </li>
        ))}
      </ol>
      <p className="mt-3 text-xs text-muted">{SESSION_TIE_BREAK}</p>

      {error && <p className="mt-3 text-sm text-danger">{error}</p>}
      <div className="mt-6 flex flex-col gap-2 sm:flex-row-reverse">
        {isHost ? (
          <Button
            size="lg"
            className="flex-1"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              const r = await requestRematch();
              setBusy(false);
              if (!r.ok) setError(r.error ?? 'Could not start a new session');
            }}
          >
            <RotateCcw size={18} /> New session
          </Button>
        ) : (
          <Button size="lg" className="flex-1" disabled>
            Waiting for the host…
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
    </Sheet>
  );
}
