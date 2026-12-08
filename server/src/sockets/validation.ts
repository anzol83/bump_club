import { ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH } from '../rooms/RoomManager';

const NAME_RE = /^[\p{L}\p{N} _.'!?-]{1,16}$/u;
const CODE_RE = new RegExp(`^[${ROOM_CODE_ALPHABET}]{${ROOM_CODE_LENGTH}}$`);
const ID_RE = /^[A-Za-z0-9_-]{4,32}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Returns a cleaned name or null if invalid. Collapses whitespace. */
export function cleanName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const name = v.normalize('NFC').replace(/\s+/g, ' ').trim();
  return NAME_RE.test(name) ? name : null;
}

export function cleanCode(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const code = v.trim().toUpperCase();
  return CODE_RE.test(code) ? code : null;
}

export function isId(v: unknown): v is string {
  return typeof v === 'string' && ID_RE.test(v);
}

export function isToken(v: unknown): v is string {
  return typeof v === 'string' && TOKEN_RE.test(v);
}

/** Movement vector: finite numbers in [-1, 1]. Returns null if malformed. */
export function cleanInput(v: unknown): { x: number; y: number } | null {
  if (!isObject(v)) return null;
  const { x, y } = v;
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: Math.max(-1, Math.min(1, x)), y: Math.max(-1, Math.min(1, y)) };
}
