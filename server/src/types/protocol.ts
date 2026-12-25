/**
 * Wire protocol shared between server and client.
 * A copy of this file lives in client/src/types/protocol.ts — keep them identical.
 */

/**
 * lobby          → waiting room, host picks the session length
 * countdown      → 3-2-1 before a round
 * playing        → a round is live
 * round_results  → between rounds: results on screen, next round starts automatically
 * paused         → between rounds, fewer than 2 players connected; resumes when someone returns
 * results        → session over: final leaderboard
 */
export type RoomPhase = 'lobby' | 'countdown' | 'playing' | 'round_results' | 'paused' | 'results';

/** 'duel' = exactly 2 players (smaller arena, shorter match). 'ffa' = 3–8 player free-for-all. */
export type MatchMode = 'duel' | 'ffa';

export type PlayerShape = 'circle' | 'square' | 'triangle' | 'diamond' | 'hexagon' | 'pentagon' | 'star' | 'octagon';

/** Session lengths the host can choose. */
export const SESSION_ROUND_OPTIONS = [10, 20, 30] as const;
export type SessionRounds = (typeof SESSION_ROUND_OPTIONS)[number];

export interface PublicPlayer {
  id: string;
  name: string;
  color: string;
  shape: PlayerShape;
  ready: boolean;
  /** Socket attached right now. A hidden tab stays connected. */
  connected: boolean;
  /** If disconnected: server time (ms) when the reserved seat expires. */
  seatExpiresAt: number | null;
  /** No meaningful input for 2 minutes. Informational only — never kicks or penalises. */
  afk: boolean;
  isHost: boolean;
  /** Original host while someone else is acting host. */
  isOriginalHost: boolean;
  /**
   * Playing the current round (countdown / playing only). A member who isn't is spectating it: they
   * watch, and play from the next round. Always false between rounds.
   */
  inRound: boolean;
}

/** One player's row in the session standings (server-calculated). */
export interface Standing {
  id: string;
  name: string;
  color: string;
  shape: PlayerShape;
  /** Overall position, 1 = leading. */
  rank: number;
  /** Total session points = placementPoints + knockouts. */
  points: number;
  placementPoints: number;
  /** Credited eliminations (1 point each). */
  knockouts: number;
  firsts: number;
  seconds: number;
  roundsPlayed: number;
  hitsLanded: number;
  dashes: number;
  survivedMs: number;
  /** Left the session (seat gone). Their points stay on the board. */
  left: boolean;
}

/** One player's line in a single round's results. */
export interface RoundLine {
  id: string;
  placement: number;
  placementPoints: number;
  knockouts: number;
  /** placementPoints + knockouts. */
  points: number;
  /** Session total after this round. */
  sessionPoints: number;
}

export interface RoundSummary {
  round: number;
  winnerId: string | null;
  /** Ordered by placement (1 first). */
  lines: RoundLine[];
}

export interface SessionState {
  /** Chosen length. Editable in the lobby by the host only, fixed once started. */
  rounds: SessionRounds;
  /** Round being played or just finished. 0 before the first round. */
  round: number;
  /** Server time when the next round starts (round_results only). */
  nextRoundAt: number | null;
  standings: Standing[];
  lastRound: RoundSummary | null;
}

export interface RoomState {
  code: string;
  phase: RoomPhase;
  hostId: string;
  players: PublicPlayer[];
  minPlayers: number;
  maxPlayers: number;
  /** Incremented every round so clients can reset per-round state. */
  matchNumber: number;
  session: SessionState;
  /** Server clock when this state was sent (lets clients show accurate countdowns). */
  serverNow: number;
  reconnectGraceMs: number;
  afkAfterMs: number;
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

/** Per-round stats for one player. All points are calculated by the server. */
export interface PlayerStats {
  id: string;
  name: string;
  color: string;
  shape: PlayerShape;
  /** Finishing position this round (1 = last one standing). */
  placement: number;
  /** +3 for 1st, +2 for 2nd, 0 otherwise (and 0 for players who left mid-round). */
  placementPoints: number;
  /** Credited eliminations of other players — 1 point each. */
  knockouts: number;
  /** placementPoints + knockouts. */
  points: number;
  hitsLanded: number;
  dashes: number;
  survivedMs: number;
  /** Left the room during this round. */
  left: boolean;
}

export interface MatchResults {
  mode: MatchMode;
  winnerId: string | null;
  durationMs: number;
  /** Ordered by placement. */
  stats: PlayerStats[];
}

/** Why a player left play: knocked/fell out of the arena, or left the room / seat expired. */
export type EliminationReason = 'ring' | 'left';

export type GameEvent =
  | { type: 'countdown'; value: number }
  | { type: 'start' }
  | { type: 'hit'; x: number; y: number; by: string; target: string; power: number }
  | { type: 'bump'; x: number; y: number }
  | { type: 'dash'; id: string }
  /** `by` is set only when the elimination is credited (and worth a point) to that player. */
  | { type: 'eliminated'; id: string; by: string | null; x: number; y: number; remaining: number; reason: EliminationReason }
  | { type: 'shrink'; stage: number; seconds: number }
  | { type: 'winner'; id: string | null };

/** Short notices for the room (toasts). Text is built on the client from these. */
export type RoomNotice =
  | { type: 'disconnected'; id: string; name: string }
  | { type: 'reconnected'; id: string; name: string }
  | { type: 'seat_expired'; id: string; name: string }
  | { type: 'left'; id: string; name: string }
  | { type: 'afk'; id: string; name: string }
  | { type: 'back'; id: string; name: string }
  | { type: 'host'; id: string; name: string; acting: boolean }
  | { type: 'paused' }
  | { type: 'resumed' }
  /** Someone joined after the session started. They watch any round in progress and play from the next one. */
  | { type: 'joined'; id: string; name: string }
  /** The round ended with nobody left from it to beat (players left): not scored, it is played again. */
  | { type: 'round_void'; round: number }
  | { type: 'session_complete'; winnerId: string | null };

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
  /** Host, final results → back to the lobby for a new session (scores reset). */
  'room:rematch': (ack: Ack) => void;
  'lobby:ready': (payload: { ready: boolean }) => void;
  /** Host only, lobby only. */
  'session:configure': (payload: { rounds: number }, ack: Ack) => void;
  /** Host only: starts the session (round 1). */
  'lobby:start': (payload: { force: boolean }, ack: Ack) => void;
  /** "I'm here" — clears AFK outside of live rounds (during a round only real input clears it). */
  'player:active': () => void;
  'game:input': (payload: { x: number; y: number }) => void;
  'game:dash': () => void;
  'net:ping': (ack: (serverTime: number) => void) => void;
}

export interface ServerToClientEvents {
  'room:state': (state: RoomState) => void;
  'room:kicked': (reason: string) => void;
  'room:notice': (notice: RoomNotice) => void;
  'game:snapshot': (snap: Snapshot) => void;
  'game:event': (evt: GameEvent) => void;
  'game:results': (results: MatchResults) => void;
}
