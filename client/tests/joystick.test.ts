import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JOYSTICK_DEADZONE, JOYSTICK_GEOMETRY, clampOrigin, joystickVector } from '../src/game/joystick';
import { JOYSTICK_SIZES } from '../src/services/settings';
// The real server physics, to prove joystick size cannot change in-game speed.
import { Player } from '../../server/src/game/Player';
import { integrate } from '../../server/src/game/Physics';
import { TICK_DT, TICK_RATE } from '../../server/src/game/constants';

const sizes = JOYSTICK_SIZES;

test('every size has sane, increasing geometry', () => {
  const travel = sizes.map((s) => JOYSTICK_GEOMETRY[s].travel);
  assert.deepEqual([...travel].sort((a, b) => a - b), travel, 'small < medium < large');
  assert.equal(JOYSTICK_GEOMETRY.medium.travel, 58, 'medium keeps the original v1 size');
  for (const s of sizes) {
    const g = JOYSTICK_GEOMETRY[s];
    assert.ok(g.knob > 0 && g.ring > g.knob && g.ring === (g.travel + 14) * 2, s);
  }
});

test('movement vectors are always normalised (length ≤ 1) at every size', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (const s of sizes) {
    const t = JOYSTICK_GEOMETRY[s].travel;
    for (let i = 0; i < 5000; i++) {
      const { vx, vy, kx, ky } = joystickVector(rnd() * t * 3, rnd() * t * 3, t);
      assert.ok(Math.hypot(vx, vy) <= 1 + 1e-9);
      assert.ok(Math.hypot(kx, ky) <= t + 1e-9, 'knob stays inside its ring');
    }
    const full = joystickVector(t * 5, 0, t);
    assert.ok(Math.abs(full.vx - 1) < 1e-9 && full.vy === 0, `${s}: full push = full speed`);
  }
});

test('the same relative push gives the identical vector at every size (incl. deadzone)', () => {
  for (const frac of [0, 0.05, 0.11, 0.13, 0.3, 0.5, 0.8, 1, 2]) {
    for (const ang of [0, 0.7, 2.2, -1.9]) {
      const vs = sizes.map((s) => {
        const t = JOYSTICK_GEOMETRY[s].travel;
        return joystickVector(Math.cos(ang) * frac * t, Math.sin(ang) * frac * t, t);
      });
      for (const v of vs) {
        assert.ok(Math.abs(v.vx - vs[0].vx) < 1e-9 && Math.abs(v.vy - vs[0].vy) < 1e-9, `frac ${frac} ang ${ang}`);
      }
    }
  }
  // Deadzone is a fraction of travel, not pixels.
  for (const s of sizes) {
    const t = JOYSTICK_GEOMETRY[s].travel;
    assert.deepEqual([joystickVector(t * (JOYSTICK_DEADZONE - 0.01), 0, t).vx], [0]);
    assert.ok(joystickVector(t * (JOYSTICK_DEADZONE + 0.02), 0, t).vx > 0);
  }
});

test('changing joystick size does not change server-side movement speed', () => {
  const speeds = sizes.map((s) => {
    const t = JOYSTICK_GEOMETRY[s].travel;
    const { vx, vy } = joystickVector(t * 0.6, -t * 0.6, t); // a diagonal push at 85% of travel
    // Same quantisation the InputController applies before sending.
    const q = (n: number) => Math.round(n * 100) / 100;
    const p = new Player(s, 0, 0, 0);
    p.setInput(q(vx), q(vy));
    for (let i = 0; i < TICK_RATE * 2; i++) integrate(p, TICK_DT);
    return { speed: Math.hypot(p.vx, p.vy), x: p.x, y: p.y };
  });
  for (const r of speeds) {
    assert.equal(r.speed, speeds[0].speed);
    assert.equal(r.x, speeds[0].x);
    assert.equal(r.y, speeds[0].y);
  }
  assert.ok(speeds[0].speed > 100, 'player actually moved');
});

test('stick origin is clamped so the whole ring stays on screen and clear of the notch', () => {
  for (const s of sizes) {
    const g = JOYSTICK_GEOMETRY[s];
    for (const [w, h, left] of [[220, 230, 0], [320, 200, 0], [240, 360, 47]]) {
      for (const [x, y] of [[0, 0], [w, h], [w / 2, h / 2], [-50, 999]]) {
        const o = clampOrigin(x, y, w, h, g, left);
        if (w >= g.ring + 4 + left) {
          assert.ok(o.x - g.ring / 2 >= left && o.x + g.ring / 2 <= w, `${s} x in ${w}`);
        }
        assert.ok(o.y - g.ring / 2 >= 0 && o.y + g.ring / 2 <= h, `${s} y in ${h}`);
      }
    }
  }
});
