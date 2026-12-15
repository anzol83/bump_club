/**
 * Player preferences — one small store, persisted in localStorage, shared by the whole client.
 * Audio (music / sound effects) and touch-control settings live here so there is a single source of truth.
 * No React in this file (the hook is in hooks/useSettings.ts), so it can be unit-tested in Node.
 */
export type JoystickSize = 'small' | 'medium' | 'large';

export interface Settings {
  music: boolean;
  sfx: boolean;
  joystickSize: JoystickSize;
  /** 0.3 – 1. Multiplies the joystick's normal transparency. */
  joystickOpacity: number;
}

export const STORAGE_KEY = 'bump-club:settings';
/** v1 stored a single on/off for all sound under this key. Migrated once, then left alone. */
export const LEGACY_SOUND_KEY = 'bump-club:sound';

export const JOYSTICK_SIZES: readonly JoystickSize[] = ['small', 'medium', 'large'];
export const MIN_OPACITY = 0.3;
export const MAX_OPACITY = 1;

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  music: true,
  sfx: true,
  joystickSize: 'medium',
  joystickOpacity: 1,
});

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function storage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function clampOpacity(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : DEFAULT_SETTINGS.joystickOpacity;
  return Math.round(Math.min(MAX_OPACITY, Math.max(MIN_OPACITY, n)) * 100) / 100;
}

/** Turn anything (corrupt JSON, old versions, hand edits) into a valid Settings object. */
export function sanitize(raw: unknown): Settings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof Settings, unknown>>;
  return {
    music: typeof r.music === 'boolean' ? r.music : DEFAULT_SETTINGS.music,
    sfx: typeof r.sfx === 'boolean' ? r.sfx : DEFAULT_SETTINGS.sfx,
    joystickSize: JOYSTICK_SIZES.includes(r.joystickSize as JoystickSize) ? (r.joystickSize as JoystickSize) : DEFAULT_SETTINGS.joystickSize,
    joystickOpacity: r.joystickOpacity === undefined ? DEFAULT_SETTINGS.joystickOpacity : clampOpacity(r.joystickOpacity),
  };
}

export function loadSettings(s: StorageLike | null = storage()): Settings {
  if (!s) return { ...DEFAULT_SETTINGS };
  try {
    const raw = s.getItem(STORAGE_KEY);
    if (raw) return sanitize(JSON.parse(raw));
    // First visit since the update: honour the old single sound switch for both music and effects.
    if (s.getItem(LEGACY_SOUND_KEY) === 'off') return { ...DEFAULT_SETTINGS, music: false, sfx: false };
  } catch {
    /* corrupt value — fall back to defaults */
  }
  return { ...DEFAULT_SETTINGS };
}

let current: Settings = loadSettings();
const listeners = new Set<(s: Settings) => void>();

function emit(): void {
  listeners.forEach((l) => l(current));
}

export function getSettings(): Settings {
  return current;
}

export function updateSettings(patch: Partial<Settings>): Settings {
  const next = sanitize({ ...current, ...patch });
  if (JSON.stringify(next) === JSON.stringify(current)) return current;
  current = next;
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    /* private mode / quota — the setting still applies for this visit */
  }
  emit();
  return current;
}

/** Reset only the controls section (joystick size + opacity). Audio choices are kept. */
export function resetControls(): Settings {
  return updateSettings({ joystickSize: DEFAULT_SETTINGS.joystickSize, joystickOpacity: DEFAULT_SETTINGS.joystickOpacity });
}

export function subscribeSettings(fn: (s: Settings) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Re-read from storage (used when another tab changes settings, and by tests). */
export function reloadSettings(): Settings {
  current = loadSettings();
  emit();
  return current;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY) reloadSettings();
  });
}
