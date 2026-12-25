import type { Server, Socket } from 'socket.io';
import type { ClientToServerEvents, ServerToClientEvents } from './protocol';
import type { createLimits } from '../sockets/rateLimit';

export interface SocketData {
  roomCode: string | null;
  playerId: string | null;
  /** The client's network address as the trusted proxy saw it (per-client limits). */
  clientKey: string;
  limits: ReturnType<typeof createLimits>;
  /** Game snapshots waiting in this connection's write buffer (see sockets/snapshotDelivery). */
  snapshotsWaiting?: number;
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export type IO = Server<ClientToServerEvents, ServerToClientEvents, {}, SocketData>;
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export type ClientSocket = Socket<ClientToServerEvents, ServerToClientEvents, {}, SocketData>;
