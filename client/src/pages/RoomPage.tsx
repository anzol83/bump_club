import { LoaderCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button } from '../components/Button';
import { EnterRoomForm } from '../components/EnterRoomForm';
import { Logo } from '../components/Logo';
import { GameView } from '../components/room/GameView';
import { LobbyView } from '../components/room/LobbyView';
import { hasSessionFor, joinRoom, resumeRoom, useStore } from '../services/roomStore';
import { setMusicWanted } from '../services/audio';

const CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;

export default function RoomPage() {
  const params = useParams();
  const code = (params.code ?? '').toUpperCase();
  const navigate = useNavigate();
  const room = useStore((s) => s.room);
  const playerId = useStore((s) => s.playerId);
  const kicked = useStore((s) => s.kicked);
  const inThisRoom = room?.code === code && !!playerId;
  const [status, setStatus] = useState<'checking' | 'needName'>(() => (hasSessionFor(code) ? 'checking' : 'needName'));
  const validCode = CODE_RE.test(code);

  // Reclaim a seat after refresh, if this tab has one.
  useEffect(() => {
    if (!validCode || inThisRoom) return;
    if (!hasSessionFor(code)) {
      setStatus('needName');
      return;
    }
    let cancelled = false;
    setStatus('checking');
    void resumeRoom(code).then((ok) => {
      if (!cancelled && !ok) setStatus('needName');
    });
    return () => {
      cancelled = true;
    };
  }, [code, validCode, inThisRoom]);

  // Background music plays only while you are in a room (lobby, match, results) and stops when you leave.
  useEffect(() => {
    if (!inThisRoom) return;
    setMusicWanted(true);
    return () => setMusicWanted(false);
  }, [inThisRoom]);

  // If we get removed from the room (inactivity, another tab), go home where the reason is shown.
  useEffect(() => {
    if (kicked && !inThisRoom) navigate('/', { replace: true });
  }, [kicked, inThisRoom, navigate]);

  if (!validCode) {
    return (
      <CenteredShell>
        <h1 className="text-3xl font-black tracking-tight">That invite link looks wrong</h1>
        <p className="mt-3 text-muted">Room codes are 6 characters. Ask your host to send the link again.</p>
        <Button className="mt-8" onClick={() => navigate('/')}>
          Back home
        </Button>
      </CenteredShell>
    );
  }

  if (inThisRoom && room && playerId) {
    return room.phase === 'lobby' ? <LobbyView room={room} playerId={playerId} /> : <GameView room={room} playerId={playerId} />;
  }

  if (status === 'checking') {
    return (
      <CenteredShell>
        <LoaderCircle className="mx-auto animate-spin text-accent" aria-label="Rejoining room" />
        <p className="mt-4 text-center text-muted">Rejoining room {code}…</p>
      </CenteredShell>
    );
  }

  return (
    <CenteredShell>
      <p className="text-xs font-semibold tracking-[0.16em] text-muted uppercase">You're invited</p>
      <h1 className="mt-2 text-4xl font-black tracking-tight">
        Room <span className="font-mono tracking-[0.12em] text-accent">{code}</span>
      </h1>
      <p className="mt-3 mb-8 text-muted">Pick a name and jump into the lobby.</p>
      <EnterRoomForm
        mode="join"
        fixedCode={code}
        submitLabel="Join room"
        onSubmit={async ({ name }) => {
          const res = await joinRoom(code, name);
          return res.ok ? null : res.error;
        }}
      />
      <Link to="/" className="mt-6 inline-block text-sm text-muted hover:text-ink">
        ← Back to home
      </Link>
    </CenteredShell>
  );
}

function CenteredShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="mx-auto w-full max-w-6xl px-5 py-5 sm:px-8">
        <Logo />
      </header>
      <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-5 pb-24 animate-rise">{children}</main>
    </div>
  );
}
