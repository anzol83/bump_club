import { useSyncExternalStore } from 'react';
import { getSocket, type GameSocket } from './socket';
import { installLinkCheck, installServerDropRecovery, NO_RESPONSE, sendRequest } from './connectionGuards';
import { gameFeed } from '../game/SnapshotBuffer';
import { clearToasts, pushToast } from './toasts';
import { createSeatStore, kickEndsSeat } from './seatStore';
import type { JoinSuccess, MatchResults, RoomNotice, RoomState } from '../types/protocol';

export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting';

export interface StoreState {
  connection: ConnectionStatus;
  room: RoomState | null;
  playerId: string | null;
  results: MatchResults | null;
  kicked: string | null;
  /** serverNow − Date.now() at the last state update, for accurate countdowns. */
  serverOffset: number;
}

interface Session {
  code: string;
  playerId: string;
  token: string;
}

/** This tab's own seat: resumed silently after a refresh or network drop (same tab only). */
const SESSION_KEY = 'bump-club:session';
/**
 * Seats this browser holds, shared by its tabs (localStorage). Another tab can offer to rejoin one,
 * but only on an explicit tap: see seatStore.ts for the ownership rules.
 */
const seats = createSeatStore(() => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null; // storage access blocked
  }
});
/** Errors that don't say anything about the seat itself: keep it and try again later. */
const TRANSIENT_RESUME_ERRORS = new Set([NO_RESPONSE, 'Slow down a little']);
/**
 * While connected and in a room, refresh the saved seat this often. Best-effort only: a background
 * tab's timers may not run at all, and a missed refresh never hides a seat (see seatStore.ts).
 */
const SEAT_TOUCH_MS = 30_000;

let state: StoreState = {
  connection: 'connecting',
  room: null,
  playerId: null,
  results: null,
  kicked: null,
  serverOffset: 0,
};
const listeners = new Set<() => void>();

function set(patch: Partial<StoreState>): void {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

function readSession(): Session | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}

function writeSession(s: Session | null): void {
  try {
    if (s) sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
    else sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* storage unavailable (private mode) — resume just won't work */
  }
}

/** Save this browser's seat in `room` so another tab can offer to rejoin it. */
function rememberSeat(room: RoomState, playerId: string, token: string): void {
  const name = room.players.find((p) => p.id === playerId)?.name;
  if (name) seats.save({ code: room.code, playerId, token, name, graceMs: room.reconnectGraceMs });
}

/**
 * Taking a seat in another room gives up the one in the current room (the server does that for the
 * same connection), so forget that room's saved seat too.
 */
function forgetCurrentSeatIfLeaving(nextCode: string): void {
  if (state.room && state.playerId && state.room.code !== nextCode) seats.remove(state.room.code, state.playerId);
}

let lastTouch = 0;
function touchSeat(force = false): void {
  if (!state.room || !state.playerId || state.connection !== 'connected') return;
  const now = Date.now();
  if (!force && now - lastTouch < SEAT_TOUCH_MS / 2) return;
  lastTouch = now;
  seats.touch(state.room.code, state.playerId, state.room.reconnectGraceMs);
}

let initialised = false;


