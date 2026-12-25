/**
 * A real in-process Socket.IO server (the production handlers and RoomManager) plus real clients,
 * for tests of rate limits, per-client limits and crash isolation.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import { io as connect, type Socket } from 'socket.io-client';
import { RoomManager } from '../../src/rooms/RoomManager';
import { registerSocketHandlers, type HandlerOptions } from '../../src/sockets/socketHandlers';
import type { IO } from '../../src/types/io';
import type { RoomTimings } from '../../src/rooms/Room';

export const TEST_TIMINGS: RoomTimings = { roundResultsMs: 200, countdownMs: 300, reconnectGraceMs: 5000, hostHandoffMs: 5000, afkAfterMs: 60_000 };

export interface Harness {
  url: string;
  io: IO;
  rooms: RoomManager;
  /**
   * `ip`: arrive as Render delivers a player at that address (Cloudflare's CF-Connecting-IP, and
   * X-Forwarded-For "client, Cloudflare edge"). `headers`: send exactly these instead.
   */
  client(opts?: { ip?: string; headers?: Record<string, string>; reconnection?: boolean }): Promise<Socket>;
  close(): Promise<void>;
}

/** What Render passes to the app for a player at `ip` (Cloudflare edge 162.158.0.1, then Render's proxy). */
export const renderHeaders = (ip: string) => ({ 'cf-connecting-ip': ip, 'x-forwarded-for': `${ip}, 162.158.0.1` });

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const ack = <T = any>(s: Socket, ev: string, payload?: unknown): Promise<T> =>
  new Promise((r) => (payload === undefined ? s.emit(ev, r) : s.emit(ev, payload, r)));

export async function boot(opts: { maxRooms?: number; timings?: Partial<RoomTimings>; handlers?: HandlerOptions } = {}): Promise<Harness> {
  const http = createServer();
  const io: IO = new Server(http, { cors: { origin: '*' }, pingInterval: 10_000, pingTimeout: 8_000 }) as IO;
  const rooms = new RoomManager(io, 2, opts.maxRooms ?? 50, { ...TEST_TIMINGS, ...opts.timings }, null);
  registerSocketHandlers(io, rooms, opts.handlers);
  rooms.start();
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const clients: Socket[] = [];
  return {
    url,
    io,
    rooms,
    async client({ ip, headers, reconnection = false } = {}) {
      const s = connect(url, {
        transports: ['websocket'],
        forceNew: true,
        reconnection,
        reconnectionDelay: 100,
        extraHeaders: headers ?? (ip ? renderHeaders(ip) : undefined),
      });
      clients.push(s);
      await new Promise<void>((resolve, reject) => {
        s.once('connect', () => resolve());
        s.once('connect_error', (e) => reject(e));
      });
      return s;
    },
    async close() {
      for (const s of clients) s.close();
      rooms.stop();
      await new Promise<void>((r) => io.close(() => r()));
      await new Promise<void>((r) => http.close(() => r()));
    },
  };
}
