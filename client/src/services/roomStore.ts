import { useSyncExternalStore } from 'react';
import { getSocket } from './socket';
import { gameFeed } from '../game/SnapshotBuffer';
import { clearToasts, pushToast } from './toasts';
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

const SESSION_KEY = 'bump-club:session';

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

  // Switching tabs never leaves the room. But a phone may suspend the page long enough for the
  // connection to drop; when the page is visible again, reconnect straight away instead of waiting
  // for the next back-off attempt (the 'connect' handler above then reclaims the seat).
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !socket.connected) socket.connect();
  });
  window.addEventListener('online', () => {
    if (!socket.connected) socket.connect();
  });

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
  });
  socket.on('game:results', (results) => set({ results }));
  socket.on('room:kicked', (reason) => {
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
    case 'session_complete':
      return n.winnerId === state.playerId ? 'Session over · you win!' : `Session over · ${nameOf(n.winnerId)} wins`;
  }
}

type Result = { ok: true; code: string } | { ok: false; error: string };

function onJoined(res: JoinSuccess): Result {
  writeSession({ code: res.room.code, playerId: res.playerId, token: res.token });
  gameFeed.reset();
  set({ room: res.room, playerId: res.playerId, results: null, kicked: null, serverOffset: res.room.serverNow - Date.now() });
  return { ok: true, code: res.room.code };
}

function withTimeout<T>(p: Promise<T>, ms = 8000): Promise<T | { ok: false; error: string }> {
  return Promise.race([p, new Promise<{ ok: false; error: string }>((r) => setTimeout(() => r({ ok: false, error: 'Server did not respond — check your connection' }), ms))]);
}

type AckResult<T> = ({ ok: true } & T) | { ok: false; error: string };

export async function createRoom(name: string): Promise<Result> {
  const socket = getSocket();
  const res = await withTimeout(new Promise<AckResult<JoinSuccess>>((resolve) => socket.emit('room:create', { name }, resolve)));
  return res.ok ? onJoined(res) : { ok: false, error: res.error };
}

export async function joinRoom(code: string, name: string): Promise<Result> {
  const socket = getSocket();
  const res = await withTimeout(new Promise<AckResult<JoinSuccess>>((resolve) => socket.emit('room:join', { code, name }, resolve)));
  return res.ok ? onJoined(res) : { ok: false, error: res.error };
}

/** Try to reclaim a seat in `code` using the session saved in this tab. */
export async function resumeRoom(code: string): Promise<boolean> {
  const session = readSession();
  if (!session || session.code !== code) return false;
  const socket = getSocket();
  const res = await withTimeout(
    new Promise<AckResult<JoinSuccess & { results: MatchResults | null }>>((resolve) =>
      socket.emit('room:resume', { code: session.code, playerId: session.playerId, token: session.token }, resolve),
    ),
  );
  if (!res.ok) {
    if (res.error !== 'Server did not respond — check your connection') {
      writeSession(null);
      if (state.room?.code === code) set({ room: null, playerId: null, results: null, kicked: 'Your seat in this room expired' });
    }
    return false;
  }
  set({ room: res.room, playerId: res.playerId, results: res.results, kicked: null, serverOffset: res.room.serverNow - Date.now() });
  return true;
}

export function hasSessionFor(code: string): boolean {
  return readSession()?.code === code;
}

export function leaveRoom(): void {
  getSocket().emit('room:leave');
  writeSession(null);
  gameFeed.reset();
  set({ room: null, playerId: null, results: null });
}

export function setReady(ready: boolean): void {
  getSocket().emit('lobby:ready', { ready });
}

/** Host only, lobby only. The server validates (10, 20 or 30). */
export function configureSession(rounds: number): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => getSocket().emit('session:configure', { rounds }, (r) => resolve(r.ok ? { ok: true } : { ok: false, error: r.error })));
}

export function startMatch(force: boolean): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => getSocket().emit('lobby:start', { force }, (r) => resolve(r.ok ? { ok: true } : { ok: false, error: r.error })));
}

export function requestRematch(): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => getSocket().emit('room:rematch', (r) => resolve(r.ok ? { ok: true } : { ok: false, error: r.error })));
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