/** Wire socket listeners once. Safe to call repeatedly. */
export function initRoomStore(): void {
  if (initialised) return;
  initialised = true;
  const socket = getSocket();
  gameFeed.attach(socket);

  socket.on('connect', () => {
    set({ connection: 'connected' });
    // After a network drop, silently reclaim our seat.
    const session = readSession();
    if (state.room && session && session.code === state.room.code) {
      void resumeRoom(session.code);
    }
  });
  socket.on('disconnect', () => set({ connection: state.room ? 'reconnecting' : 'connecting' }));
  socket.io.on('reconnect_attempt', () => set({ connection: 'reconnecting' }));

  installLinkCheck(socket);
  installServerDropRecovery(socket, () => state.room !== null);
  // Keeps a long-held saved seat inside its retention limit (best-effort; see SEAT_TOUCH_MS).
  setInterval(() => touchSeat(), SEAT_TOUCH_MS);

  // AFK is cleared by real game input during a round. Outside a round, any tap/key says "I'm here".
  let lastActive = 0;
  const imHere = () => {
    const me = state.room?.players.find((p) => p.id === state.playerId);
    if (!me?.afk || state.room?.phase === 'playing' || state.room?.phase === 'countdown') return;
    const now = Date.now();
    if (now - lastActive < 1000) return;
    lastActive = now;
    socket.emit('player:active');
  };
  window.addEventListener('pointerdown', imHere, { passive: true });
  window.addEventListener('keydown', imHere);

  socket.on('room:notice', (n) => {
    // Round over: in-game toasts ("X fell out") have done their job — make room for the results.
    if (n.type === 'session_complete') clearToasts();
    const text = noticeText(n);
    if (text) pushToast(text, n.type === 'paused' || n.type === 'seat_expired' ? 'warn' : 'info');
  });

  socket.on('room:state', (room) => {
    if (state.room && room.code !== state.room.code) return;
    const patch: Partial<StoreState> = { room, serverOffset: room.serverNow - Date.now() };
    if (room.phase === 'lobby') patch.results = null;
    if (state.room && room.matchNumber !== state.room.matchNumber) gameFeed.reset();
    set(patch);
    touchSeat();
  });
  socket.on('game:results', (results) => set({ results }));
  socket.on('room:kicked', (reason) => {
    // This tab no longer holds the seat. If a newer tab took it over, that tab owns the saved seat
    // now (same player id), so leave it alone; otherwise the seat is gone.
    if (kickEndsSeat(reason) && state.room && state.playerId) seats.remove(state.room.code, state.playerId);
    writeSession(null);
    gameFeed.reset();
    set({ room: null, playerId: null, results: null, kicked: reason });
  });
}

function nameOf(id: string | null): string {
  return state.room?.players.find((p) => p.id === id)?.name ?? state.room?.session.standings.find((p) => p.id === id)?.name ?? 'Someone';
}

/** Turn a server notice into a short toast (or nothing, if it isn't worth interrupting for). */
export function noticeText(n: RoomNotice): string | null {
  const mine = 'id' in n && n.id === state.playerId;
  switch (n.type) {
    case 'disconnected':
      return mine ? null : `${n.name} lost connection · seat held`;
    case 'reconnected':
      return mine ? null : `${n.name} is back`;
    case 'seat_expired':
      return `${n.name} didn't make it back`;
    case 'left':
      return mine ? null : `${n.name} left`;
    case 'afk':
      return mine ? "You're AFK · move or tap to come back" : `${n.name} is AFK`;
    case 'back':
      return mine ? null : `${n.name} is back`;
    case 'host':
      return mine ? (n.acting ? "You're host for now" : "You're the host") : n.acting ? `${n.name} is host for now` : `${n.name} is the host`;
    case 'paused':
      return 'Paused · waiting for a second player';
    case 'resumed':
      return 'Back on · next round starting';
    case 'joined':
      if (mine) return null;
      return state.room?.phase === 'results' ? `${n.name} joined` : state.room?.phase === 'countdown' || state.room?.phase === 'playing' ? `${n.name} joined · watching until the next round` : `${n.name} joined · plays next round`;
    case 'round_void':
      return `Round ${n.round} not scored · nobody left in it to beat · playing it again`;
    case 'session_complete':
      return n.winnerId === state.playerId ? 'Session over · you win!' : `Session over · ${nameOf(n.winnerId)} wins`;
  }
}

type Result = { ok: true; code: string } | { ok: false; error: string };

function onJoined(res: JoinSuccess): Result {
  forgetCurrentSeatIfLeaving(res.room.code);
  writeSession({ code: res.room.code, playerId: res.playerId, token: res.token });
  rememberSeat(res.room, res.playerId, res.token);
  gameFeed.reset();
  set({ room: res.room, playerId: res.playerId, results: null, kicked: null, serverOffset: res.room.serverNow - Date.now() });
  return { ok: true, code: res.room.code };
}

type AckResult<T> = ({ ok: true } & T) | { ok: false; error: string };

const request = <T extends { ok: boolean }>(send: (socket: GameSocket, ack: (r: T) => void) => void) => sendRequest<T>(getSocket(), send);

export async function createRoom(name: string): Promise<Result> {
  const res = await request<AckResult<JoinSuccess>>((socket, ack) => socket.emit('room:create', { name }, ack));
  return res.ok ? onJoined(res) : { ok: false, error: res.error };
}

