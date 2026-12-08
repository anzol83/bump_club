/**
 * Wire protocol shared between server and client.
 * A copy of this file lives in client/src/types/protocol.ts — keep them in sync.
 */

export type RoomPhase = 'lobby' | 'countdown' | 'playing' | 'results';

/** 'duel' = exactly 2 players (smaller arena, shorter match). 'ffa' = 3–8 player free-for-all. */
export type MatchMode = 'duel' | 'ffa';

export type PlayerShape = 'circle' | 'square' | 'triangle' | 'diamond' | 'hexagon' | 'pentagon' | 'star' | 'octagon';

export interface PublicPlayer {
  id: string;
  name: string;
  color: string;
  shape: PlayerShape;
  ready: boolean;
  connected: boolean;
  isHost: boolean;
}

export interface RoomState {
  code: string;
  phase: RoomPhase;
  hostId: string;
  players: PublicPlayer[];
  minPlayers: number;
  maxPlayers: number;
  /** Incremented every match so clients can reset per-match state. */
  matchNumber: number;
}

/** One player entry inside a snapshot. Short keys keep packets small. */
export interface SnapPlayer {
  i: string; // id
  x: number;
  y: number;
  a: number; // facing angle (radians, 2dp)
  d: 0 | 1; // dashing
  k: 0 | 1; // knocked back (stunned)
  c: number; // dash cooldown remaining, 0..1
  e: 0 | 1; // alive
  dc: 0 | 1; // disconnected
}

export interface Snapshot {
  t: number; // server time ms
  ph: RoomPhase;
  m: MatchMode;
  r0: number; // arena radius at match start (clients scale the view to this)
  r: number; // current arena radius
  tr: number; // radius the arena is shrinking towards (== r when stable)
  el: number; // ms elapsed since match start (negative during countdown)
  p: SnapPlayer[];
}

export interface PlayerStats {
  id: string;
  name: string;
  color: string;
  shape: PlayerShape;
  placement: number;
  knockouts: number;
  hitsLanded: number;
  dashes: number;
  survivedMs: number;
}

export interface MatchResults {
  mode: MatchMode;
  winnerId: string | null;
  durationMs: number;
  stats: PlayerStats[];
}

export type GameEvent =
  | { type: 'countdown'; value: number }
  | { type: 'start' }
  | { type: 'hit'; x: number; y: number; by: string; target: string; power: number }
  | { type: 'bump'; x: number; y: number }
  | { type: 'dash'; id: string }
  | { type: 'eliminated'; id: string; by: string | null; x: number; y: number; remaining: number }
  | { type: 'shrink'; stage: number; seconds: number }
  | { type: 'winner'; id: string | null };

export interface Ack<T = Record<string, never>> {
  (res: ({ ok: true } & T) | { ok: false; error: string }): void;
}

export interface JoinSuccess {
  room: RoomState;
  playerId: string;
  token: string;
}

export interface ClientToServerEvents {
  'room:create': (payload: { name: string }, ack: Ack<JoinSuccess>) => void;
  'room:join': (payload: { code: string; name: string }, ack: Ack<JoinSuccess>) => void;
  'room:resume': (payload: { code: string; playerId: string; token: string }, ack: Ack<JoinSuccess & { results: MatchResults | null }>) => void;
  'room:leave': () => void;
  'room:rematch': (ack: Ack) => void;
  'lobby:ready': (payload: { ready: boolean }) => void;
  'lobby:start': (payload: { force: boolean }, ack: Ack) => void;
  'game:input': (payload: { x: number; y: number }) => void;
  'game:dash': () => void;
  'net:ping': (ack: (serverTime: number) => void) => void;
}

export interface ServerToClientEvents {
  'room:state': (state: RoomState) => void;
  'room:kicked': (reason: string) => void;
  'game:snapshot': (snap: Snapshot) => void;
  'game:event': (evt: GameEvent) => void;
  'game:results': (results: MatchResults) => void;
}
