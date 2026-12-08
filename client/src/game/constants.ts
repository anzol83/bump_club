/** Mirrors of server constants needed for rendering. Gameplay itself is decided on the server. */
export const PLAYER_RADIUS = 28;
/** Fallback only — the real start radius arrives in every snapshot (`r0`) and differs for 1v1 vs free-for-all. */
export const ARENA_START_RADIUS = 560;
export const DASH_COOLDOWN_MS = 2000;

/** How far behind the newest snapshot we render, to always have two snapshots to interpolate between. */
export const INTERP_DELAY_MS = 90;

export const COLORS = {
  bg: '#111413',
  surface: '#1C221F',
  surface2: '#232A26',
  accent: '#D9FF63',
  ink: '#F4F5EF',
  muted: '#929A94',
  danger: '#FF5555',
  line: '#3B443E',
} as const;