export async function joinRoom(code: string, name: string): Promise<Result> {
  const res = await request<AckResult<JoinSuccess>>((socket, ack) => socket.emit('room:join', { code, name }, ack));
  return res.ok ? onJoined(res) : { ok: false, error: res.error };
}

export type ResumeOutcome = 'ok' | 'gone' | 'unavailable';

/**
 * Ask the server for the seat `session` names. The server checks the token; nothing here can grant
 * a seat. 'gone' = the server rejected it (expired, invalid, room closed): it is forgotten here too.
 */
async function resumeWith(session: Session): Promise<ResumeOutcome> {
  const res = await request<AckResult<JoinSuccess & { results: MatchResults | null }>>((socket, ack) =>
    socket.emit('room:resume', { code: session.code, playerId: session.playerId, token: session.token }, ack),
  );
  if (!res.ok) {
    if (TRANSIENT_RESUME_ERRORS.has(res.error)) return 'unavailable';
    const tab = readSession();
    if (tab && tab.code === session.code && tab.playerId === session.playerId) writeSession(null);
    seats.remove(session.code, session.playerId);
    if (state.room?.code === session.code) set({ room: null, playerId: null, results: null, kicked: 'Your seat in this room expired' });
    return 'gone';
  }
  forgetCurrentSeatIfLeaving(session.code);
  writeSession(session); // this tab owns the seat now (newest connection wins on the server)
  rememberSeat(res.room, res.playerId, session.token);
  set({ room: res.room, playerId: res.playerId, results: res.results, kicked: null, serverOffset: res.room.serverNow - Date.now() });
  touchSeat(true);
  return 'ok';
}

/** Try to reclaim a seat in `code` using the session saved in this tab. */
export async function resumeRoom(code: string): Promise<boolean> {
  const session = readSession();
  if (!session || session.code !== code) return false;
  return (await resumeWith(session)) === 'ok';
}

/**
 * The seat this browser holds in `code` but this tab doesn't (e.g. the invite link reopened in a new
 * tab), if it's still within its reconnect window. Only ever offered, never resumed automatically.
 */
export function savedSeatFor(code: string): { name: string } | null {
  if (hasSessionFor(code)) return null;
  const seat = seats.get(code);
  return seat ? { name: seat.name } : null;
}

/** The player chose "Rejoin as …": reclaim this browser's saved seat in `code`. */
export async function rejoinSavedSeat(code: string): Promise<ResumeOutcome> {
  const seat = seats.get(code);
  if (!seat) return 'gone';
  return resumeWith({ code: seat.code, playerId: seat.playerId, token: seat.token });
}

export function hasSessionFor(code: string): boolean {
  return readSession()?.code === code;
}

export function leaveRoom(): void {
  if (state.room && state.playerId) seats.remove(state.room.code, state.playerId);
  getSocket().emit('room:leave');
  writeSession(null);
  gameFeed.reset();
  set({ room: null, playerId: null, results: null });
}

export function setReady(ready: boolean): void {
  getSocket().emit('lobby:ready', { ready });
}

/** Host only, lobby only. The server validates (10, 20 or 30). */
type Ack = { ok: true } | { ok: false; error: string };
const plain = (r: Ack): { ok: boolean; error?: string } => (r.ok ? { ok: true } : { ok: false, error: r.error });

export async function configureSession(rounds: number): Promise<{ ok: boolean; error?: string }> {
  return plain(await request<Ack>((socket, ack) => socket.emit('session:configure', { rounds }, ack)));
}

export async function startMatch(force: boolean): Promise<{ ok: boolean; error?: string }> {
  return plain(await request<Ack>((socket, ack) => socket.emit('lobby:start', { force }, ack)));
}

export async function requestRematch(): Promise<{ ok: boolean; error?: string }> {
  return plain(await request<Ack>((socket, ack) => socket.emit('room:rematch', ack)));
}

/** Read-only view of the store (debug hook for tests and support). */
export function getStoreState(): Readonly<StoreState> {
  return state;
}

export function clearKicked(): void {
  set({ kicked: null });
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Select a slice of the store. Components re-render only when the selected value changes. */
export function useStore<T>(selector: (s: StoreState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state), () => selector(state));
}
