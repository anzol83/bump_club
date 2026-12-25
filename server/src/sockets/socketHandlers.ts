import type { RoomManager } from '../rooms/RoomManager';
import { counters } from '../metrics';
import type { Member, Room } from '../rooms/Room';
import type { JoinSuccess } from '../types/protocol';
import type { ClientSocket, IO } from '../types/io';
import { reportError } from '../errors';
import { ClientLimits, resolveClient } from './clientLimits';
import type { IncomingMessage } from 'node:http';
import { createLimits } from './rateLimit';
import { cleanCode, cleanInput, cleanName, isId, isObject, isToken } from './validation';

type AnyAck = (res: unknown) => void;

function safeAck(ack: unknown): AnyAck {
  return typeof ack === 'function' ? (ack as AnyAck) : () => {};
}

/** Strikes (draining at STRIKE_DECAY_PER_SECOND) before a flooding connection is dropped. */
export const MAX_STRIKES = 200;

/** Optional wiring: per-client limits and the idle-connection timeout (see config.ts). */
export interface HandlerOptions {
  clientLimits?: ClientLimits;
  /** Close a connection that has been in no room for this long. 0 or unset = never. */
  idleSocketMs?: number;
  trustProxyHops?: number;
  /** Edge header with the client's address (see ClientLimitConfig.clientIpHeader). */
  clientIpHeader?: string;
}

/** A raw handshake admitted by the per-client limit, waiting to become a connection. */
type AdmittedRequest = IncomingMessage & { bumpClient?: { key: string; timer: NodeJS.Timeout } };

