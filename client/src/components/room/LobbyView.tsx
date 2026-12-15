import { Check, Copy, Crown, Link2, LogOut, Moon, Share2, WifiOff } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '../Button';
import { LogoMark } from '../Logo';
import { Modal } from '../Modal';
import { ShapeIcon } from '../ShapeIcon';
import { SettingsButton } from '../Settings';
import { Toasts } from '../Toasts';
import { ConnectionBanner } from './ConnectionBanner';
import { configureSession, leaveRoom, setReady, startMatch } from '../../services/roomStore';
import { sfx, unlockAudio } from '../../services/audio';
import { useCountdown } from '../../hooks/useCountdown';
import { SESSION_LENGTHS } from '../../game/scoring';
import type { PublicPlayer, RoomState } from '../../types/protocol';

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for older mobile browsers / non-secure contexts (LAN testing over http).
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

export function LobbyView({ room, playerId }: { room: RoomState; playerId: string }) {
  const navigate = useNavigate();
  const [copied, setCopied] = useState<'link' | 'code' | null>(null);
  const [confirmStart, setConfirmStart] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const me = room.players.find((p) => p.id === playerId);
  const isHost = room.hostId === playerId;
  const present = room.players.filter((p) => p.connected);
  const enough = present.length >= room.minPlayers;
  const notReady = present.filter((p) => !p.ready);
  const inviteUrl = `${window.location.origin}/room/${room.code}`;
  const canShare = typeof navigator.share === 'function';
  const rounds = room.session.rounds;

  async function copy(kind: 'link' | 'code') {
    if (await copyText(kind === 'link' ? inviteUrl : room.code)) {
      setCopied(kind);
      sfx.click();
      setTimeout(() => setCopied((c) => (c === kind ? null : c)), 1800);
    }
  }

  async function start(force: boolean) {
    unlockAudio();
    if (!force && notReady.length) {
      setConfirmStart(true);
      return;
    }
    setStarting(true);
    setError(null);
    const res = await startMatch(force);
    setStarting(false);
    setConfirmStart(false);
    if (!res.ok) setError(res.error ?? 'Could not start');
  }

  async function pickRounds(n: number) {
    if (!isHost || n === rounds) return;
    setError(null);
    sfx.click();
    const res = await configureSession(n);
    if (!res.ok) setError(res.error ?? 'Could not change the length');
  }

  return (
    <div className="flex min-h-dvh flex-col">
      <ConnectionBanner />
      <Toasts className="fixed inset-x-0 bottom-40 sm:bottom-28" />
      <header className="mx-auto flex w-full max-w-3xl items-center justify-between px-5 py-4 sm:px-8">
        <div className="flex items-center gap-2.5 font-extrabold tracking-[0.08em]">
          <LogoMark />
          <span className="text-[15px]">BUMP CLUB</span>
        </div>
        <div className="flex items-center gap-1">
          <SettingsButton />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              leaveRoom();
              navigate('/');
            }}
          >
            <LogOut size={15} /> Leave
          </Button>
        </div>
      </header>

      <main className="mx-auto w-full max-w-3xl flex-1 px-5 pb-44 sm:px-8">
        {/* Room code + invite */}
        <section className="animate-rise" aria-labelledby="room-code-label">
          <p id="room-code-label" className="font-mono text-xs font-bold tracking-[0.16em] text-muted">
            ROOM
          </p>
          <div className="mt-1 flex flex-wrap items-end justify-between gap-4">
            <p className="font-mono text-5xl font-black tracking-[0.16em] text-ink sm:text-6xl" aria-label={`Room code ${room.code.split('').join(' ')}`}>
              {room.code}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => void copy('link')}>
                {copied === 'link' ? <Check size={15} /> : <Link2 size={15} />}
                {copied === 'link' ? 'Link copied' : 'Copy invite link'}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => void copy('code')} aria-label="Copy room code">
                {copied === 'code' ? <Check size={15} /> : <Copy size={15} />}
                {copied === 'code' ? 'Copied' : 'Code'}
              </Button>
              {canShare && (
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label="Share invite"
                  onClick={() => void navigator.share({ title: 'BUMP CLUB', text: `Join my BUMP CLUB room ${room.code}`, url: inviteUrl }).catch(() => {})}
                >
                  <Share2 size={15} />
                </Button>
              )}
            </div>
          </div>
        </section>

        {/* Session length */}
        <section className="mt-9" aria-labelledby="length-label">
          <div className="flex items-baseline justify-between gap-3">
            <h2 id="length-label" className="font-mono text-xs font-bold tracking-[0.16em] text-muted">
              SESSION LENGTH
            </h2>
            {!isHost && <p className="text-xs text-muted">Host picks</p>}
          </div>
          <div role="radiogroup" aria-labelledby="length-label" className="mt-2 grid grid-cols-3 gap-2" data-testid="rounds-picker">
            {SESSION_LENGTHS.map((n) => {
              const on = rounds === n;
              return (
                <button
                  key={n}
                  type="button"
                  role="radio"
                  aria-label={`${n} rounds`}
                  aria-checked={on}
                  aria-disabled={!isHost}
                  disabled={!isHost && !on}
                  onClick={() => void pickRounds(n)}
                  className={`flex h-16 flex-col items-center justify-center rounded-lg border-2 transition-colors ${
                    on ? 'border-accent bg-accent text-bg' : isHost ? 'border-line text-ink hover:border-muted' : 'border-line/50 text-muted/60'
                  } ${!isHost ? 'cursor-default' : ''}`}
                >
                  <span className="font-mono text-2xl leading-none font-black">{n}</span>
                  <span className={`mt-1 text-[11px] font-bold tracking-[0.12em] ${on ? 'text-bg/70' : 'text-muted'}`}>ROUNDS</span>
                </button>
              );
            })}
          </div>
          <p className="mt-3 text-sm text-muted" data-testid="rules-summary">
            Last one standing <span className="font-bold text-ink">+3</span> · second <span className="font-bold text-ink">+2</span> · every knockout{' '}
            <span className="font-bold text-ink">+1</span>. Points add up over all {rounds} rounds.
          </p>
        </section>

        {/* Players */}
        <section className="mt-9" aria-labelledby="players-heading">
          <div className="mb-2 flex items-baseline justify-between">
            <h2 id="players-heading" className="font-mono text-xs font-bold tracking-[0.16em] text-muted">
              PLAYERS
            </h2>
            <p className="font-mono text-sm text-muted tabular" aria-live="polite">
              <span className="text-ink">{room.players.length}</span>/{room.maxPlayers}
            </p>
          </div>
          <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {Array.from({ length: room.maxPlayers }, (_, i) => {
              const p = room.players[i];
              if (!p)
                return (
                  <li key={`empty-${i}`} className="flex h-[84px] items-center justify-center rounded-lg border border-dashed border-line/60 text-xs text-muted/50">
                    open
                  </li>
                );
              return <PlayerTile key={p.id} p={p} mine={p.id === playerId} />;
            })}
          </ul>
        </section>
      </main>

      {/* Sticky action bar */}
      <div className="fixed inset-x-0 bottom-0 border-t border-line/70 bg-bg/95">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-5 py-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:flex-row sm:items-center sm:justify-between sm:px-8">
          <p className="text-sm text-muted" aria-live="polite">
            {!enough
              ? `Need ${room.minPlayers - present.length} more to start — send the link.`
              : isHost
                ? notReady.length
                  ? `${notReady.length} not ready yet.`
                  : 'Everyone is ready.'
                : me?.ready
                  ? 'Ready. Waiting for the host…'
                  : 'Tap ready when you are set.'}
            {error && <span className="ml-2 text-danger">{error}</span>}
          </p>
          {isHost ? (
            <Button size="lg" disabled={!enough || starting} onClick={() => void start(false)} className="sm:min-w-60">
              {enough ? `Start · ${rounds} rounds` : `${present.length}/${room.minPlayers} players`}
            </Button>
          ) : (
            <Button
              size="lg"
              variant={me?.ready ? 'secondary' : 'primary'}
              aria-pressed={!!me?.ready}
              onClick={() => {
                unlockAudio();
                sfx.click();
                setReady(!me?.ready);
              }}
              className="sm:min-w-60"
            >
              {me?.ready ? (
                <>
                  <Check size={18} /> Ready
                </>
              ) : (
                "I'm ready"
              )}
            </Button>
          )}
        </div>
      </div>

      {confirmStart && (
        <Modal title="Start without everyone ready?" onClose={() => setConfirmStart(false)}>
          <p className="text-sm text-muted">
            Not ready: <span className="text-ink">{notReady.map((p) => p.name).join(', ')}</span>
          </p>
          <div className="mt-6 flex flex-col gap-2 sm:flex-row-reverse">
            <Button onClick={() => void start(true)} disabled={starting}>
              Start anyway
            </Button>
            <Button variant="secondary" onClick={() => setConfirmStart(false)}>
              Wait
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function PlayerTile({ p, mine }: { p: PublicPlayer; mine: boolean }) {
  const secs = useCountdown(p.connected ? null : p.seatExpiresAt);
  const status = !p.connected ? 'offline' : p.afk ? 'AFK' : p.isHost ? 'host' : p.ready ? 'ready' : 'not ready';
  return (
    <li
      data-testid="player-tile"
      data-player={p.name}
      data-status={status}
      className={`relative flex h-[84px] flex-col justify-between rounded-lg border p-3 animate-pop ${mine ? 'border-accent/60 bg-surface-2' : 'border-line bg-surface'} ${p.connected ? '' : 'opacity-60'}`}
    >
      <div className="flex items-center justify-between">
        <ShapeIcon shape={p.shape} color={p.color} size={26} />
        <div className="flex items-center gap-1.5 text-muted">
          {p.isHost && <Crown size={14} className="text-accent" aria-label="Host" />}
          {p.isOriginalHost && <span className="text-[11px] font-bold tracking-[0.08em]">HOST · AWAY</span>}
          {p.afk && (
            <span className="flex items-center gap-1 text-[11px] font-bold tracking-[0.08em] text-ink" title="No input for 2 minutes">
              <Moon size={12} aria-hidden="true" /> AFK
            </span>
          )}
          {!p.connected && <WifiOff size={14} aria-label="Reconnecting" />}
        </div>
      </div>
      <div className="flex items-end justify-between gap-2">
        <p className="truncate text-sm font-bold" title={p.name}>
          {p.name}
          {mine && <span className="ml-1.5 text-[11px] font-bold tracking-[0.1em] text-accent">YOU</span>}
        </p>
        <span className={`shrink-0 font-mono text-[11px] font-bold tracking-[0.06em] uppercase ${p.ready && p.connected ? 'text-accent' : 'text-muted'}`}>
          {!p.connected ? (secs !== null ? `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}` : 'away') : p.isHost ? 'host' : p.ready ? 'ready' : '—'}
        </span>
      </div>
    </li>
  );
}
