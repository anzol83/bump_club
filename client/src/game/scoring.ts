/**
 * Scoring rules as shown to players. Display text only — the server calculates every point
 * (server/src/game/scoring.ts + server/src/session/Session.ts) and the client just shows it.
 */
export const PLACEMENT_POINTS = { first: 3, second: 2 } as const;
export const POINTS_PER_KNOCKOUT = 1;
export const SESSION_LENGTHS = [10, 20, 30] as const;

/** Must match Session.standings() on the server. */
export const SESSION_TIE_BREAK = 'Ties go to more 1st places, then more knockouts, then more 2nd places.';

export const pts = (n: number) => `${n} ${n === 1 ? 'pt' : 'pts'}`;
export const signed = (n: number) => (n > 0 ? `+${n}` : '0');
