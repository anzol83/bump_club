import { Check, Copy, Crown, Link2, LogOut, Share2, WifiOff } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '../Button';
import { LogoMark } from '../Logo';
import { Modal } from '../Modal';
import { ShapeIcon } from '../ShapeIcon';
import { SoundToggle } from '../SoundToggle';
import { ConnectionBanner } from './ConnectionBanner';
import { leaveRoom, setReady, startMatch } from '../../services/roomStore';
import { sfx, unlockAudio } from '../../services/audio';
import type { RoomState } from '../../types/protocol';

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
  const [startError, setStartError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const me = room.players.find((p) => p.id === playerId);
  const isHost = room.hostId === playerId;
  const present = room.players.filter((p) => p.connected);
  const enough = present.length >= room.minPlayers;
  const notReady = present.filter((p) => !p.ready);
  const modeLabel = present.length <= 2 ? '1v1 duel · small arena · ~60–90s' : `Free-for-all · ${present.length} players · ~90–120s`;
  const inviteUrl = `${window.location.origin}/room/${room.code}`;
  const canShare = typeof navigator.share === 'function';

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
    setStartError(null);
    const res = await startMatch(force);
    setStarting(false);
    setConfirmStart(false);
    if (!res.ok) setStartError(res.error ?? 'Could not start');
  }

  return (
    <div className="flex min-h-dvh flex-col">
      <ConnectionBanner />
      <header className="mx-auto flex w-full max-w-3xl items-center justify-between px-5 py-4 sm:px-8">
        <div className="flex items-center gap-2.5 font-extrabold tracking-[0.08em]">
          <LogoMark />
          <span className="text-[15px]">BUMP CLUB</span>
        </div>
        <div className="flex items-center gap-1">
          <SoundToggle />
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

      <main className="mx-auto w-full max-w-3xl flex-1 px-5 pb-40 sm:px-8">
        <section className="animate-rise rounded-3xl border border-line bg-surface p-6 sm:p-8" aria-labelledby="room-code-label">
          <p id="room-code-label" className="text-xs font-semibold tracking-[0.16em] text-muted uppercase">
            Private room · invite only
          </p>
          <div className="mt-2 flex flex-wrap items-end justify-between gap-4">
            <p className="font-mono text-5xl font-black tracking-[0.18em] text-ink sm:text-6xl" aria-label={`Room code ${room.code.split('').join(' ')}`}>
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
          <p className="mt-4 truncate font-mono text-xs text-muted" title={inviteUrl}>
            {inviteUrl}
          </p>
        </section>

        <section className="mt-8" aria-labelledby="players-heading">
          <div className="mb-3 flex items-baseline justify-between">
            <h2 id="players-heading" className="text-xs font-semibold tracking-[0.16em] text-muted uppercase">
              Players
            </h2>
            <p className="ml-auto mr-4 hidden text-xs font-semibold text-accent sm:block" aria-live="polite">
              {enough ? modeLabel : ''}
            </p>
            <p className="font-mono text-sm text-muted tabular" aria-live="polite">
              <span className="text-ink">{room.players.length}</span> / {room.maxPlayers}
            </p>
          </div>
          <ul className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {Array.from({ length: room.maxPlayers }, (_, i) => {
              const p = room.players[i];
              if (!p)
                return (
                  <li key={`empty-${i}`} className="flex h-[92px] items-center justify-center rounded-2xl border border-dashed border-line/70 text-xs text-muted/60">
                    Open slot
                  </li>
                );
              const mine = p.id === playerId;
              return (
                <li
                  key={p.id}
                  className={`relative flex h-[92px] flex-col justify-between rounded-2xl border p-3.5 animate-pop ${mine ? 'border-accent/50 bg-surface-2' : 'border-line bg-surface'} ${p.connected ? '' : 'opacity-50'}`}
                >
                  <div className="flex items-center justify-between">
                    <ShapeIcon shape={p.shape} color={p.color} size={28} />
                    <div className="flex items-center gap-1.5 text-muted">
                      {p.isHost && <Crown size={14} className="text-accent" aria-label="Host" />}
                      {!p.connected && <WifiOff size={14} aria-label="Reconnecting" />}
                    </div>
                  </div>
                  <div className="flex items-end justify-between gap-2">
                    <p className="truncate text-sm font-bold" title={p.name}>
                      {p.name}
                      {mine && <span className="ml-1.5 text-[10px] font-semibold tracking-[0.1em] text-accent">YOU</span>}
                    </p>
                    <span className={`shrink-0 text-[10px] font-bold tracking-[0.1em] uppercase ${p.ready ? 'text-accent' : 'text-muted'}`}>
                      {p.isHost ? 'Host' : p.ready ? 'Ready' : 'Not ready'}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>

        <section className="mt-8 grid gap-3 text-sm text-muted sm:grid-cols-3" aria-label="Controls">
          <p className="rounded-2xl border border-line/60 px-4 py-3">
            <span className="font-semibold text-ink">Move</span> · WASD / arrows / joystick
          </p>
          <p className="rounded-2xl border border-line/60 px-4 py-3">
            <span className="font-semibold text-ink">Dash</span> · Space / BUMP button
          </p>
          <p className="rounded-2xl border border-line/60 px-4 py-3">
            <span className="font-semibold text-ink">Win</span> · be the last one in
          </p>
        </section>
      </main>

      {/* Sticky action bar */}
      <div className="fixed inset-x-0 bottom-0 border-t border-line/70 bg-bg/90 backdrop-blur-md">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-5 py-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:flex-row sm:items-center sm:justify-between sm:px-8">
          <p className="text-sm text-muted" aria-live="polite">
            {!enough
              ? `Waiting for players — need ${room.minPlayers - present.length} more to start (2–${room.maxPlayers} players).`
              : isHost
                ? notReady.length
                  ? `${notReady.length} player${notReady.length > 1 ? 's' : ''} not ready yet.`
                  : present.length === 2
                    ? 'Everyone is ready — start a 1v1, or wait for more friends.'
                    : 'Everyone is ready. Start when you like.'
                : me?.ready
                  ? 'You are ready. Waiting for the host to start…'
                  : 'Tap ready when you are set.'}
            {startError && <span className="ml-2 text-danger">{startError}</span>}
          </p>
          {isHost ? (
            <Button size="lg" disabled={!enough || starting} onClick={() => void start(false)} className="sm:min-w-56">
              {enough ? (present.length === 2 ? 'Start 1v1' : 'Start match') : `${present.length}/${room.minPlayers} players`}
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
              className="sm:min-w-56"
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
            Not ready yet: <span className="text-ink">{notReady.map((p) => p.name).join(', ')}</span>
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
