import {
  ATTACKER_RECOIL,
  BODY_RESTITUTION,
  DASH_FRICTION,
  DASH_KNOCKBACK_BASE,
  DASH_KNOCKBACK_MAX,
  DASH_KNOCKBACK_SCALE,
  FRICTION,
  KNOCKED_CONTROL,
  KNOCKED_DURATION,
  KNOCKED_FRICTION,
  MAX_SPEED,
  MOVE_ACCEL,
  PLAYER_RADIUS,
} from './constants';
import type { Player } from './Player';

export interface HitResult {
  attacker: Player;
  target: Player;
  x: number;
  y: number;
  power: number;
}

export interface BumpResult {
  x: number;
  y: number;
}

/** Integrate velocities & positions for one fixed step. */
export function integrate(p: Player, dt: number): void {
  const control = p.isKnocked ? KNOCKED_CONTROL : 1;
  p.vx += p.inputX * MOVE_ACCEL * control * dt;
  p.vy += p.inputY * MOVE_ACCEL * control * dt;

  if (p.inputX !== 0 || p.inputY !== 0) {
    p.angle = Math.atan2(p.inputY, p.inputX);
  }

  const friction = p.isKnocked ? KNOCKED_FRICTION : p.isDashing ? DASH_FRICTION : FRICTION;
  const damping = Math.exp(-friction * dt);
  p.vx *= damping;
  p.vy *= damping;

  const speed = Math.hypot(p.vx, p.vy);
  if (speed > MAX_SPEED) {
    p.vx = (p.vx / speed) * MAX_SPEED;
    p.vy = (p.vy / speed) * MAX_SPEED;
  } else if (speed < 0.5 && p.inputX === 0 && p.inputY === 0) {
    p.vx = 0;
    p.vy = 0;
  }

  p.x += p.vx * dt;
  p.y += p.vy * dt;
}

/**
 * Resolve circle-vs-circle collisions between living players.
 * Dashing players deliver strong directional knockback; ordinary contact is a soft, damped push.
 */
export function resolveCollisions(players: Player[], nowMs: number): { hits: HitResult[]; bumps: BumpResult[] } {
  const hits: HitResult[] = [];
  const bumps: BumpResult[] = [];
  const minDist = PLAYER_RADIUS * 2;

  for (let i = 0; i < players.length; i++) {
    const a = players[i];
    if (!a.alive) continue;
    for (let j = i + 1; j < players.length; j++) {
      const b = players[j];
      if (!b.alive) continue;

      let dx = b.x - a.x;
      let dy = b.y - a.y;
      let dist = Math.hypot(dx, dy);
      if (dist >= minDist) continue;

      if (dist < 0.0001) {
        // Perfect overlap: pick an arbitrary but deterministic axis.
        dx = 1;
        dy = 0;
        dist = 1;
      }
      const nx = dx / dist;
      const ny = dy / dist;

      // 1. Positional correction — never let bodies stay overlapped.
      const overlap = minDist - dist;
      a.x -= nx * overlap * 0.5;
      a.y -= ny * overlap * 0.5;
      b.x += nx * overlap * 0.5;
      b.y += ny * overlap * 0.5;

      // Closing speed along the normal (positive = moving towards each other).
      const closing = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny;

      const aHits = a.isDashing && !a.hitThisDash.has(b.id) && (a.vx * nx + a.vy * ny) > 0;
      const bHits = b.isDashing && !b.hitThisDash.has(a.id) && (b.vx * -nx + b.vy * -ny) > 0;

      if (aHits || bHits) {
        const power = Math.min(DASH_KNOCKBACK_MAX, DASH_KNOCKBACK_BASE + Math.max(0, closing) * DASH_KNOCKBACK_SCALE);
        const cx = (a.x + b.x) / 2;
        const cy = (a.y + b.y) / 2;

        if (aHits && bHits) {
          // Head-on dash clash: both bounce back with a bit less force.
          applyKnock(b, nx, ny, power * 0.7, a, nowMs);
          applyKnock(a, -nx, -ny, power * 0.7, b, nowMs);
          a.hitThisDash.add(b.id);
          b.hitThisDash.add(a.id);
          hits.push({ attacker: a, target: b, x: cx, y: cy, power: power * 0.7 });
          hits.push({ attacker: b, target: a, x: cx, y: cy, power: power * 0.7 });
        } else if (aHits) {
          applyKnock(b, nx, ny, power, a, nowMs);
          a.vx *= ATTACKER_RECOIL;
          a.vy *= ATTACKER_RECOIL;
          a.dashTimeLeft = 0;
          a.hitThisDash.add(b.id);
          hits.push({ attacker: a, target: b, x: cx, y: cy, power });
        } else {
          applyKnock(a, -nx, -ny, power, b, nowMs);
          b.vx *= ATTACKER_RECOIL;
          b.vy *= ATTACKER_RECOIL;
          b.dashTimeLeft = 0;
          b.hitThisDash.add(a.id);
          hits.push({ attacker: b, target: a, x: cx, y: cy, power });
        }
        continue;
      }

      // 2. Ordinary body contact — damped elastic impulse, equal masses.
      if (closing > 0) {
        const impulse = ((1 + BODY_RESTITUTION) * closing) / 2;
        a.vx -= impulse * nx;
        a.vy -= impulse * ny;
        b.vx += impulse * nx;
        b.vy += impulse * ny;
        if (closing > 260) bumps.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

        // A knocked-back player flying into someone passes on part of the credit.
        if (a.isKnocked && a.lastHitBy && a.lastHitBy !== b.id) {
          b.lastHitBy = a.lastHitBy;
          b.lastHitAt = nowMs;
        }
        if (b.isKnocked && b.lastHitBy && b.lastHitBy !== a.id) {
          a.lastHitBy = b.lastHitBy;
          a.lastHitAt = nowMs;
        }
      }
    }
  }

  return { hits, bumps };
}

function applyKnock(target: Player, nx: number, ny: number, power: number, attacker: Player, nowMs: number): void {
  // Remove the target's velocity component pointing back into the attacker, then add knockback.
  const into = target.vx * nx + target.vy * ny;
  if (into < 0) {
    target.vx -= into * nx;
    target.vy -= into * ny;
  }
  target.vx += nx * power;
  target.vy += ny * power;
  target.knockedTimeLeft = KNOCKED_DURATION;
  target.dashTimeLeft = 0;
  target.lastHitBy = attacker.id;
  target.lastHitAt = nowMs;
  attacker.hitsLanded++;
}
