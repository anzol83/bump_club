import { LogOut, Skull, Users } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { GameClient, type Insets, type ToastKind } from '../../game/GameClient';
import { InputController } from '../../game/InputController';
import { gameFeed } from '../../game/SnapshotBuffer';
import { useReducedMotion } from '../../hooks/useMediaQuery';
import { useTouchDevice } from '../../hooks/useTouchDevice';
import { useViewport } from '../../hooks/useViewport';
import { getSocket } from '../../services/socket';
import { leaveRoom, useStore } from '../../services/roomStore';
import { Modal } from '../Modal';
import { Button } from '../Button';
import { SoundToggle } from '../SoundToggle';
import { ConnectionBanner } from './ConnectionBanner';
import { ResultsPanel } from './ResultsPanel';
import { TouchControls } from './TouchControls';
import type { RoomState } from '../../types/protocol';

const HUD_HEIGHT = 64;

interface Toast {
  id: number;
  text: string;
  kind: ToastKind;
}

export function GameView({ room, playerId }: { room: RoomState; playerId: string }) {
  const navigate = useNavigate();
  const results = useStore((s) => s.results);
  const touch = useTouchDevice();
  const reducedMotion = useReducedMotion();
  const { width, height, portrait } = useViewport();

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const timerRef = useRef<HTMLSpanElement>(null);
  const modeRef = useRef<HTMLSpanElement>(null);
  const aliveRef = useRef<HTMLSpanElement>(null);
  const countdownRef = useRef<HTMLDivElement>(null);
  const dashRef = useRef<HTMLButtonElement>(null);
  const meterRef = useRef<HTMLDivElement>(null);
  const clientRef = useRef<GameClient | null>(null);
  const inputRef = useRef<InputController | null>(null);

  const [toasts, setToasts] = useState<Toast[]>([]);
  const [out, setOut] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const toastId = useRef(0);

  // Reserve screen space for touch controls so they never cover the arena.
  const insets: Insets = useMemo(() => {
    if (touch && portrait) return { top: HUD_HEIGHT, right: 8, bottom: Math.round(Math.max(200, height * 0.3)), left: 8 };
    if (touch && !portrait) {
      const side = Math.round(Math.min(240, Math.max(150, width * 0.22)));
      return { top: 52, right: side, bottom: 8, left: side };
    }
    return { top: HUD_HEIGHT, right: 16, bottom: 44, left: 16 };
  }, [touch, portrait, width, height]);

  const pushToast = useCallback((text: string, kind: ToastKind) => {
    const id = ++toastId.current;
    setToasts((t) => [...t.slice(-2), { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 2600);
  }, []);

  // Create the canvas client + input once per match.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const client = new GameClient(
      canvas,
      playerId,
      { timer: timerRef.current, mode: modeRef.current, alive: aliveRef.current, countdown: countdownRef.current, dashButton: dashRef.current ?? meterRef.current },
      { reducedMotion, onToast: pushToast },
    );
    clientRef.current = client;
    const input = new InputController(getSocket(), () => client.localDashFeedback());
    inputRef.current = input;
    setOut(false);
    const unsub = gameFeed.onEvent((e) => {
      if (e.type === 'eliminated' && e.id === playerId) setOut(true);
    });
    return () => {
      unsub();
      input.dispose();
      client.dispose();
      clientRef.current = null;
      inputRef.current = null;
    };
    // The dash element differs between touch and desktop layouts, so rebuild when that changes.
  }, [playerId, room.matchNumber, reducedMotion, pushToast, touch]);

  useEffect(() => {
    clientRef.current?.setPlayers(room.players);
  }, [room.players, room.matchNumber, touch]);

  useEffect(() => {
    clientRef.current?.setInsets(insets);
  }, [insets, touch]);

  useEffect(() => {
    inputRef.current?.setEnabled(room.phase !== 'results' && !confirmLeave);
  }, [room.phase, confirmLeave]);

  const leave = () => {
    leaveRoom();
    navigate('/');
  };

  const meInRoster = room.players.find((p) => p.id === playerId);

  return (
    <div className="game-surface bg-bg" onContextMenu={(e) => e.preventDefault()}>
      <ConnectionBanner />
      <div className="absolute inset-0">
        <canvas ref={canvasRef} className="block" aria-label="Game arena" role="img" />
      </div>

      {/* HUD */}
      <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between px-3 pt-[max(0.5rem,env(safe-area-inset-top))] sm:px-5" style={{ height: insets.top }}>
        <div className="pointer-events-auto flex items-center gap-2">
          <div className="flex items-center gap-2 rounded-full border border-line bg-surface/80 px-3.5 py-2 text-sm font-bold" title="Players remaining">
            <Users size={15} className="text-muted" aria-hidden="true" />
            <span ref={aliveRef} className="font-mono tabular" aria-label="Players remaining">
              –
            </span>
          </div>
          <span ref={modeRef} className="rounded-full border border-line bg-surface/80 px-2.5 py-2 font-mono text-[11px] font-bold tracking-[0.12em] text-accent" aria-label="Match mode">
            {/* filled in by the game loop from the server snapshot */}
            ···
          </span>
          <span className="hidden font-mono text-xs tracking-[0.18em] text-muted sm:inline">{room.code}</span>
        </div>
        <div className="rounded-full border border-line bg-surface/80 px-4 py-2 font-mono text-sm font-bold tabular">
          <span ref={timerRef}>0:00</span>
        </div>
        <div className="pointer-events-auto flex items-center gap-1">
          <SoundToggle className="bg-surface/80" />
          <button type="button" onClick={() => setConfirmLeave(true)} aria-label="Leave match" className="grid size-10 place-items-center rounded-full bg-surface/80 text-muted hover:text-ink">
            <LogOut size={17} />
          </button>
        </div>
      </div>

      {/* Countdown overlay, centred on the arena */}
      <div className="pointer-events-none absolute z-10 flex items-center justify-center" style={{ top: insets.top, right: insets.right, bottom: insets.bottom, left: insets.left }}>
        <div ref={countdownRef} data-visible="false" aria-live="assertive" className="countdown text-[clamp(4rem,16vmin,9rem)] leading-none font-black tracking-[-0.04em] text-accent drop-shadow-[0_6px_30px_rgba(0,0,0,0.6)]" />
      </div>

      {/* Toasts */}
      <div className="pointer-events-none absolute inset-x-0 z-20 flex flex-col items-center gap-2 px-4" style={{ top: insets.top + 4 }} aria-live="polite">
        {toasts.map((t) => (
          <p
            key={t.id}
            className={`animate-pop rounded-full border px-4 py-1.5 text-xs font-bold tracking-[0.04em] shadow-lg sm:text-sm ${
              t.kind === 'warn' ? 'border-danger/50 bg-danger text-bg' : t.kind === 'ko' ? 'border-line bg-surface/95 text-ink' : 'border-line bg-surface/95 text-muted'
            }`}
          >
            {t.text}
          </p>
        ))}
      </div>

      {out && room.phase === 'playing' && (
        <div className="pointer-events-none absolute inset-x-0 z-20 flex justify-center px-4" style={{ bottom: touch ? insets.bottom + 8 : insets.bottom + 8 }}>
          <p className="flex items-center gap-2 rounded-full border border-line bg-surface/95 px-4 py-2 text-sm font-semibold text-muted animate-rise">
            <Skull size={15} className="text-danger" aria-hidden="true" /> You're out — watching the rest of the match
          </p>
        </div>
      )}

      {touch ? (
        !out &&
        room.phase !== 'results' && (
          <TouchControls
            layout={portrait ? 'portrait' : 'landscape'}
            insets={insets}
            dashRef={dashRef}
            onMove={(x, y) => inputRef.current?.setJoystick(x, y)}
            onDash={() => inputRef.current?.dash()}
          />
        )
      ) : (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex h-11 items-center justify-center gap-5 text-xs text-muted">
          <span>
            <kbd className="font-mono text-ink">WASD</kbd> / <kbd className="font-mono text-ink">←↑↓→</kbd> move
          </span>
          <span className="flex items-center gap-2">
            <kbd className="font-mono text-ink">SPACE</kbd> dash
            <span ref={meterRef} className="dash-meter inline-block h-1.5 w-16 overflow-hidden rounded-full bg-line" data-ready="true" aria-hidden="true">
              <span />
            </span>
          </span>
        </div>
      )}

      {room.phase === 'results' && results && <ResultsPanel results={results} room={room} playerId={playerId} />}

      {confirmLeave && (
        <Modal title="Leave the match?" onClose={() => setConfirmLeave(false)}>
          <p className="text-sm text-muted">{meInRoster && !out ? 'You will be eliminated and removed from the room.' : 'You will leave the room.'}</p>
          <div className="mt-6 flex flex-col gap-2 sm:flex-row-reverse">
            <Button variant="danger" onClick={leave}>
              Leave match
            </Button>
            <Button variant="secondary" onClick={() => setConfirmLeave(false)}>
              Keep playing
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}
