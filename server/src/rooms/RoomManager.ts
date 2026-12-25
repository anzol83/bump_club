import { randomInt } from 'node:crypto';
import { counters } from '../metrics';
import { reportError } from '../errors';
import { TICK_DT } from '../game/constants';
import type { IO } from '../types/io';
import { Room, type RoomJSON, type RoomTimings } from './Room';
import type { SessionStore } from './SessionStore';

/** Unambiguous characters only — no 0/O, 1/I/L. */
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 6;

const EMPTY_ROOM_TTL_MS = 60_000; // delete rooms nobody is connected to after 1 minute
const IDLE_ROOM_TTL_MS = 30 * 60_000; // delete rooms with no activity for 30 minutes
const SWEEP_INTERVAL_MS = 15_000;
const AFK_CHECK_MS = 1_000;
const PERSIST_DEBOUNCE_MS = 500;
/** Snapshots older than this are ignored on boot (seats would be long expired anyway). */
const MAX_SNAPSHOT_AGE_MS = 30 * 60_000;

export class RoomManager {
  private readonly rooms = new Map<string, Room>();
  private tickTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private afkTimer: NodeJS.Timeout | null = null;
  private persistTimer: NodeJS.Timeout | null = null;
  private saving: Promise<void> = Promise.resolve();
  private lastTick = 0;
  private accumulator = 0;

  constructor(
    private readonly io: IO,
    private readonly minPlayers: number,
    private readonly maxRooms: number,
    private readonly timings: RoomTimings,
    private readonly store: SessionStore | null = null,
  ) {}

  start(): void {
    this.lastTick = performance.now();
    // A single loop drives every room with a fixed timestep; timers drift, the accumulator absorbs it.
    this.tickTimer = setInterval(() => this.loop(), 1000 / 120);
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.afkTimer = setInterval(() => {
      const now = Date.now();
      for (const [code, room] of this.rooms) this.guard(code, 'AFK check', () => room.checkAfk(now));
    }, AFK_CHECK_MS);
  }

