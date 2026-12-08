import { randomInt } from 'node:crypto';
import { TICK_DT } from '../game/constants';
import type { IO } from '../types/io';
import { Room } from './Room';

/** Unambiguous characters only — no 0/O, 1/I/L. */
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 6;

const EMPTY_ROOM_TTL_MS = 60_000; // delete rooms nobody is connected to after 1 minute
const IDLE_ROOM_TTL_MS = 30 * 60_000; // delete rooms with no activity for 30 minutes
const SWEEP_INTERVAL_MS = 15_000;

export class RoomManager {
  private readonly rooms = new Map<string, Room>();
  private tickTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private lastTick = 0;
  private accumulator = 0;

  constructor(
    private readonly io: IO,
    private readonly minPlayers: number,
    private readonly maxRooms: number,
  ) {}

  start(): void {
    this.lastTick = performance.now();
    // A single loop drives every room with a fixed timestep; timers drift, the accumulator absorbs it.
    this.tickTimer = setInterval(() => this.loop(), 1000 / 120);
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
  }

  stop(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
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
    const room = new Room(code, this.io, this.minPlayers);
    this.rooms.set(code, room);
    return room;
  }

  get(code: string): Room | undefined {
    return this.rooms.get(code);
  }

  delete(code: string): void {
    const room = this.rooms.get(code);
    if (!room) return;
    room.dispose();
    this.rooms.delete(code);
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
      for (const room of this.rooms.values()) room.tick(wall);
      this.accumulator -= TICK_DT;
      steps++;
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const [code, room] of this.rooms) {
      const emptyTooLong = room.emptySince !== null && room.connectedCount() === 0 && now - room.emptySince > EMPTY_ROOM_TTL_MS;
      const idleTooLong = now - room.lastActivity > IDLE_ROOM_TTL_MS;
      if (room.size === 0 || emptyTooLong || idleTooLong) {
        if (idleTooLong) this.io.to(code).emit('room:kicked', 'Room closed due to inactivity');
        this.delete(code);
      }
    }
  }
}
