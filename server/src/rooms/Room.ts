import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { GameEngine } from '../game/GameEngine';
import { BROADCAST_EVERY, MAX_PLAYERS, PLAYER_COLORS, PLAYER_SHAPES } from '../game/constants';
import { Session, type SessionJSON } from '../session/Session';
import { sendSnapshot } from '../sockets/snapshotDelivery';
import type { IO } from '../types/io';
import type { MatchResults, PlayerShape, PublicPlayer, RoomNotice, RoomPhase, RoomState } from '../types/protocol';

/** Timing knobs (from config; tests shorten them). */
export interface RoomTimings {
  roundResultsMs: number;
  countdownMs: number;
  reconnectGraceMs: number;
  hostHandoffMs: number;
  afkAfterMs: number;
  /** A lobby with no session started and nobody connected is removed after this (default 120 s). */
  abandonedLobbyMs?: number;
}

export const DEFAULT_ABANDONED_LOBBY_MS = 120_000;

export interface Member {
  id: string;
  /** SHA-256 of the seat token. The raw token is only ever sent to its owner. */
  tokenHash: string;
  name: string;
  color: string;
  shape: PlayerShape;
  slot: number;
  socketId: string | null;
  connected: boolean;
  ready: boolean;
  joinedAt: number;
  /** Seat reservation after a disconnect. */
  seatTimer: NodeJS.Timeout | null;
  seatExpiresAt: number | null;
  /** Last meaningful input (movement, dash, lobby action). Drives AFK. */
  lastInputAt: number;
  afk: boolean;
}

export type RoomError =
  | 'Room is full'
  | 'That name is already taken in this room'
  | 'Only the host can do that'
  | 'Not enough players'
  | 'Not everyone is ready'
  | 'Choose 10, 20 or 30 rounds'
  | 'The session has already started'
  | 'The session is not over yet'
  | 'Invalid session';

interface MemberJSON {
  id: string;
  tokenHash: string;
  name: string;
  color: string;
  shape: PlayerShape;
  slot: number;
  ready: boolean;
  joinedAt: number;
  lastInputAt: number;
  afk: boolean;
}

export interface RoomJSON {
  v: 2;
  code: string;
  phase: RoomPhase;
  hostId: string;
  originalHostId: string | null;
  matchNumber: number;
  minPlayers: number;
  session: SessionJSON;
  members: MemberJSON[];
  lastActivity: number;
}

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