export function registerSocketHandlers(io: IO, rooms: RoomManager, opts: HandlerOptions = {}): void {
  const limits = opts.clientLimits ?? null;
  const hops = opts.trustProxyHops ?? limits?.cfg.trustProxyHops ?? 2;
  const ipHeader = opts.clientIpHeader ?? limits?.cfg.clientIpHeader ?? '';

  // The hard per-client ceiling, applied to every raw connection at its handshake, including ones
  // that never send the Socket.IO connect packet (those would otherwise never reach io.use below).
  if (limits?.cfg.enabled && io.engine) {
    const engine = io.engine as unknown as {
      opts: { allowRequest?: (req: IncomingMessage, cb: (err: string | null | undefined, ok: boolean) => void) => void };
      on(ev: 'connection', fn: (raw: { request: AdmittedRequest; once(ev: 'close', fn: () => void): void }) => void): void;
    };
    const previous = engine.opts.allowRequest;
    engine.opts.allowRequest = (req: AdmittedRequest, cb) => {
      const admit = () => {
        const key = resolveClient(req.headers, req.socket?.remoteAddress ?? '', hops, ipHeader).key;
        const refused = limits.admitEngine(key);
        if (refused) {
          counters.refusedConnections++;
          return cb(refused, false);
        }
        // Released when the connection opens, or after 10 s if the handshake never completes.
        req.bumpClient = { key, timer: setTimeout(() => limits.engineAbandoned(key), 10_000).unref() };
        cb(null, true);
      };
      if (!previous) return admit();
      previous(req, (err, ok) => (ok ? admit() : cb(err, false)));
    };
    engine.on('connection', (raw) => {
      const admitted = raw.request.bumpClient;
      if (!admitted) return;
      raw.request.bumpClient = undefined;
      clearTimeout(admitted.timer);
      limits.engineOpened(admitted.key);
      raw.once('close', () => limits.engineClosed(admitted.key));
    });
  }

  // Per-client connection limit, checked before the connection is accepted.
  io.use((socket, next) => {
    const s = socket as ClientSocket;
    const client = resolveClient(s.handshake.headers, s.handshake.address, hops, ipHeader);
    s.data.clientKey = client.key;
    counters.clientIp[client.via]++;
    if (client.forwardedAgrees === false) counters.clientIpHeaderMismatch++;
    s.data.roomCode = null;
    const refused = limits?.refuseConnection(s.data.clientKey);
    if (refused) {
      counters.refusedConnections++;
      return next(new Error(refused));
    }
    next();
  });

  io.on('connection', (socket: ClientSocket) => {
    /**
     * Every handler runs isolated: an unexpected error is logged, a request still gets an answer,
     * and the server (and every other room) keeps going.
     */
    const on = (event: string, handler: (...args: any[]) => void): void => {
      (socket.on as (ev: string, fn: (...args: unknown[]) => void) => unknown)(event, (...args: unknown[]) => {
        try {
          handler(...args);
        } catch (e) {
          reportError(`socket event "${event}"`, e);
          const ack = args[args.length - 1];
          if (typeof ack === 'function') ack({ ok: false, error: 'Something went wrong — please try again' });
        }
      });
    };

    socket.data.roomCode = null;
    socket.data.playerId = null;
    socket.data.limits = createLimits();
    limits?.track(socket.data.clientKey, socket);
    on('disconnect', () => limits?.untrack(socket.data.clientKey, socket));

    // A connection that sits in no room for too long is closed; the client reconnects when it's used.
    let idleTimer: NodeJS.Timeout | null = null;
    const armIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = null;
      if (!opts.idleSocketMs || socket.data.roomCode) return;
      idleTimer = setTimeout(() => {
        if (!socket.data.roomCode) socket.disconnect(true);
      }, opts.idleSocketMs);
    };
    armIdleTimer();
    on('disconnect', () => idleTimer && clearTimeout(idleTimer));

    const strike = (): void => {
      // Sustained flooding gets the connection dropped (the client reconnects; its seat is held).
      if (socket.data.limits.strikes.add() > MAX_STRIKES && socket.connected) {
        counters.floodDisconnects++;
        socket.disconnect(true);
      }
    };

    // Flood guard across every event: overflow is dropped and earns a strike.
    socket.use((_event, next) => {
      if (socket.data.limits.any.take()) return next();
      counters.floodDrops++;
      strike();
    });

    /**
     * Per-event limits. Over-limit gameplay messages (movement, dash, "I'm here", ping) are just
     * dropped: the game would ignore most of them anyway (a dash during cooldown), and a player
     * mashing a button must never lose their connection for it. Over-limit room actions earn a strike.
     */
    const limited = (bucket: 'input' | 'dash' | 'action' | 'ping' | 'active'): boolean => {
      if (socket.data.limits[bucket].take()) return false;
      if (bucket === 'action') strike();
      else counters.gameplayDrops++;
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
      armIdleTimer(); // in a room now: no idle timeout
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
      armIdleTimer();
      if (!room || !playerId) return;
      if (voluntary) room.removeMember(playerId);
      else room.handleDisconnect(playerId, socket.id);
      rooms.deleteIfEmpty(roomCode);
    };

    on('room:create', (payload, rawAck) => {
      const ack = safeAck(rawAck);
      if (limited('action')) return ack({ ok: false, error: 'Slow down a little' });
      const name = isObject(payload) ? cleanName(payload.name) : null;
      if (!name) return ack({ ok: false, error: 'Names must be 1–16 letters, numbers or spaces' });
      const key = socket.data.clientKey;
      const refused = limits?.refuseCreate(key, rooms.roomsHeldBy(key));
      if (refused) {
        counters.refusedCreates++;
        return ack({ ok: false, error: refused }); // before leaving the current room
      }

      detach(true);
      const room = rooms.create();
      if (!room) return ack({ ok: false, error: 'Server is busy — try again shortly' });
      const added = room.addMember(name, socket.id);
      if (typeof added === 'string') {
        rooms.delete(room.code);
        return ack({ ok: false, error: added });
      }
      room.creatorKey = key;
      limits?.recordCreate(key);
      ack({ ok: true, ...attach(room, added.member, added.token) });
    });

    on('room:join', (payload, rawAck) => {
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

    on('room:resume', (payload, rawAck) => {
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

    on('room:leave', () => {
      if (limited('action')) return;
      detach(true);
    });

    on('lobby:ready', (payload) => {
      if (limited('action')) return;
      const ctx = currentRoom();
      if (!ctx || !isObject(payload) || typeof payload.ready !== 'boolean') return;
      ctx.room.setReady(ctx.playerId, payload.ready);
    });

    on('session:configure', (payload, rawAck) => {
      const ack = safeAck(rawAck);
      if (limited('action')) return ack({ ok: false, error: 'Slow down a little' });
      const ctx = currentRoom();
      if (!ctx) return ack({ ok: false, error: 'You are not in a room' });
      if (!isObject(payload)) return ack({ ok: false, error: 'Invalid request' });
      const err = ctx.room.configure(ctx.playerId, payload.rounds);
      ack(err ? { ok: false, error: err } : { ok: true });
    });

    on('player:active', () => {
      if (limited('active')) return;
      const ctx = currentRoom();
      if (ctx) ctx.room.markActive(ctx.playerId);
    });

    on('lobby:start', (payload, rawAck) => {
      const ack = safeAck(rawAck);
      if (limited('action')) return ack({ ok: false, error: 'Slow down a little' });
      const ctx = currentRoom();
      if (!ctx) return ack({ ok: false, error: 'You are not in a room' });
      const force = isObject(payload) && payload.force === true;
      const err = ctx.room.start(ctx.playerId, force);
      ack(err ? { ok: false, error: err } : { ok: true });
    });

    on('room:rematch', (rawAck) => {
      const ack = safeAck(rawAck);
      if (limited('action')) return ack({ ok: false, error: 'Slow down a little' });
      const ctx = currentRoom();
      if (!ctx) return ack({ ok: false, error: 'You are not in a room' });
      const err = ctx.room.rematch(ctx.playerId);
      ack(err ? { ok: false, error: err } : { ok: true });
    });

    on('game:input', (payload) => {
      if (limited('input')) return;
      const ctx = currentRoom();
      const input = cleanInput(payload);
      if (!ctx || !input) return;
      ctx.room.input(ctx.playerId, input.x, input.y);
    });

    on('game:dash', () => {
      if (limited('dash')) return;
      const ctx = currentRoom();
      if (!ctx) return;
      ctx.room.dash(ctx.playerId);
    });

    on('net:ping', (rawAck) => {
      if (limited('ping')) return;
      safeAck(rawAck)(Date.now());
    });

    on('disconnect', () => {
      detach(false);
    });
  });
}
