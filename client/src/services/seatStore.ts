/**
 * Saved seats: lets a player get back into a room from another tab (e.g. the invite link reopened
 * from a chat app) after the browser suspended or closed the original tab.
 *
 * Ownership rules (the server stays the only authority; this store never grants anything itself):
 *  - One entry per room code, holding the seat's player id, resume token and display name.
 *  - The client never decides whether a seat is still valid: only the server knows (a connected
 *    seat is held indefinitely, a server restart starts a fresh window, and a backgrounded tab's
 *    timers can be paused for any length of time, so a client-side "last seen" can't tell). An entry
 *    is kept for RETENTION_MS after it was last refreshed and may be offered stale; the server
 *    rejects it on the explicit rejoin if the seat is gone, and it is forgotten then.
 *  - An entry is only removed by someone who names the same player id: a tab that lost its seat to
 *    a newer tab can't erase that newer tab's entry.
 *  - Reclaiming a saved seat from a tab that doesn't already own it is always the player's explicit
 *    choice ("Rejoin as …"), never automatic, so a shared device can't silently hand a seat over.
 */

export interface SavedSeat {
  code: string;
  playerId: string;
  token: string;
  name: string;
  /** Last time this browser was known to hold the seat (ms since epoch). */
  savedAt: number;
  /** The room's reconnect window when it was saved (the server's RECONNECT_GRACE_MS). */
  graceMs: number;
}

export const SEATS_KEY = 'bump-club:seats';
/**
 * How long a saved seat is kept after it was last refreshed. Housekeeping only (it bounds how long a
 * token sits in storage and how stale an offer can be), not a validity check: it must be far longer
 * than anything the server can still be holding after the page stopped refreshing it.
 */
export const RETENTION_MS = 24 * 60 * 60_000;
/** Never keep more than this many rooms' seats. */
export const MAX_SAVED_SEATS = 5;
/** Used if a room didn't tell us its window (matches the server default). */
export const DEFAULT_GRACE_MS = 300_000;
/**
 * The server's reason when a newer tab took this seat over (see socketHandlers' room:resume). That
 * tab now owns the seat, so the saved entry must be kept for it.
 */
export const KICKED_BY_NEWER_TAB = 'You joined from another tab';

const CODE_RE = /^[A-Z0-9]{6}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function isSeat(v: unknown): v is SavedSeat {
  if (!v || typeof v !== 'object') return false;
  const s = v as Record<string, unknown>;
  return (
    typeof s.code === 'string' &&
    CODE_RE.test(s.code) &&
    typeof s.playerId === 'string' &&
    ID_RE.test(s.playerId) &&
    typeof s.token === 'string' &&
    ID_RE.test(s.token) &&
    typeof s.name === 'string' &&
    s.name.length > 0 &&
    s.name.length <= 32 &&
    typeof s.savedAt === 'number' &&
    Number.isFinite(s.savedAt) &&
    typeof s.graceMs === 'number' &&
    Number.isFinite(s.graceMs) &&
    s.graceMs > 0
  );
}

/** Past the retention limit, or dated implausibly far in the future (clock tampering). */
export function isExpired(seat: SavedSeat, now: number): boolean {
  return now > seat.savedAt + Math.max(RETENTION_MS, seat.graceMs) || seat.savedAt > now + RETENTION_MS;
}

export function createSeatStore(getStorage: () => StorageLike | null, now: () => number = Date.now) {
  /** All valid, unexpired entries. Anything corrupt, expired or from the future is pruned. */
  function load(): SavedSeat[] {
    const storage = getStorage();
    if (!storage) return [];
    let raw: unknown;
    try {
      raw = JSON.parse(storage.getItem(SEATS_KEY) ?? '[]');
    } catch {
      raw = [];
    }
    const list = Array.isArray(raw) ? raw : [];
    const t = now();
    const seen = new Set<string>();
    const kept: SavedSeat[] = [];
    for (const s of list) {
      if (!isSeat(s) || isExpired(s, t) || seen.has(s.code)) continue;
      seen.add(s.code);
      kept.push(s);
    }
    if (kept.length !== list.length) persist(kept);
    return kept;
  }

  function persist(list: SavedSeat[]): void {
    const storage = getStorage();
    if (!storage) return;
    try {
      if (list.length === 0) storage.removeItem(SEATS_KEY);
      else storage.setItem(SEATS_KEY, JSON.stringify(list));
    } catch {
      /* storage full or blocked (private mode): saved seats just won't work */
    }
  }

  return {
    /** The saved seat for this room, if it's still within its reconnect window. */
    get(code: string): SavedSeat | null {
      return load().find((s) => s.code === code) ?? null;
    },

    /** Record (or replace) this browser's seat in `code`. One seat per room. */
    save(seat: Omit<SavedSeat, 'savedAt'>): void {
      if (!CODE_RE.test(seat.code)) return;
      const entry: SavedSeat = { ...seat, graceMs: seat.graceMs > 0 ? seat.graceMs : DEFAULT_GRACE_MS, savedAt: now() };
      if (!isSeat(entry)) return;
      const rest = load().filter((s) => s.code !== seat.code);
      persist([entry, ...rest].slice(0, MAX_SAVED_SEATS));
    },

    /** Still holding the seat: push its expiry forward. Only for the same player id. */
    touch(code: string, playerId: string, graceMs?: number): void {
      const list = load();
      const s = list.find((x) => x.code === code && x.playerId === playerId);
      if (!s) return;
      s.savedAt = now();
      if (graceMs && graceMs > 0) s.graceMs = graceMs;
      persist(list);
    },

    /** Forget the seat in `code`, but only if it is still `playerId`'s (never a newer seat's). */
    remove(code: string, playerId: string): void {
      const list = load();
      const next = list.filter((s) => !(s.code === code && s.playerId === playerId));
      if (next.length !== list.length) persist(next);
    },
  };
}

export type SeatStore = ReturnType<typeof createSeatStore>;

/** Whether a room:kicked reason means the saved seat is dead (true) or now owned by a newer tab (false). */
export function kickEndsSeat(reason: string): boolean {
  return reason !== KICKED_BY_NEWER_TAB;
}
