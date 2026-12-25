import { LoaderCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button } from '../components/Button';
import { EnterRoomForm } from '../components/EnterRoomForm';
import { Logo } from '../components/Logo';
import { GameView } from '../components/room/GameView';
import { LobbyView } from '../components/room/LobbyView';
import { hasSessionFor, joinRoom, rejoinSavedSeat, resumeRoom, savedSeatFor, useStore } from '../services/roomStore';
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
  // checking = this tab's own seat is being resumed silently; offer = this browser holds a seat here
  // from another tab, rejoined only if the player says it's theirs; needName = join as a new player.
  const [status, setStatus] = useState<'checking' | 'offer' | 'needName'>(() =>
    hasSessionFor(code) ? 'checking' : savedSeatFor(code) ? 'offer' : 'needName',
  );
  const [saved, setSaved] = useState(() => savedSeatFor(code));
  const [rejoining, setRejoining] = useState(false);
  const [rejoinNote, setRejoinNote] = useState<string | null>(null);
  const validCode = CODE_RE.test(code);

  // Reclaim a seat after refresh, if this tab has one.
  useEffect(() => {
    if (!validCode || inThisRoom) return;
    if (!hasSessionFor(code)) {
      const seat = savedSeatFor(code);
      setSaved(seat);
      setStatus(seat ? 'offer' : 'needName');
      return;
    }
    let cancelled = false;
    setStatus('checking');
    void resumeRoom(code).then((ok) => {
      if (cancelled || ok) return;
      const seat = savedSeatFor(code);
      setSaved(seat);
      setStatus(seat ? 'offer' : 'needName');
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

  if (status === 'offer' && saved) {
    const rejoin = async () => {
      setRejoining(true);
      setRejoinNote(null);
      const outcome = await rejoinSavedSeat(code);
      setRejoining(false);
      if (outcome === 'unavailable') setRejoinNote('Server did not respond — check your connection and try again');
      else if (outcome === 'gone') {
        setSaved(null);
        setRejoinNote('That seat is no longer available. Pick a name to join again.');
        setStatus('needName');
      }
    };
    return (
      <CenteredShell>
        <p className="text-xs font-semibold tracking-[0.16em] text-muted uppercase">Welcome back</p>
        <h1 className="mt-2 text-4xl font-black tracking-tight">
          Room <span className="font-mono tracking-[0.12em] text-accent">{code}</span>
        </h1>
        <p className="mt-3 mb-8 text-muted">You were in this room on this device. Rejoin to pick up where you left off.</p>
        <Button size="lg" className="w-full" onClick={rejoin} disabled={rejoining} data-testid="rejoin-saved-seat">
          {rejoining ? 'Rejoining…' : `Rejoin as ${saved.name}`}
        </Button>
        {rejoinNote && (
          <p role="alert" className="mt-3 text-sm text-danger">
            {rejoinNote}
          </p>
        )}
        <Button variant="ghost" className="mt-3 w-full" onClick={() => setStatus('needName')} disabled={rejoining}>
          Not {saved.name}? Join as someone else
        </Button>
        <Link to="/" className="mt-6 inline-block text-sm text-muted hover:text-ink">
          ← Back to home
        </Link>
      </CenteredShell>
    );
  }

  return (
    <CenteredShell>
      {rejoinNote && (
        <p role="alert" className="mb-6 text-sm text-muted">
          {rejoinNote}
        </p>
      )}
      <p className="text-xs font-semibold tracking-[0.16em] text-muted uppercase">You're invited</p>
      <h1 className="mt-2 text-4xl font-black tracking-tight">
        Room <span className="font-mono tracking-[0.12em] text-accent">{code}</span>
      </h1>
      <p className="mt-3 mb-8 text-muted">Pick a name and jump in. If a round is already running, you'll watch it and play from the next one.</p>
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
