import { io, type Socket } from 'socket.io-client';
import type { ClientToServerEvents, ServerToClientEvents } from '../types/protocol';

export type GameSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

function resolveServerUrl(): string {
  const fromEnv = import.meta.env.VITE_SERVER_URL as string | undefined;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim().replace(/\/$/, '');
  if (import.meta.env.DEV) {
    // Works for phones on the same Wi-Fi hitting the dev server via LAN IP.
    return `${window.location.protocol}//${window.location.hostname}:3001`;
  }
  console.warn('[bump-club] VITE_SERVER_URL is not set — falling back to same origin.');
  return window.location.origin;
}

export const SERVER_URL = resolveServerUrl();

let socket: GameSocket | null = null;

/** Lazily-created singleton connection. Socket.IO upgrades to wss:// automatically on https URLs. */
export function getSocket(): GameSocket {
  if (!socket) {
    socket = io(SERVER_URL, {
      transports: ['websocket', 'polling'],
      autoConnect: true,
      reconnection: true,
      reconnectionDelay: 500,
      reconnectionDelayMax: 3000,
      timeout: 8000,
    });
  }
  return socket;
}
