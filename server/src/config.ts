import { MAX_PLAYERS, MIN_PLAYERS } from './game/constants';

function int(value: string | undefined, fallback: number): number {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

const rawOrigins = process.env.CLIENT_URL ?? 'http://localhost:5173';

export const config = {
  port: int(process.env.PORT, 3001),
  /** Comma separated list of allowed browser origins. Use "*" only for local experiments. */
  clientOrigins: rawOrigins
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean),
  /** Minimum connected players required to start (2 = 1v1 allowed). Can be raised via MIN_PLAYERS, never below 2. */
  minPlayers: Math.min(MAX_PLAYERS, Math.max(MIN_PLAYERS, int(process.env.MIN_PLAYERS, MIN_PLAYERS))),
  maxRooms: int(process.env.MAX_ROOMS, 500),
  isProduction: process.env.NODE_ENV === 'production',
};
