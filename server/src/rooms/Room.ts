import { randomBytes } from 'node:crypto';
import { GameEngine } from '../game/GameEngine';
import { BROADCAST_EVERY, LOBBY_DISCONNECT_GRACE_MS, MAX_PLAYERS, PLAYER_COLORS, PLAYER_SHAPES } from '../game/constants';
import type { IO } from '../types/io';
import type {
  MatchResults,
  PlayerShape,
  PublicPlayer,
  RoomPhase,
  RoomState,
} from '../types/protocol';

export interface Member {
  id: string;
  token: string;
  name: string;
  color: string;
  shape: PlayerShape;
  slot: number;
  socketId: string | null;
  connected: boolean;
  ready: boolean;
  joinedAt: number;
  removeTimer: NodeJS.Timeout | null;
}

export type RoomError =
  | 'Room is full'
  | 'Match already in progress'
  | 'That name is already taken in this room'
  | 'Only the host can do that'
  | 'Not enough players'
  | 'Not everyone is ready'
  | 'Invalid session';

export class Room {
  readonly members = new Map<string, Member>();
  phase: RoomPhase = 'lobby';
  hostId = '';
  engine: GameEngine | null = null;
  results: MatchResults | null = null;
  matchNumber = 0;
  lastActivity = Date.now();
  /** When the room last had zero connected members (for cleanup). */
  emptySince: number | null = null;
  private tickCount = 0;

  constructor(
    readonly code: string,
    private readonly io: IO,
    readonly minPlayers: number,
  ) {}

  // ---------- membership ----------

  get size(): number {
    return this.members.size;
  }

  connectedCount(): number {
    let n = 0;
    for (const m of this.members.values()) if (m.connected) n++;
    return n;
  }

  addMember(name: string, socketId: string): Member | RoomError {
    if (this.phase !== 'lobby') return 'Match already in progress';
    if (this.members.size >= MAX_PLAYERS) return 'Room is full';
    const lower = name.toLocaleLowerCase();
    for (const m of this.members.values()) {
      if (m.name.toLocaleLowerCase() === lower) return 'That name is already taken in this room';
    }

    const usedSlots = new Set([...this.members.values()].map((m) => m.slot));
    let slot = 0;
    while (usedSlots.has(slot)) slot++;

    const member: Member = {
      id: randomBytes(6).toString('base64url'),
      token: randomBytes(18).toString('base64url'),
      name,
      color: PLAYER_COLORS[slot % PLAYER_COLORS.length],
      shape: PLAYER_SHAPES[slot % PLAYER_SHAPES.length],
      slot,
      socketId,
      connected: true,
      ready: false,
      joinedAt: Date.now(),
      removeTimer: null,
    };
    this.members.set(member.id, member);
    if (!this.hostId || !this.members.has(this.hostId)) this.hostId = member.id;
    if (member.id === this.hostId) member.ready = true;
    this.touch();
    this.broadcastState();
    return member;
  }

  /** Re-attach a socket to an existing member (page refresh, brief network drop). */
  resume(playerId: string, token: string, socketId: string): Member | RoomError {
    const m = this.members.get(playerId);
    if (!m || m.token !== token) return 'Invalid session';
    if (m.removeTimer) {
      clearTimeout(m.removeTimer);
      m.removeTimer = null;
    }
    m.socketId = socketId;
    m.connected = true;
    this.engine?.setConnected(m.id, true, Date.now());
    this.emptySince = null;
    this.touch();
    this.broadcastState();
    return m;
  }

  handleDisconnect(playerId: string, socketId: string): void {
    const m = this.members.get(playerId);
    if (!m || m.socketId !== socketId) return; // stale socket — member already resumed elsewhere
    m.connected = false;
    m.socketId = null;

    if (this.phase === 'countdown' || this.phase === 'playing') {
      // Keep them in the match; the engine eliminates them after its grace period.
      this.engine?.setConnected(m.id, false, Date.now());
    } else {
      // Lobby/results: drop them after a short grace so a page refresh can reclaim the seat.
      m.removeTimer = setTimeout(() => this.removeMember(m.id), LOBBY_DISCONNECT_GRACE_MS);
    }

    if (this.hostId === m.id) this.transferHost();
    if (this.connectedCount() === 0) this.emptySince = Date.now();
    this.broadcastState();
  }

  /** Voluntary leave or timed-out disconnect. */
  removeMember(playerId: string): void {
    const m = this.members.get(playerId);
    if (!m) return;
    if (m.removeTimer) clearTimeout(m.removeTimer);
    if (this.engine && (this.phase === 'countdown' || this.phase === 'playing')) {
      this.engine.forfeit(m.id);
    }
    this.members.delete(playerId);
    if (this.hostId === playerId) this.transferHost();
    if (this.connectedCount() === 0) this.emptySince = this.emptySince ?? Date.now();
    this.touch();
    this.broadcastState();
  }

