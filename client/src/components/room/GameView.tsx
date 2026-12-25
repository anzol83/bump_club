import { Eye, LogOut, Skull, Users } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { GameClient, type Insets } from '../../game/GameClient';
import { InputController } from '../../game/InputController';
import { shouldSendDash } from '../../game/dashGate';
import { debugStats } from '../../game/debugStats';
import { DebugOverlay } from './DebugOverlay';
import { gameFeed } from '../../game/SnapshotBuffer';
import { JOYSTICK_GEOMETRY } from '../../game/joystick';
import { useReducedMotion } from '../../hooks/useMediaQuery';
import { useSafeArea } from '../../hooks/useSafeArea';
import { useSettings } from '../../hooks/useSettings';
import { useTouchDevice } from '../../hooks/useTouchDevice';
import { useViewport } from '../../hooks/useViewport';
import { getSocket } from '../../services/socket';
import { leaveRoom } from '../../services/roomStore';
import { pushToast } from '../../services/toasts';
import { Button } from '../Button';
import { Modal } from '../Modal';
import { SettingsButton } from '../Settings';
import { Toasts } from '../Toasts';
import { ConnectionBanner } from './ConnectionBanner';
import { FinalResultsPanel, PausedPanel, RoundResultsPanel } from './SessionPanels';
import { TouchControls } from './TouchControls';
import type { RoomState } from '../../types/protocol';

const HUD_HEIGHT = 64;
const TIPS_KEY = 'bump-club:tips-seen';

function tipsSeen(): boolean {
  try {
    return localStorage.getItem(TIPS_KEY) === '1';
  } catch {
    return true;
  }
}

