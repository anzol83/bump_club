import { Clock, Gift, Users } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArenaPreview } from '../components/ArenaPreview';
import { Button } from '../components/Button';
import { EnterRoomForm } from '../components/EnterRoomForm';
import { HowToPlay } from '../components/HowToPlay';
import { Logo } from '../components/Logo';
import { Modal } from '../components/Modal';
import { SoundToggle } from '../components/SoundToggle';
import { clearKicked, createRoom, joinRoom, useStore } from '../services/roomStore';
import { unlockAudio } from '../services/audio';

export default function HomePage() {
  const navigate = useNavigate();
  const [modal, setModal] = useState<'create' | 'join' | 'how' | null>(null);
  const kicked = useStore((s) => s.kicked);
  const connection = useStore((s) => s.connection);

  return (
    <div className="min-h-dvh">
      <header className="mx-auto flex max-w-6xl items-center justify-between px-5 py-5 sm:px-8">
        <Logo />
        <nav className="flex items-center gap-1">
          <button type="button" onClick={() => setModal('how')} className="rounded-full px-3 py-2 text-sm font-medium text-muted transition-colors hover:text-ink">
            How to play
          </button>
          <SoundToggle />
        </nav>
      </header>

      {kicked && (
        <div role="status" className="mx-auto mb-2 flex max-w-6xl items-center justify-between gap-4 px-5 sm:px-8">
          <p className="w-full rounded-2xl border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-ink">
            {kicked}
            <button type="button" onClick={clearKicked} className="ml-3 font-semibold text-muted underline-offset-2 hover:underline">
              Dismiss
            </button>
          </p>
        </div>
      )}

      <main>
        <section className="mx-auto grid max-w-6xl items-center gap-10 px-5 pt-6 pb-16 sm:px-8 md:grid-cols-[1.15fr_1fr] md:pt-14 md:pb-24">
          <div className="animate-rise">
            <p className="mb-5 inline-flex items-center gap-2 rounded-full border border-line px-3 py-1 text-xs font-semibold tracking-[0.14em] text-muted uppercase">
              <span className={`size-1.5 rounded-full ${connection === 'connected' ? 'bg-accent' : 'bg-muted animate-pulse'}`} aria-hidden="true" />
              {connection === 'connected' ? 'Servers online' : 'Connecting…'}
            </p>
            <h1 className="text-[clamp(3.4rem,11vw,7.5rem)] leading-[0.86] font-black tracking-[-0.045em]">
              BUMP
              <br />
              CLUB
            </h1>
            <p className="mt-6 text-xl font-extrabold tracking-[0.04em] text-accent sm:text-2xl">READY TO GET BUMPED?</p>
            <p className="mt-3 max-w-md text-lg text-muted">Invite your friends. Enter the arena. Be the last one standing.</p>

            <div className="mt-9 flex flex-col gap-3 sm:flex-row">
              <Button
                size="lg"
                onClick={() => {
                  unlockAudio();
                  setModal('create');
                }}
              >
                Create room
              </Button>
              <Button
                size="lg"
                variant="secondary"
                onClick={() => {
                  unlockAudio();
                  setModal('join');
                }}
              >
                Join room
              </Button>
            </div>

            <ul className="mt-9 flex flex-wrap gap-x-6 gap-y-2 text-sm text-muted">
              <li className="flex items-center gap-2">
                <Users size={16} className="text-ink" aria-hidden="true" /> 2–8 players · 1v1 or free-for-all
              </li>
              <li className="flex items-center gap-2">
                <Clock size={16} className="text-ink" aria-hidden="true" /> ~2 minute matches
              </li>
              <li className="flex items-center gap-2">
                <Gift size={16} className="text-ink" aria-hidden="true" /> Free · no account
              </li>
            </ul>
          </div>

          <div className="relative mx-auto w-full max-w-[460px] animate-pop">
            <ArenaPreview />
          </div>
        </section>

        <section id="how-to-play" className="mx-auto max-w-6xl px-5 pb-20 sm:px-8">
          <h2 className="mb-5 text-xs font-semibold tracking-[0.16em] text-muted uppercase">How it works</h2>
          <HowToPlay />
        </section>
      </main>

      <footer className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 border-t border-line/60 px-5 py-6 text-xs text-muted sm:px-8">
        <span>BUMP CLUB — private rooms, invite-only.</span>
        <span>Works on phones, tablets and desktop.</span>
      </footer>

      {modal === 'create' && (
        <Modal title="Create a room" onClose={() => setModal(null)}>
          <p className="-mt-2 mb-5 text-sm text-muted">You will be the host. Share the invite link with 1–7 friends — 1v1 or up to 8 players.</p>
          <EnterRoomForm
            mode="create"
            submitLabel="Create room"
            onSubmit={async ({ name }) => {
              const res = await createRoom(name);
              if (!res.ok) return res.error;
              navigate(`/room/${res.code}`);
              return null;
            }}
          />
        </Modal>
      )}
      {modal === 'join' && (
        <Modal title="Join a room" onClose={() => setModal(null)}>
          <p className="-mt-2 mb-5 text-sm text-muted">Enter the 6-character code from your host — or paste the invite link.</p>
          <EnterRoomForm
            mode="join"
            submitLabel="Join room"
            onSubmit={async ({ name, code }) => {
              const res = await joinRoom(code, name);
              if (!res.ok) return res.error;
              navigate(`/room/${res.code}`);
              return null;
            }}
          />
        </Modal>
      )}
      {modal === 'how' && (
        <Modal title="How to play" onClose={() => setModal(null)}>
          <HowToPlay compact />
        </Modal>
      )}
    </div>
  );
}
