/**
 * Pure joystick maths, shared by the touch controls, the settings preview and the tests.
 *
 * Size only changes how far the thumb travels on screen. The output is always the thumb's offset
 * divided by that size, so the same relative push gives the same movement vector at every size:
 * speed, acceleration, dash and the server physics are untouched.
 */
import type { JoystickSize } from '../services/settings';

/** Fraction of the stick's travel that counts as "not moving". Relative, so identical at every size. */
export const JOYSTICK_DEADZONE = 0.12;
/** Space between the knob's travel limit and the outer ring, in px. */
export const RING_PADDING = 14;

export interface JoystickGeometry {
  /** How far the knob can travel from the centre, px. */
  travel: number;
  /** Knob diameter, px. */
  knob: number;
  /** Outer ring diameter, px. */
  ring: number;
}

/** Medium is the original v1 size (58px travel, 60px knob). */
export const JOYSTICK_GEOMETRY: Record<JoystickSize, JoystickGeometry> = {
  small: geometry(46, 48),
  medium: geometry(58, 60),
  large: geometry(74, 74),
};

function geometry(travel: number, knob: number): JoystickGeometry {
  return { travel, knob, ring: (travel + RING_PADDING) * 2 };
}

export interface JoystickReading {
  /** Knob offset to draw, px (clamped to the travel circle). */
  kx: number;
  ky: number;
  /** Movement vector sent to the server, length 0..1. */
  vx: number;
  vy: number;
}

export function joystickVector(dx: number, dy: number, travel: number): JoystickReading {
  const d = Math.hypot(dx, dy);
  const k = d > travel ? travel / d : 1;
  const kx = dx * k;
  const ky = dy * k;
  let vx = kx / travel;
  let vy = ky / travel;
  const mag = Math.hypot(vx, vy);
  if (!(mag >= JOYSTICK_DEADZONE)) return { kx, ky, vx: 0, vy: 0 };
  // Rescale so movement starts smoothly just outside the deadzone, and reaches full speed a bit early.
  const scaled = Math.min(1, ((mag - JOYSTICK_DEADZONE) / (1 - JOYSTICK_DEADZONE)) * 1.15);
  vx = (vx / mag) * scaled;
  vy = (vy / mag) * scaled;
  return { kx, ky, vx, vy };
}

/**
 * Where the stick's centre may sit inside its touch zone so the whole ring stays visible.
 * If the zone is too small for the ring, the centre is used.
 */
export function clampOrigin(x: number, y: number, w: number, h: number, g: JoystickGeometry, minLeft = 0): { x: number; y: number } {
  const half = g.ring / 2 + 2;
  const lo = Math.max(half, minLeft + half);
  const cx = w - half >= lo ? Math.min(Math.max(x, lo), w - half) : w / 2;
  const cy = h - half >= half ? Math.min(Math.max(y, half), h - half) : h / 2;
  return { x: cx, y: cy };
}