function tokenMatches(token: string, hash: string): boolean {
  const a = Buffer.from(hashToken(token), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * A room and its session state machine.
 *
 *   lobby ──start──▶ countdown ─▶ playing ─▶ round_results ──(5 s)──▶ countdown … ─▶ results
 *                                               │  ▲
 *                                   <2 connected ▼  │ someone reconnects
 *                                               paused
 *
 * Every transition is guarded by the current phase, and there is at most one transition timer.
 */
export class Room {
  readonly members = new Map<string, Member>();
  phase: RoomPhase = 'lobby';
  hostId = '';
  /** Set while the real host is away and someone else may be acting host. */
  originalHostId: string | null = null;
  engine: GameEngine | null = null;
  results: MatchResults | null = null;
  matchNumber = 0;
  session = new Session();
  nextRoundAt: number | null = null;
  lastActivity = Date.now();
  /** When the room last had zero connected members (for cleanup). */
  emptySince: number | null = null;
  /** Called after any state change worth persisting. */
  onChange: () => void = () => {};

  private tickCount = 0;
  /** Timestamp of the last regular snapshot (one per loop call, see tick()). */
  private lastSnapshotAt = -1;
  private transitionTimer: NodeJS.Timeout | null = null;
  private hostTimer: NodeJS.Timeout | null = null;
  /** Round number currently being played, or null. Guards against double-scoring. */
  private roundInProgress: number | null = null;
  /** Member currently being removed (so round-end logic can count who is really left). */
  private leavingId: string | null = null;
  /** Client address that created this room (per-client room limits). Not persisted. */
  creatorKey: string | null = null;
  /** Called when an abandoned lobby's time is up (the RoomManager deletes the room). */
  onAbandoned: (() => void) | null = null;
  private abandonTimer: NodeJS.Timeout | null = null;
  /**
   * Who plays the current round, fixed when it starts. During countdown/playing every other member is
   * spectating: the engine doesn't know them, so they can't move, dash, collide or score.
   */
  private roundPlayers: ReadonlySet<string> = new Set();

  constructor(
    readonly code: string,
    private readonly io: IO,
    readonly minPlayers: number,
    private readonly t: RoomTimings,
  ) {}

  // ---------------------------------------------------------------- membership

  get size(): number {
    return this.members.size;
  }

  connectedCount(): number {
    let n = 0;
    for (const m of this.members.values()) if (m.connected) n++;
    return n;
  }

  private connected(): Member[] {
    return [...this.members.values()].filter((m) => m.connected).sort((a, b) => a.slot - b.slot);
  }

  /** Playing the round on screen right now (countdown or playing). Anyone else in the room is watching it. */
  isInRound(id: string): boolean {
    return (this.phase === 'countdown' || this.phase === 'playing') && this.roundPlayers.has(id);
  }

  /** In the room while a round runs without being part of it (joined late, or was away when it started). */
  isSpectating(id: string): boolean {
    return (this.phase === 'countdown' || this.phase === 'playing') && this.members.has(id) && !this.roundPlayers.has(id);
  }

  /**
   * Returns the member plus the raw token (shown to the joiner once, stored only as a hash).
   * Open in every phase: someone joining while a round runs watches it and plays from the next round
   * (startRound() takes everyone connected). Nothing about the running session changes.
   */
  addMember(name: string, socketId: string): { member: Member; token: string } | RoomError {
    if (this.members.size >= MAX_PLAYERS) return 'Room is full'; // spectators count too
    const lower = name.toLocaleLowerCase();
    for (const m of this.members.values()) {
      if (m.name.toLocaleLowerCase() === lower) return 'That name is already taken in this room';
    }
    // Also names still on this session's board (players who left), so the board never shows two of one name.
    if (this.session.started && this.session.hasName(name)) return 'That name is already taken in this room';

    const usedSlots = new Set([...this.members.values()].map((m) => m.slot));
    let slot = 0;
    while (usedSlots.has(slot)) slot++;

    const token = randomBytes(24).toString('base64url');
    const now = Date.now();
    const member: Member = {
      id: randomBytes(6).toString('base64url'),
      tokenHash: hashToken(token),
      name,
      color: PLAYER_COLORS[slot % PLAYER_COLORS.length],
      shape: PLAYER_SHAPES[slot % PLAYER_SHAPES.length],
      slot,
      socketId,
      connected: true,
      ready: false,
      joinedAt: now,
      seatTimer: null,
      seatExpiresAt: null,
      lastInputAt: now,
      afk: false,
    };
    this.members.set(member.id, member);
    if (!this.hostId || !this.members.has(this.hostId)) this.hostId = member.id;
    if (member.id === this.hostId) member.ready = true;
    this.emptySince = null;
    if (this.phase !== 'lobby') {
      this.notice({ type: 'joined', id: member.id, name });
      // A session waiting for a second player carries on with the newcomer.
      if (this.phase === 'paused' && this.eligibleForNextRound().length >= 2) this.resumeFromPause();
    }
    this.checkAbandoned(); // someone joined: an abandoned lobby is wanted again
    this.touch();
    this.broadcastState();
    return { member, token };
  }

  /** Re-attach a socket to an existing seat (page refresh, network drop, server restart). */
  resume(playerId: string, token: string, socketId: string): Member | RoomError {
    const m = this.members.get(playerId);
    if (!m || !tokenMatches(token, m.tokenHash)) return 'Invalid session';
    const wasAway = !m.connected;
    const wasAfk = m.afk;
    const now = Date.now();
    if (m.seatTimer) clearTimeout(m.seatTimer);
    m.seatTimer = null;
    m.seatExpiresAt = null;
    m.socketId = socketId;
    m.connected = true;
    // Coming back is a deliberate act: the AFK clock restarts now, so time spent away (or
    // backgrounded) never flags the player AFK the moment they return.
    m.lastInputAt = now;
    m.afk = false;
    this.engine?.setConnected(m.id, true, now);
    this.emptySince = null;
    if (wasAway) this.notice({ type: 'reconnected', id: m.id, name: m.name });
    else if (wasAfk) this.notice({ type: 'back', id: m.id, name: m.name }); // same seat, newer tab

    if (this.originalHostId === m.id) {
      // The real host is back: they take control again.
      this.clearHostTimer();
      const changed = this.hostId !== m.id;
      this.hostId = m.id;
      this.originalHostId = null;
      m.ready = true;
      if (changed) this.notice({ type: 'host', id: m.id, name: m.name, acting: false });
    } else if (!this.memberConnected(this.hostId) && !this.hostTimer) {
      // Host is away and their recovery window already ran out with nobody to hand over to.
      this.assignActingHost();
    }

    if (this.phase === 'paused' && this.eligibleForNextRound().length >= 2) this.resumeFromPause();
    this.checkAbandoned(); // someone is back: cancel any pending removal
    this.touch();
    this.broadcastState();
    return m;
  }

  /** Socket dropped. Keep the seat (and score) for the reconnect window; never treat it as leaving. */
  handleDisconnect(playerId: string, socketId: string): void {
    const m = this.members.get(playerId);
    if (!m || m.socketId !== socketId) return; // stale socket — this seat already resumed elsewhere
    const now = Date.now();
    m.connected = false;
    m.socketId = null;
    m.afk = false; // disconnected is its own state, never shown as AFK
    m.seatExpiresAt = now + this.t.reconnectGraceMs;
    if (m.seatTimer) clearTimeout(m.seatTimer);
    m.seatTimer = setTimeout(() => this.removeMember(m.id, 'seat_expired'), this.t.reconnectGraceMs);
    this.engine?.setConnected(m.id, false, now);
    this.notice({ type: 'disconnected', id: m.id, name: m.name });

    if (this.hostId === m.id) this.startHostRecovery(m.id);
    if (this.connectedCount() === 0) this.emptySince = now;
    this.checkAbandoned();
    this.broadcastState();
  }

  /** Voluntary leave, or the reconnect window ran out. The seat is gone; session points stay on the board. */
  removeMember(playerId: string, why: 'left' | 'seat_expired' = 'left'): void {
    const m = this.members.get(playerId);
    if (!m) return;
    if (m.seatTimer) clearTimeout(m.seatTimer);
    this.leavingId = m.id;
    if (this.engine && (this.phase === 'countdown' || this.phase === 'playing')) this.engine.forfeit(m.id);
    this.leavingId = null;
    if (this.session.started) this.session.markLeft(m.id);
    this.members.delete(playerId);
    this.notice({ type: why === 'left' ? 'left' : 'seat_expired', id: m.id, name: m.name });

    if (this.originalHostId === playerId) {
      // The real host is gone for good — whoever is acting keeps it (or we pick someone).
      this.originalHostId = null;
      this.clearHostTimer();
      if (this.hostId === playerId) this.assignActingHost(false);
      else this.notice({ type: 'host', id: this.hostId, name: this.members.get(this.hostId)?.name ?? '', acting: false });
    } else if (this.hostId === playerId) {
      this.assignActingHost(false);
    }

    if (this.connectedCount() === 0) this.emptySince = this.emptySince ?? Date.now();

    // Not enough people left to keep a session going: end it with the rounds played so far.
    if (this.session.started && this.phase !== 'results' && this.phase !== 'lobby' && this.members.size < 2) {
      this.finishSession();
    }
    this.checkAbandoned();
    this.touch();
    this.broadcastState();
  }

  /**
   * A lobby where no session has started and nobody is connected is removed after
   * abandonedLobbyMs (120 s), so abandoned rooms don't hold a room slot for the whole 5-minute
   * reconnect window. Anyone coming back or joining in time cancels it. Started sessions keep the
   * full reconnect window for every seat.
   */
  checkAbandoned(): void {
    const abandoned = this.phase === 'lobby' && !this.session.started && this.members.size > 0 && this.connectedCount() === 0;
    if (!abandoned) {
      if (this.abandonTimer) clearTimeout(this.abandonTimer);
      this.abandonTimer = null;
      return;
    }
    if (this.abandonTimer) return;
    this.abandonTimer = setTimeout(() => {
      this.abandonTimer = null;
      const still = this.phase === 'lobby' && !this.session.started && this.connectedCount() === 0;
      if (still) this.onAbandoned?.();
    }, this.t.abandonedLobbyMs ?? DEFAULT_ABANDONED_LOBBY_MS);
  }

  private memberConnected(id: string): boolean {
    return !!this.members.get(id)?.connected;
  }

  private startHostRecovery(hostId: string): void {
    if (this.hostTimer) return; // one recovery timer at a time
    this.originalHostId = this.originalHostId ?? hostId;
    this.hostTimer = setTimeout(() => {
      this.hostTimer = null;
      if (this.memberConnected(this.hostId)) return; // host came back in time
      this.assignActingHost();
      this.broadcastState();
    }, this.t.hostHandoffMs);
  }

  private clearHostTimer(): void {
    if (this.hostTimer) clearTimeout(this.hostTimer);
    this.hostTimer = null;
  }

  /** Earliest-joined connected player becomes host. `acting` = the original host may still return. */
  private assignActingHost(acting = this.originalHostId !== null): void {
    const next = [...this.members.values()]
      .filter((m) => m.connected && m.id !== this.originalHostId)
      .sort((a, b) => a.joinedAt - b.joinedAt)[0];
    if (!next) {
      // Nobody online to take over. Keep the seat holder as host; the next player to reconnect gets it.
      if (!this.members.has(this.hostId)) this.hostId = [...this.members.values()].sort((a, b) => a.joinedAt - b.joinedAt)[0]?.id ?? '';
      return;
    }
    if (next.id === this.hostId) return;
    this.hostId = next.id;
    next.ready = true;
    this.notice({ type: 'host', id: next.id, name: next.name, acting });
  }

  // ---------------------------------------------------------------- activity / AFK

  /** Something the player deliberately did. Clears AFK. */
  private activity(m: Member, now = Date.now()): void {
    m.lastInputAt = now;
    this.lastActivity = now;
    if (m.afk) {
      m.afk = false;
      this.notice({ type: 'back', id: m.id, name: m.name });
      this.broadcastState();
    }
  }

  /** Client says "I'm here" (tap/keypress). During a live round only real game input counts (spectators: a tap). */
  markActive(playerId: string): void {
    const m = this.members.get(playerId);
    if (!m || this.isInRound(playerId)) return;
    this.activity(m);
  }

  /**
   * Called about once a second. AFK is informational: no kick, no forfeit, no score change.
   * Watching a round isn't being away: a spectator's AFK clock is held until the round ends, so it
   * starts fresh when they get to play.
   */
  checkAfk(now: number): void {
    let changed = false;
    for (const m of this.members.values()) {
      if (this.isSpectating(m.id)) {
        m.lastInputAt = Math.max(m.lastInputAt, now);
        continue;
      }
      if (m.connected && !m.afk && now - m.lastInputAt >= this.t.afkAfterMs) {
        m.afk = true;
        changed = true;
        this.notice({ type: 'afk', id: m.id, name: m.name });
      }
    }
    if (changed) this.broadcastState();
  }

  // ---------------------------------------------------------------- lobby

  setReady(playerId: string, ready: boolean): void {
    const m = this.members.get(playerId);
    if (!m) return;
    this.activity(m);
    if (this.phase !== 'lobby' || m.id === this.hostId || m.ready === ready) return;
    m.ready = ready;
    this.touch();
    this.broadcastState();
  }

  configure(playerId: string, rounds: unknown): RoomError | null {
    const m = this.members.get(playerId);
    if (!m || playerId !== this.hostId) return 'Only the host can do that';
    if (this.phase !== 'lobby' || this.session.started) return 'The session has already started';
    if (!this.session.configure(rounds)) return 'Choose 10, 20 or 30 rounds';
    this.activity(m);
    this.touch();
    this.broadcastState();
    return null;
  }

  /** Host starts the session: scores reset, round 1 begins. */
  start(playerId: string, force: boolean): RoomError | null {
    const m = this.members.get(playerId);
    if (!m || playerId !== this.hostId) return 'Only the host can do that';
    if (this.phase !== 'lobby') return 'The session has already started';
    const present = this.connected();
    if (present.length < this.minPlayers) return 'Not enough players';
    if (!force && present.some((p) => !p.ready)) return 'Not everyone is ready';
    this.activity(m);
    this.session.start(present.map((p) => ({ id: p.id, name: p.name, color: p.color, shape: p.shape, slot: p.slot })));
    this.results = null;
    this.startRound();
    return null;
  }

  /** Final results → lobby for a fresh session. Old scores are discarded. */
  rematch(playerId: string): RoomError | null {
    if (playerId !== this.hostId) return 'Only the host can do that';
    if (this.phase !== 'results') return 'The session is not over yet';
    this.clearTransition();
    this.phase = 'lobby';
    this.engine = null;
    this.results = null;
    this.session.reset();
    for (const m of this.members.values()) m.ready = m.id === this.hostId;
    this.touch();
    this.broadcastState();
    return null;
  }

  // ---------------------------------------------------------------- rounds

  /** Players who will take part in the next round: everyone connected. */
  private eligibleForNextRound(): Member[] {
    return this.connected();
  }

  private startRound(): void {
    if (this.phase !== 'lobby' && this.phase !== 'round_results' && this.phase !== 'paused') return;
    if (this.roundInProgress !== null) return; // a round is already running
    if (this.session.isComplete) return this.finishSession();
    const players = this.eligibleForNextRound();
    if (players.length < 2) return this.pause();

    this.clearTransition();
    const round = this.session.nextRound;
    for (const p of players) this.session.addPlayer({ id: p.id, name: p.name, color: p.color, shape: p.shape, slot: p.slot });
    this.roundInProgress = round;
    this.roundPlayers = new Set(players.map((p) => p.id));
    this.matchNumber++;
    this.phase = 'countdown';
    this.tickCount = 0;
    this.nextRoundAt = null;

    this.engine = new GameEngine(
      players.map((p) => ({ id: p.id, name: p.name, color: p.color, shape: p.shape })),
      {
        onEvent: (evt) => {
          if (evt.type === 'start' && this.phase === 'countdown') {
            this.phase = 'playing';
            this.broadcastState();
          }
          this.io.to(this.code).emit('game:event', evt);
        },
        onFinished: (results) => this.finishRound(round, results),
      },
      this.t.countdownMs,
    );
    this.touch();
    this.broadcastState();
    sendSnapshot(this.io, this.code, this.engine.snapshot(Date.now(), 'countdown'), { force: true });
  }

  private finishRound(round: number, results: MatchResults): void {
    if (this.roundInProgress !== round) return; // stale or duplicate finish
    this.roundInProgress = null;
    const stillHere = (id: string) => this.members.has(id) && id !== this.leavingId;
    const remaining = [...this.members.keys()].filter(stillHere).length;
    if (remaining < 2) {
      // Everyone else left: this round isn't scored (nobody to beat) and the session is over.
      return this.finishSession();
    }
    if ([...this.roundPlayers].filter(stillHere).length < 2) {
      // Everyone else in this round left, but the room still has players (spectators): nobody was
      // beaten, so the round isn't scored; it is played again with everyone here.
      const engine = this.engine;
      if (engine) sendSnapshot(this.io, this.code, engine.snapshot(Date.now(), 'round_results'), { force: true });
      this.notice({ type: 'round_void', round });
      this.phase = 'round_results';
      this.scheduleNextRound();
      this.touch();
      this.broadcastState();
      return;
    }
    const summary = this.session.recordRound(round, results);
    if (!summary) return;
    this.results = results;
    const engine = this.engine;
    // Final snapshot so every client sees the same end positions.
    if (engine) sendSnapshot(this.io, this.code, engine.snapshot(Date.now(), this.session.isComplete ? 'results' : 'round_results'), { force: true });
    this.io.to(this.code).emit('game:results', results);

    if (this.session.isComplete) return this.finishSession();
    this.phase = 'round_results';
    this.scheduleNextRound();
    this.touch();
    this.broadcastState();
  }

  private scheduleNextRound(): void {
    this.clearTransition();
    this.nextRoundAt = Date.now() + this.t.roundResultsMs;
    this.transitionTimer = setTimeout(() => {
      this.transitionTimer = null;
      if (this.phase !== 'round_results') return;
      this.startRound();
    }, this.t.roundResultsMs);
  }

  private clearTransition(): void {
    if (this.transitionTimer) clearTimeout(this.transitionTimer);
    this.transitionTimer = null;
    this.nextRoundAt = null;
  }

  private pause(): void {
    if (this.session.started && this.members.size < 2) return this.finishSession();
    this.clearTransition();
    this.engine = null;
    if (this.phase !== 'paused') {
      this.phase = 'paused';
      this.notice({ type: 'paused' });
    }
    this.touch();
    this.broadcastState();
  }

  private resumeFromPause(): void {
    if (this.phase !== 'paused') return;
    this.phase = 'round_results';
    this.notice({ type: 'resumed' });
    this.scheduleNextRound();
  }

  private finishSession(): void {
    this.clearTransition();
    this.roundInProgress = null;
    this.engine = null;
    this.phase = 'results';
    const top = this.session.standings()[0];
    this.notice({ type: 'session_complete', winnerId: top?.id ?? null });
    this.touch();
    this.broadcastState();
  }

  // ---------------------------------------------------------------- gameplay

  input(playerId: string, x: number, y: number): void {
    if (this.phase !== 'playing' && this.phase !== 'countdown') return;
    const m = this.members.get(playerId);
    if (!m || !this.isInRound(playerId)) return; // spectators can't steer (and it isn't activity)
    this.engine?.setInput(playerId, x, y);
    // A zero vector is what a hidden tab sends — it is not "meaningful" input.
    if (x !== 0 || y !== 0) this.activity(m);
  }

  dash(playerId: string): void {
    if (this.phase !== 'playing') return;
    const m = this.members.get(playerId);
    if (!m || !this.isInRound(playerId)) return; // spectators can't dash
    this.engine?.requestDash(playerId);
    this.activity(m);
  }

  /** Called by RoomManager at the fixed tick rate. */
  tick(nowMs: number): void {
    if (!this.engine || (this.phase !== 'countdown' && this.phase !== 'playing')) return;
    const engine = this.engine;
    engine.step(nowMs);
    if (engine.isFinished || this.engine !== engine) return;
    this.tickCount++;
    // One snapshot per loop call: catch-up steps after a server stall share the same timestamp, and
    // repeating it would only add traffic (the client can't interpolate between equal timestamps).
    if (this.tickCount % BROADCAST_EVERY === 0 && nowMs !== this.lastSnapshotAt) {
      this.lastSnapshotAt = nowMs;
      // Never lost to a preceding game event; at most one waiting per slow connection (see sendSnapshot).
      sendSnapshot(this.io, this.code, engine.snapshot(nowMs, this.phase));
    }
  }

  // ---------------------------------------------------------------- state

  touch(): void {
    this.lastActivity = Date.now();
  }

  private notice(n: RoomNotice): void {
    this.io.to(this.code).emit('room:notice', n);
  }

  publicState(): RoomState {
    const players: PublicPlayer[] = [...this.members.values()]
      .sort((a, b) => a.slot - b.slot)
      .map((m) => ({
        id: m.id,
        name: m.name,
        color: m.color,
        shape: m.shape,
        ready: m.ready,
        connected: m.connected,
        seatExpiresAt: m.connected ? null : m.seatExpiresAt,
        afk: m.connected && m.afk,
        isHost: m.id === this.hostId,
        isOriginalHost: this.originalHostId === m.id && this.hostId !== m.id,
        inRound: this.isInRound(m.id),
      }));
    return {
      code: this.code,
      phase: this.phase,
      hostId: this.hostId,
      players,
      minPlayers: this.minPlayers,
      maxPlayers: MAX_PLAYERS,
      matchNumber: this.matchNumber,
      session: {
        rounds: this.session.rounds,
        round: this.roundInProgress ?? this.session.completedRounds,
        nextRoundAt: this.nextRoundAt,
        standings: this.session.started ? this.session.standings() : [],
        lastRound: this.session.lastRound,
      },
      serverNow: Date.now(),
      reconnectGraceMs: this.t.reconnectGraceMs,
      afkAfterMs: this.t.afkAfterMs,
    };
  }

  broadcastState(): void {
    this.io.to(this.code).emit('room:state', this.publicState());
    this.onChange();
  }

  // ---------------------------------------------------------------- persistence

  toJSON(): RoomJSON {
    return {
      v: 2,
      code: this.code,
      phase: this.phase,
      hostId: this.hostId,
      originalHostId: this.originalHostId,
      matchNumber: this.matchNumber,
      minPlayers: this.minPlayers,
      session: this.session.toJSON(),
      lastActivity: this.lastActivity,
      members: [...this.members.values()].map((m) => ({
        id: m.id,
        tokenHash: m.tokenHash,
        name: m.name,
        color: m.color,
        shape: m.shape,
        slot: m.slot,
        ready: m.ready,
        joinedAt: m.joinedAt,
        lastInputAt: m.lastInputAt,
        afk: m.afk,
      })),
    };
  }

  /**
   * Rebuild a room after a server restart. Everyone starts disconnected with a fresh reconnect window.
   * A round that was being played is not scored; the session resumes at that round once 2 players are back.
   */
  static restore(j: RoomJSON, io: IO, t: RoomTimings): Room {
    const room = new Room(j.code, io, j.minPlayers, t);
    room.session = Session.fromJSON(j.session);
    room.matchNumber = j.matchNumber;
    room.lastActivity = Date.now();
    room.emptySince = Date.now();
    const now = Date.now();
    for (const mj of j.members) {
      const m: Member = {
        ...mj,
        socketId: null,
        connected: false,
        afk: false,
        seatTimer: null,
        seatExpiresAt: now + t.reconnectGraceMs,
        lastInputAt: now,
      };
      m.seatTimer = setTimeout(() => room.removeMember(m.id, 'seat_expired'), t.reconnectGraceMs);
      room.members.set(m.id, m);
    }
    room.hostId = room.members.has(j.hostId) ? j.hostId : ([...room.members.keys()][0] ?? '');
    room.originalHostId = j.originalHostId && room.members.has(j.originalHostId) ? j.originalHostId : null;
    if (j.phase === 'lobby' || !room.session.started) room.phase = 'lobby';
    else if (j.phase === 'results' || room.session.isComplete) room.phase = 'results';
    else room.phase = 'paused';
    if (room.hostId) room.startHostRecovery(room.hostId);
    return room;
  }

  dispose(): void {
    for (const m of this.members.values()) if (m.seatTimer) clearTimeout(m.seatTimer);
    if (this.abandonTimer) clearTimeout(this.abandonTimer);
    this.abandonTimer = null;
    this.clearTransition();
    this.clearHostTimer();
    this.members.clear();
    this.engine = null;
  }
}
