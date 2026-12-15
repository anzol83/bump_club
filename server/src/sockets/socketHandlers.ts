import type { RoomManager } from '../rooms/RoomManager';
import type { Member, Room } from '../rooms/Room';
import type { JoinSuccess } from '../types/protocol';
import type { ClientSocket, IO } from '../types/io';
import { createLimits } from './rateLimit';
import { cleanCode, cleanInput, cleanName, isId, isObject, isToken } from './validation';

type AnyAck = (res: unknown) => void;

function safeAck(ack: unknown): AnyAck {
  return typeof ack === 'function' ? (ack as AnyAck) : () => {};
}

const MAX_STRIKES = 200;

export function registerSocketHandlers(io: IO, rooms: RoomManager): void {
  io.on('connection', (socket: ClientSocket) => {
    socket.data.roomCode = null;
    socket.data.playerId = null;
    socket.data.limits = createLimits();

    const limited = (bucket: 'input' | 'dash' | 'action' | 'ping' | 'active'): boolean => {
      if (socket.data.limits[bucket].take()) return false;
      // Persistent flooding gets the socket dropped.
      if (++socket.data.limits.strikes > MAX_STRIKES) socket.disconnect(true);
      return true;
    };

    const currentRoom = (): { room: Room; playerId: string } | null => {
      const { roomCode, playerId } = socket.data;
      if (!roomCode || !playerId) return null;
      const room = rooms.get(roomCode);
      if (!room || !room.members.has(playerId)) return null;
      return { room, playerId };
    };

    const attach = (room: Room, member: Member, token: string): JoinSuccess => {
      socket.data.roomCode = room.code;
      socket.data.playerId = member.id;
      void socket.join(room.code);
      return { room: room.publicState(), playerId: member.id, token };
    };

    /** Leave whatever room this socket is in (used before joining another). */
    const detach = (voluntary: boolean): void => {
      const { roomCode, playerId } = socket.data;
      if (!roomCode) return;
      const room = rooms.get(roomCode);
      void socket.leave(roomCode);
      socket.data.roomCode = null;
      socket.data.playerId = null;
      if (!room || !playerId) return;
      if (voluntary) room.removeMember(playerId);
      else room.handleDisconnect(playerId, socket.id);
      rooms.deleteIfEmpty(roomCode);
    };

    socket.on('room:create', (payload, rawAck) => {
      const ack = safeAck(rawAck);
      if (limited('action')) return ack({ ok: false, error: 'Slow down a little' });
      const name = isObject(payload) ? cleanName(payload.name) : null;
      if (!name) return ack({ ok: false, error: 'Names must be 1–16 letters, numbers or spaces' });

      detach(true);
      const room = rooms.create();
      if (!room) return ack({ ok: false, error: 'Server is busy — try again shortly' });
      const added = room.addMember(name, socket.id);
      if (typeof added === 'string') {
        rooms.delete(room.code);
        return ack({ ok: false, error: added });
      }
      ack({ ok: true, ...attach(room, added.member, added.token) });
    });

    socket.on('room:join', (payload, rawAck) => {
      const ack = safeAck(rawAck);
      if (limited('action')) return ack({ ok: false, error: 'Slow down a little' });
      if (!isObject(payload)) return ack({ ok: false, error: 'Invalid request' });
      const code = cleanCode(payload.code);
      if (!code) return ack({ ok: false, error: 'Room codes are 6 letters/numbers' });
      const name = cleanName(payload.name);
      if (!name) return ack({ ok: false, error: 'Names must be 1–16 letters, numbers or spaces' });

      const room = rooms.get(code);
      if (!room) return ack({ ok: false, error: 'Room not found — check the code' });

      // Duplicate join from the same socket (double click, retry): never create a second seat.
      const existing = currentRoom();
      if (existing && existing.room.code === code) return ack({ ok: false, error: 'You are already in this room' });

      const added = room.addMember(name, socket.id);
      if (typeof added === 'string') return ack({ ok: false, error: added });
      detach(true);
      ack({ ok: true, ...attach(room, added.member, added.token) });
    });

    socket.on('room:resume', (payload, rawAck) => {
      const ack = safeAck(rawAck);
      if (limited('action')) return ack({ ok: false, error: 'Slow down a little' });
      if (!isObject(payload)) return ack({ ok: false, error: 'Invalid request' });
      const code = cleanCode(payload.code);
      if (!code || !isId(payload.playerId) || !isToken(payload.token)) return ack({ ok: false, error: 'Invalid session' });
      const room = rooms.get(code);
      if (!room) return ack({ ok: false, error: 'Room not found' });

      // If another socket currently owns this seat, the newest connection wins.
      const prev = room.members.get(payload.playerId);
      const prevSocketId = prev?.socketId;

      const member = room.resume(payload.playerId, payload.token, socket.id);
      if (typeof member === 'string') return ack({ ok: false, error: member });

      if (prevSocketId && prevSocketId !== socket.id) {
        const old = io.sockets.sockets.get(prevSocketId);
        if (old) {
          old.data.roomCode = null;
          old.data.playerId = null;
          void old.leave(code);
          old.emit('room:kicked', 'You joined from another tab');
        }
      }
      if (socket.data.roomCode && socket.data.roomCode !== code) detach(true);
      ack({ ok: true, ...attach(room, member, payload.token), results: room.results });
    });

    socket.on('room:leave', () => {
      if (limited('action')) return;
      detach(true);
    });

    socket.on('lobby:ready', (payload) => {
      if (limited('action')) return;
      const ctx = currentRoom();
      if (!ctx || !isObject(payload) || typeof payload.ready !== 'boolean') return;
      ctx.room.setReady(ctx.playerId, payload.ready);
    });

    socket.on('session:configure', (payload, rawAck) => {
      const ack = safeAck(rawAck);
      if (limited('action')) return ack({ ok: false, error: 'Slow down a little' });
      const ctx = currentRoom();
      if (!ctx) return ack({ ok: false, error: 'You are not in a room' });
      if (!isObject(payload)) return ack({ ok: false, error: 'Invalid request' });
      const err = ctx.room.configure(ctx.playerId, payload.rounds);
      ack(err ? { ok: false, error: err } : { ok: true });
    });

    socket.on('player:active', () => {
      if (limited('active')) return;
      const ctx = currentRoom();
      if (ctx) ctx.room.markActive(ctx.playerId);
    });

    socket.on('lobby:start', (payload, rawAck) => {
      const ack = safeAck(rawAck);
      if (limited('action')) return ack({ ok: false, error: 'Slow down a little' });
      const ctx = currentRoom();
      if (!ctx) return ack({ ok: false, error: 'You are not in a room' });
      const force = isObject(payload) && payload.force === true;
      const err = ctx.room.start(ctx.playerId, force);
      ack(err ? { ok: false, error: err } : { ok: true });
    });

    socket.on('room:rematch', (rawAck) => {
      const ack = safeAck(rawAck);
      if (limited('action')) return ack({ ok: false, error: 'Slow down a little' });
      const ctx = currentRoom();
      if (!ctx) return ack({ ok: false, error: 'You are not in a room' });
      const err = ctx.room.rematch(ctx.playerId);
      ack(err ? { ok: false, error: err } : { ok: true });
    });

    socket.on('game:input', (payload) => {
      if (limited('input')) return;
      const ctx = currentRoom();
      const input = cleanInput(payload);
      if (!ctx || !input) return;
      ctx.room.input(ctx.playerId, input.x, input.y);
    });

    socket.on('game:dash', () => {
      if (limited('dash')) return;
      const ctx = currentRoom();
      if (!ctx) return;
      ctx.room.dash(ctx.playerId);
    });

    socket.on('net:ping', (rawAck) => {
      if (limited('ping')) return;
      safeAck(rawAck)(Date.now());
    });

    socket.on('disconnect', () => {
      detach(false);
    });
  });
}