  private transferHost(): void {
    const candidates = [...this.members.values()]
      .filter((m) => m.connected && m.id !== this.hostId)
      .sort((a, b) => a.joinedAt - b.joinedAt);
    const next = candidates[0] ?? [...this.members.values()].find((m) => m.id !== this.hostId);
    if (next) {
      this.hostId = next.id;
      next.ready = true;
    } else if (!this.members.has(this.hostId)) {
      this.hostId = '';
    }
  }

  // ---------- lobby ----------

  setReady(playerId: string, ready: boolean): void {
    if (this.phase !== 'lobby') return;
    const m = this.members.get(playerId);
    if (!m || m.id === this.hostId) return;
    if (m.ready === ready) return;
    m.ready = ready;
    this.touch();
    this.broadcastState();
  }

  start(playerId: string, force: boolean): RoomError | null {
    if (playerId !== this.hostId) return 'Only the host can do that';
    if (this.phase !== 'lobby') return 'Match already in progress';
    const present = [...this.members.values()].filter((m) => m.connected);
    if (present.length < this.minPlayers) return 'Not enough players';
    if (!force && present.some((m) => !m.ready)) return 'Not everyone is ready';

    // Anyone still in their lobby-disconnect grace period is dropped before the match.
    for (const m of [...this.members.values()]) if (!m.connected) this.removeMember(m.id);

    this.matchNumber++;
    this.results = null;
    this.phase = 'countdown';
    this.tickCount = 0;
    const participants = [...this.members.values()]
      .sort((a, b) => a.slot - b.slot)
      .map((m) => ({ id: m.id, name: m.name, color: m.color, shape: m.shape }));

    this.engine = new GameEngine(participants, {
      onEvent: (evt) => {
        if (evt.type === 'start') {
          this.phase = 'playing';
          this.broadcastState();
        }
        this.io.to(this.code).emit('game:event', evt);
      },
      onFinished: (results) => {
        this.results = results;
        this.phase = 'results';
        // Send a final snapshot so every client sees the same end positions.
        this.io.to(this.code).emit('game:snapshot', this.engine!.snapshot(Date.now(), 'results'));
        this.io.to(this.code).emit('game:results', results);
        for (const m of this.members.values()) {
          if (!m.connected && !m.removeTimer) {
            m.removeTimer = setTimeout(() => this.removeMember(m.id), LOBBY_DISCONNECT_GRACE_MS);
          }
        }
        this.broadcastState();
      },
    });
    this.touch();
    this.broadcastState();
    this.io.to(this.code).emit('game:snapshot', this.engine.snapshot(Date.now(), 'countdown'));
    return null;
  }

  rematch(playerId: string): RoomError | null {
    if (playerId !== this.hostId) return 'Only the host can do that';
    if (this.phase !== 'results') return 'Match already in progress';
    this.phase = 'lobby';
    this.engine = null;
    for (const m of [...this.members.values()]) {
      if (!m.connected) this.removeMember(m.id);
      else m.ready = m.id === this.hostId;
    }
    this.touch();
    this.broadcastState();
    return null;
  }

  // ---------- gameplay ----------

  input(playerId: string, x: number, y: number): void {
    if (this.phase !== 'playing' && this.phase !== 'countdown') return;
    this.engine?.setInput(playerId, x, y);
    this.lastActivity = Date.now();
  }

  dash(playerId: string): void {
    if (this.phase !== 'playing') return;
    this.engine?.requestDash(playerId);
    this.lastActivity = Date.now();
  }

  /** Called by RoomManager at the fixed tick rate. */
  tick(nowMs: number): void {
    if (!this.engine || (this.phase !== 'countdown' && this.phase !== 'playing')) return;
    this.engine.step(nowMs);
    if (this.engine.isFinished) return;
    this.tickCount++;
    if (this.tickCount % BROADCAST_EVERY === 0) {
      // Volatile: if a client's buffer is backed up, skip this snapshot rather than queueing stale state.
      this.io.to(this.code).volatile.emit('game:snapshot', this.engine.snapshot(nowMs, this.phase));
    }
  }

  // ---------- state ----------

  touch(): void {
    this.lastActivity = Date.now();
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
        isHost: m.id === this.hostId,
      }));
    return {
      code: this.code,
      phase: this.phase,
      hostId: this.hostId,
      players,
      minPlayers: this.minPlayers,
      maxPlayers: MAX_PLAYERS,
      matchNumber: this.matchNumber,
    };
  }

  broadcastState(): void {
    this.io.to(this.code).emit('room:state', this.publicState());
  }

  dispose(): void {
    for (const m of this.members.values()) if (m.removeTimer) clearTimeout(m.removeTimer);
    this.members.clear();
    this.engine = null;
  }
}