  /** Stop timers. Call `persistNow()` first if you want the latest state saved. */
  stop(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.afkTimer) clearInterval(this.afkTimer);
    if (this.persistTimer) clearTimeout(this.persistTimer);
    for (const room of this.rooms.values()) room.dispose();
    this.rooms.clear();
  }

  get count(): number {
    return this.rooms.size;
  }

  create(): Room | null {
    if (this.rooms.size >= this.maxRooms) return null;
    let code = '';
    for (let attempt = 0; attempt < 50; attempt++) {
      code = '';
      for (let i = 0; i < ROOM_CODE_LENGTH; i++) code += ROOM_CODE_ALPHABET[randomInt(ROOM_CODE_ALPHABET.length)];
      if (!this.rooms.has(code)) break;
    }
    if (this.rooms.has(code)) return null;
    const room = new Room(code, this.io, this.minPlayers, this.timings);
    this.adopt(room);
    return room;
  }

  private adopt(room: Room): void {
    room.onChange = () => this.schedulePersist();
    room.onAbandoned = () => {
      counters.abandonedLobbies++;
      this.delete(room.code);
    };
    this.rooms.set(room.code, room);
    room.checkAbandoned(); // a restored lobby nobody is back in yet
  }

  /** For metrics: rooms by phase, and how many members are connected and playing a round. */
  stats(): { total: number; byPhase: Record<string, number>; members: number; connected: number; inRound: number } {
    const byPhase: Record<string, number> = {};
    let members = 0;
    let connected = 0;
    let inRound = 0;
    for (const r of this.rooms.values()) {
      byPhase[r.phase] = (byPhase[r.phase] ?? 0) + 1;
      for (const m of r.members.values()) {
        members++;
        if (m.connected) connected++;
        if (r.isInRound(m.id)) inRound++;
      }
    }
    return { total: this.rooms.size, byPhase, members, connected, inRound };
  }

  /** Rooms created from one client address that still exist (per-client limits). */
  roomsHeldBy(key: string): number {
    let n = 0;
    for (const r of this.rooms.values()) if (r.creatorKey === key) n++;
    return n;
  }

  // ---------------------------------------------------------------- persistence

  private schedulePersist(): void {
    if (!this.store || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.persistNow();
    }, PERSIST_DEBOUNCE_MS);
  }

  /** Save every room now (also used on shutdown). Failures are logged, never thrown. */
  persistNow(): Promise<void> {
    if (!this.store) return Promise.resolve();
    const store = this.store;
    const data = { savedAt: Date.now(), rooms: [...this.rooms.values()].filter((r) => r.size > 0).map((r) => r.toJSON()) };
    this.saving = this.saving.then(() =>
      store.save(data).catch((e: Error) => console.warn(`[bump-club] could not save sessions (${store.kind}): ${e.message}`)),
    );
    return this.saving;
  }

  /** Load rooms saved before a restart. Returns how many were restored. */
  async restore(): Promise<number> {
    if (!this.store) return 0;
    let data: unknown;
    try {
      data = await this.store.load();
    } catch (e) {
      console.warn(`[bump-club] could not load saved sessions (${this.store.kind}): ${(e as Error).message}`);
      return 0;
    }
    const d = data as { savedAt?: number; rooms?: RoomJSON[] } | null;
    if (!d || !Array.isArray(d.rooms) || typeof d.savedAt !== 'number' || Date.now() - d.savedAt > MAX_SNAPSHOT_AGE_MS) return 0;
    let n = 0;
    for (const rj of d.rooms) {
      try {
        if (rj?.v !== 2 || this.rooms.has(rj.code) || !Array.isArray(rj.members) || rj.members.length === 0) continue;
        this.adopt(Room.restore(rj, this.io, this.timings));
        n++;
      } catch (e) {
        console.warn(`[bump-club] skipped a saved room: ${(e as Error).message}`);
      }
    }
    return n;
  }

  get(code: string): Room | undefined {
    return this.rooms.get(code);
  }

  delete(code: string): void {
    const room = this.rooms.get(code);
    if (!room) return;
    room.dispose();
    this.rooms.delete(code);
    this.schedulePersist();
  }

  /** Delete a room immediately if it has no members at all. */
  deleteIfEmpty(code: string): void {
    const room = this.rooms.get(code);
    if (room && room.size === 0) this.delete(code);
  }

  private loop(): void {
    const now = performance.now();
    let frame = (now - this.lastTick) / 1000;
    this.lastTick = now;
    if (frame > 0.25) frame = 0.25; // avoid a spiral of death after a long GC pause
    this.accumulator += frame;
    const wall = Date.now();
    let steps = 0;
    while (this.accumulator >= TICK_DT && steps < 8) {
      for (const [code, room] of this.rooms) this.guard(code, 'tick', () => room.tick(wall));
      this.accumulator -= TICK_DT;
      steps++;
    }
  }

  /**
   * Run one room's work in isolation: if it throws, only that room is closed (its players are told),
   * so one bug can't stop every other game on the server.
   */
  private guard(code: string, what: string, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.failRoom(code, what, e);
    }
  }

  private failRoom(code: string, what: string, err: unknown): void {
    reportError(`room ${code} (${what})`, err);
    counters.failedRooms++;
    try {
      this.io.to(code).emit('room:kicked', 'This room hit a server error and was closed — please start a new one');
      this.delete(code);
    } catch (e) {
      reportError(`closing room ${code}`, e);
      this.rooms.delete(code);
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const [code, room] of this.rooms) this.guard(code, 'sweep', () => this.sweepRoom(code, room, now));
  }

  private sweepRoom(code: string, room: Room, now: number): void {
    const emptyTooLong = room.emptySince !== null && room.connectedCount() === 0 && now - room.emptySince > EMPTY_ROOM_TTL_MS;
    const idleTooLong = now - room.lastActivity > IDLE_ROOM_TTL_MS;
    // A room whose players are all disconnected is kept while any seat is still reserved.
    const seatsHeld = [...room.members.values()].some((m) => !m.connected && (m.seatExpiresAt ?? 0) > now);
    if (room.size === 0 || (emptyTooLong && !seatsHeld) || idleTooLong) {
      if (idleTooLong) this.io.to(code).emit('room:kicked', 'Room closed due to inactivity');
      this.delete(code);
    }
  }
}