/** Everything after the lobby: rounds, between-round results, pause and the final leaderboard. */
export function GameView({ room, playerId }: { room: RoomState; playerId: string }) {
  const navigate = useNavigate();
  const touch = useTouchDevice();
  const reducedMotion = useReducedMotion();
  const { width, height, portrait } = useViewport();
  const settings = useSettings();
  const safe = useSafeArea();
  const stick = JOYSTICK_GEOMETRY[settings.joystickSize];

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const timerRef = useRef<HTMLSpanElement>(null);
  const modeRef = useRef<HTMLSpanElement>(null);
  const aliveRef = useRef<HTMLSpanElement>(null);
  const countdownRef = useRef<HTMLDivElement>(null);
  const dashRef = useRef<HTMLButtonElement>(null);
  const meterRef = useRef<HTMLDivElement>(null);
  const clientRef = useRef<GameClient | null>(null);
  const inputRef = useRef<InputController | null>(null);

  const [out, setOut] = useState<null | { by: string | null }>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // First round on this device: a short controls + scoring tip during the countdown.
  const [showTips, setShowTips] = useState(() => !tipsSeen());

  const inRound = room.phase === 'countdown' || room.phase === 'playing';
  const s = room.session;
  // The server decides who plays a round. Someone who joined (or came back) after it started watches it.
  const spectating = inRound && room.players.find((p) => p.id === playerId)?.inRound === false;
  const finalRound = s.round >= s.rounds;
  const myPoints = s.standings.find((r) => r.id === playerId)?.points ?? 0;

  // Reserve screen space for touch controls so they never cover the arena. The reserved band grows
  // with the chosen joystick size (and the notch / home indicator), so the stick always fits inside it.
  const insets: Insets = useMemo(() => {
    const need = stick.ring + 24;
    if (touch && portrait) return { top: HUD_HEIGHT, right: 8, bottom: Math.round(Math.max(200, height * 0.3, need + safe.bottom)), left: 8 };
    if (touch && !portrait) {
      const side = Math.round(Math.max(Math.min(240, Math.max(150, width * 0.22)), need + safe.left));
      return { top: 52, right: Math.max(side, 150 + safe.right), bottom: 8, left: side };
    }
    return { top: HUD_HEIGHT, right: 16, bottom: 44, left: 16 };
  }, [touch, portrait, width, height, stick.ring, safe.bottom, safe.left, safe.right]);

  // Create the canvas client + input once per round.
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
    const input = new InputController(
      getSocket(),
      () => client.localDashFeedback(),
      (lastSentAt, now) =>
        shouldSendDash({
          now,
          lastSentAt,
          me: gameFeed.latest?.p.find((p) => p.i === playerId) ?? null,
          snapshotAgeMs: gameFeed.latestAgeMs(now),
        }),
    );
    inputRef.current = input;
    setOut(null);
    const unsub = gameFeed.onEvent((e) => {
      if (e.type === 'eliminated' && e.id === playerId) setOut({ by: e.by });
    });
    return () => {
      unsub();
      input.dispose();
      client.dispose();
      clientRef.current = null;
      inputRef.current = null;
    };
    // The dash element differs between touch and desktop layouts, so rebuild when that changes.
  }, [playerId, room.matchNumber, reducedMotion, touch]);

  // Draw continuously only while a countdown or round is on screen. Between rounds, when paused and on the
  // final screen the canvas settles (~1 s for knockout effects), draws a final frame and stops. Declared after
  // the effect that creates the client so a new round's client gets the current phase straight away.
  useEffect(() => {
    clientRef.current?.setLive(inRound);
  }, [inRound, playerId, room.matchNumber, reducedMotion, touch]);

  useEffect(() => {
    clientRef.current?.setPlayers([...room.players, ...s.standings]);
  }, [room.players, s.standings, room.matchNumber, touch]);

  useEffect(() => {
    clientRef.current?.setInsets(insets);
  }, [insets, touch]);

  useEffect(() => {
    inputRef.current?.setEnabled(inRound && !spectating && !confirmLeave && !settingsOpen);
  }, [inRound, spectating, confirmLeave, settingsOpen]);

  // Hide the first-round tips once the round is under way, and remember they were seen.
  useEffect(() => {
    if (!showTips || room.phase === 'countdown' || spectating) return; // keep the tips for their first real round
    if (room.phase === 'playing') {
      const t = setTimeout(() => setShowTips(false), 2500);
      try {
        localStorage.setItem(TIPS_KEY, '1');
      } catch {
        /* ignore */
      }
      return () => clearTimeout(t);
    }
    setShowTips(false);
  }, [room.phase, showTips, spectating]);

  // After a menu closes mid-round, hand the keyboard back to the game: otherwise focus returns to the
  // HUD button and the next SPACE (dash) would press that button instead of dashing.
  const menuWasOpen = useRef(false);
  useEffect(() => {
    const open = settingsOpen || confirmLeave;
    if (menuWasOpen.current && !open) {
      const el = document.activeElement as HTMLElement | null;
      if (el && el !== document.body && !el.closest('[role="dialog"]')) el.blur();
    }
    menuWasOpen.current = open;
  }, [settingsOpen, confirmLeave]);

  const leave = () => {
    leaveRoom();
    navigate('/');
  };

  const outBy = out?.by ? (room.players.find((p) => p.id === out.by)?.name ?? 'Someone') : null;
  const chip = 'rounded-md bg-surface/85 px-2.5 py-1.5 font-mono text-xs font-bold tabular sm:text-sm';

  return (
    <div className="game-surface bg-bg" onContextMenu={(e) => e.preventDefault()}>
      <ConnectionBanner />
      <div className="absolute inset-0">
        <canvas ref={canvasRef} className="block" aria-label="Game arena" role="img" />
      </div>

      {/* HUD */}
      <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 px-2.5 pt-[max(0.5rem,env(safe-area-inset-top))] sm:px-5" style={{ height: insets.top }}>
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={`${chip} tracking-[0.08em] text-ink`} data-testid="round-chip" aria-label={`Round ${Math.max(1, s.round)} of ${s.rounds}`}>
            <span className="text-muted">R</span> {Math.max(1, s.round)}/{s.rounds}
          </span>
          {spectating && (
            // Wider screens only: a phone's HUD has no room, and the banner below says it there.
            <span className={`${chip} hidden items-center gap-1.5 tracking-[0.08em] text-accent sm:flex`} data-testid="spectator-chip">
              <Eye size={13} aria-hidden="true" /> SPECTATING
            </span>
          )}
          <span className={`${chip} flex items-center gap-1.5`} title="Players still in">
            <Users size={13} className="text-muted" aria-hidden="true" />
            <span ref={aliveRef} aria-label="Players remaining">
              –
            </span>
          </span>
          <span ref={modeRef} className={`${chip} hidden text-accent sm:inline`} aria-label="Match mode">
            ···
          </span>
        </div>
        <span className={`${chip} text-ink`}>
          <span ref={timerRef}>0:00</span>
        </span>
        <div className="pointer-events-auto flex items-center gap-1">
          <span className={`${chip} text-accent`} data-testid="my-points" aria-label={`Your session points: ${myPoints}`}>
            {myPoints}
            <span className="ml-1 text-muted">PTS</span>
          </span>
          <SettingsButton className="bg-surface/85" onOpenChange={setSettingsOpen} />
          <button type="button" onClick={() => setConfirmLeave(true)} aria-label="Leave session" className="grid size-10 place-items-center rounded-full bg-surface/85 text-muted hover:text-ink">
            <LogOut size={17} />
          </button>
        </div>
      </div>

      {/* Countdown overlay, centred on the arena */}
      <div className="pointer-events-none absolute z-10 flex items-center justify-center" style={{ top: insets.top, right: insets.right, bottom: insets.bottom, left: insets.left }}>
        <div ref={countdownRef} data-visible="false" aria-live="assertive" className="countdown text-[clamp(4rem,16vmin,9rem)] leading-none font-black tracking-[-0.04em] text-accent" />
      </div>

      {/* While a results sheet is up, notices sit over the (idle) HUD so they never cover the sheet. */}
      {debugStats.enabled && <DebugOverlay top={insets.top + 52} />}

      <Toasts className="absolute inset-x-0" style={{ top: inRound ? insets.top + 4 : 'max(0.5rem, env(safe-area-inset-top))' }} />

      {showTips && inRound && !out && !spectating && (
        <div className="pointer-events-none absolute inset-x-0 z-20 flex justify-center px-4" style={{ bottom: insets.bottom + 12 }}>
          <div data-testid="first-tips" className="max-w-sm rounded-lg bg-surface/95 px-4 py-3 text-center text-xs leading-relaxed text-muted shadow-lg animate-rise sm:text-sm">
            <p className="font-bold text-ink">{touch ? 'Drag on the left to move · tap BUMP to dash' : 'WASD / arrows to move · SPACE to dash'}</p>
            <p className="mt-1">Dash into people to knock them out. Last one in gets +3, second +2, every knockout +1.</p>
          </div>
        </div>
      )}

      {spectating && (
        <div className="pointer-events-none absolute inset-x-0 z-20 flex justify-center px-4" style={{ bottom: insets.bottom + 8 }}>
          <p role="status" data-testid="spectator-banner" className="flex max-w-md items-center gap-2 rounded-lg bg-surface/95 px-4 py-2 text-sm font-semibold text-muted animate-rise">
            <Eye size={15} className="shrink-0 text-accent" aria-hidden="true" />
            <span>
              <span className="text-ink">You're spectating</span>
              {finalRound ? ' — final round of this session. You play in the next one.' : ` — you play from round ${Math.min(s.round + 1, s.rounds)}.`}
            </span>
          </p>
        </div>
      )}

      {out && room.phase === 'playing' && (
        <div className="pointer-events-none absolute inset-x-0 z-20 flex justify-center px-4" style={{ bottom: insets.bottom + 8 }}>
          <p role="status" className="flex items-center gap-2 rounded-lg bg-surface/95 px-4 py-2 text-sm font-semibold text-muted animate-rise">
            <Skull size={15} className="shrink-0 text-danger" aria-hidden="true" />
            <span>
              <span className="text-ink">{outBy ? `${outBy} bumped you out` : "You're out"}</span> — watching the rest of the round
            </span>
          </p>
        </div>
      )}

      {touch ? (
        !out &&
        !spectating &&
        inRound && (
          <TouchControls
            layout={portrait ? 'portrait' : 'landscape'}
            insets={insets}
            safe={safe}
            size={settings.joystickSize}
            geometry={stick}
            opacity={settings.joystickOpacity}
            dashRef={dashRef}
            onMove={(x, y) => inputRef.current?.setJoystick(x, y)}
            onDash={() => inputRef.current?.dash()}
          />
        )
      ) : (
        <div className={`pointer-events-none absolute inset-x-0 bottom-0 z-10 flex h-11 items-center justify-center gap-5 text-xs text-muted ${spectating ? 'invisible' : ''}`}>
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

      {room.phase === 'round_results' && <RoundResultsPanel room={room} playerId={playerId} />}
      {room.phase === 'paused' && <PausedPanel room={room} playerId={playerId} />}
      {room.phase === 'results' && <FinalResultsPanel room={room} playerId={playerId} />}

      {confirmLeave && (
        <Modal title="Leave the session?" onClose={() => setConfirmLeave(false)}>
          <p className="text-sm text-muted">Your points stay on the leaderboard, but you can't rejoin this session.</p>
          <div className="mt-6 flex flex-col gap-2 sm:flex-row-reverse">
            <Button variant="danger" onClick={leave}>
              Leave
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
