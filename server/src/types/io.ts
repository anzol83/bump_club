import type { Server, Socket } from 'socket.io';
import type { ClientToServerEvents, ServerToClientEvents } from './protocol';
import type { createLimits } from '../sockets/rateLimit';

export interface SocketData {
  roomCode: string | null;
  playerId: string | null;
  limits: ReturnType<typeof createLimits>;
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export type IO = Server<ClientToServerEvents, ServerToClientEvents, {}, SocketData>;
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export type ClientSocket = Socket<ClientToServerEvents, ServerToClientEvents, {}, SocketData>;
