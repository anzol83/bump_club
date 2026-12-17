/**
 * Stage 2 rendering changes keep the same output: draw order (local player on top), effects that
 * expire on time, no per-frame allocations where nothing is due, cached shape geometry, and
 * interpolation that still matches players by id.
 */
import { storage } from './fakeBrowser';
import { test } from 'node:test';
import assert from 'node:assert/strict';

void storage;
let clock = 1000;
(globalThis.performance as unknown as { now: () => number }).now = () => clock;
const g = globalThis as Record<string, unknown>;
const pending = new Map<number, (t: number) => void>();
let nextId = 1;
g.requestAnimationFrame = (cb: (t: number) => void) => {
  const id = nextId++;
  pending.set(id, cb);
  return id;
};
g.cancelAnimationFrame = (id: number) => void pending.delete(id);
g.ResizeObserver = class {
  observe() {}
  disconnect() {}
};
g.devicePixelRatio = 2;
g.getComputedStyle = () => ({ fontFamily: 'sans-serif' });
(document as unknown as { body: object }).body = {};

/** Every rotate() call = one drawPlayer (it rotates by the player's angle exactly once). */
let rotations: number[] = [];
const ctx = new Proxy(
  {},
  {
    get: (_t, prop) => {
      if (prop === 'rotate') return (a: number) => void rotations.push(a);
      if (prop === 'createRadialGradient') return () => ({ addColorStop() {} });
      return () => {};
    },
    set: () => true,
  },
);
const canvas = { getContext: () => ctx, parentElement: { getBoundingClientRect: () => ({ width: 390, height: 844 }) }, style: {}, width: 0, height: 0 } as unknown as HTMLCanvasElement;

const handlers: Record<string, (x: unknown) => void> = {};
const { GameClient } = await import('../src/game/GameClient');
const { gameFeed } = await import('../src/game/SnapshotBuffer');
const { shapeVertices, shapeSvgPath } = await import('../src/game/shapes');
gameFeed.attach({ on: (ev: string, fn: (x: unknown) => void) => (handlers[ev] = fn) } as never);

const hud = { timer: null, mode: null, alive: null, countdown: null, dashButton: null };
type P = { i: string; x: number; y: number; a: number; e: 0 | 1 };
const snap = (t: number, ps: P[]) => ({ t, ph: 'playing', m: 'ffa', r0: 560, r: 560, tr: 560, el: 5000, p: ps.map((p) => ({ d: 0, k: 0, c: 0, dc: 0, ...p })) });

function frames(n: number): void {
  for (let f = 0; f < n; f++) {
    clock += 1000 / 60;
    const due = [...pending.values()];
    pending.clear();
    for (const cb of due) cb(clock);
  }
}

test('players are drawn in list order with the local player last (on top); dead players are skipped', () => {
  gameFeed.reset();
  const gc = new GameClient(canvas, 'p1', hud, { reducedMotion: true, onToast: () => {} });
  gc.setPlayers(['p0', 'p1', 'p2', 'p3'].map((id) => ({ id, name: id, color: '#fff', shape: 'square' as const })));
  const ps: P[] = [
    { i: 'p0', x: 0, y: 0, a: 0.1, e: 1 },
    { i: 'p1', x: 50, y: 0, a: 0.2, e: 1 },
    { i: 'p2', x: 0, y: 50, a: 0.3, e: 0 },
    { i: 'p3', x: 50, y: 50, a: 0.4, e: 1 },
  ];
  handlers['game:snapshot'](snap(clock, ps));
  frames(2);
  rotations = [];
  frames(1);
  assert.deepEqual(rotations, [0.1, 0.4, 0.2]);
  gc.dispose();
});

test('a dead local player is not drawn', () => {
  gameFeed.reset();
  const gc = new GameClient(canvas, 'p1', hud, { reducedMotion: true, onToast: () => {} });
  gc.setPlayers(['p0', 'p1'].map((id) => ({ id, name: id, color: '#fff', shape: 'circle' as const })));
  handlers['game:snapshot'](snap(clock, [
    { i: 'p0', x: 0, y: 0, a: 0.5, e: 1 },
    { i: 'p1', x: 9, y: 9, a: 0.6, e: 0 },
  ]));
  frames(2);
  rotations = [];
  frames(1);
  assert.deepEqual(rotations, [0.5]);
  gc.dispose();
});

test('hit / elimination effects appear, then expire and are removed in place', () => {
  gameFeed.reset();
  const gc = new GameClient(canvas, 'p0', hud, { reducedMotion: false, onToast: () => {} });
  gc.setPlayers(['p0', 'p1'].map((id) => ({ id, name: id, color: '#fff', shape: 'circle' as const })));
  const ps: P[] = [
    { i: 'p0', x: 0, y: 0, a: 0, e: 1 },
    { i: 'p1', x: 60, y: 0, a: 0, e: 1 },
  ];
  handlers['game:snapshot'](snap(clock, ps));
  handlers['game:event']({ type: 'hit', x: 30, y: 0, by: 'p0', target: 'p1', power: 900 });
  handlers['game:event']({ type: 'eliminated', id: 'p1', by: 'p0', x: 60, y: 0, remaining: 1, reason: 'knockout' });
  const fx = gc as unknown as { rings: unknown[]; particles: unknown[]; ghosts: unknown[] };
  const ringsArr = fx.rings;
  frames(10); // past the 90 ms interpolation delay
  assert.ok(fx.rings.length >= 3 && fx.particles.length > 0 && fx.ghosts.length === 1, 'effects created');
  assert.equal(fx.rings, ringsArr, 'same array reused (no per-frame copies)');
  frames(70); // > 1 s: every ring, particle and ghost has run out
  assert.equal(fx.rings.length, 0);
  assert.equal(fx.particles.length, 0);
  assert.equal(fx.ghosts.length, 0);
  gc.dispose();
});

test('drainEvents: shared empty result when nothing is due, events still delivered in order', () => {
  gameFeed.reset();
  const a = gameFeed.drainEvents(clock);
  const b = gameFeed.drainEvents(clock + 5);
  assert.equal(a.length, 0);
  assert.equal(a, b, 'no new array when nothing is due');
  handlers['game:event']({ type: 'bump', x: 1, y: 1 });
  handlers['game:event']({ type: 'bump', x: 2, y: 2 });
  assert.equal(gameFeed.drainEvents(clock).length, 0, 'not due before the interpolation delay');
  const due = gameFeed.drainEvents(clock + 200);
  assert.deepEqual(due.map((e) => (e as { x: number }).x), [1, 2]);
  assert.equal(gameFeed.drainEvents(clock + 300).length, 0);
});

test('shape vertices are computed once per shape and unchanged', () => {
  const sq = shapeVertices('square')!;
  assert.equal(shapeVertices('square'), sq, 'cached');
  assert.equal(sq.length, 4);
  assert.ok(Math.abs(sq[0][0] - Math.cos(Math.PI / 4) * 1.05) < 1e-12 && Math.abs(sq[0][1] - Math.sin(Math.PI / 4) * 1.05) < 1e-12);
  assert.equal(shapeVertices('star')!.length, 10);
  assert.equal(shapeVertices('circle'), null);
  // UI icons still built from the same geometry
  assert.match(shapeSvgPath('triangle'), /^M [\d.]+ [\d.]+ L [\d.]+ [\d.]+ L [\d.]+ [\d.]+ Z$/);
});

test('interpolation matches players by id even when the order differs between snapshots', () => {
  gameFeed.reset();
  const t0 = clock;
  handlers['game:snapshot'](snap(t0, [
    { i: 'a', x: 0, y: 0, a: 0, e: 1 },
    { i: 'b', x: 100, y: 0, a: 0, e: 1 },
  ]));
  handlers['game:snapshot'](snap(t0 + 100, [
    { i: 'b', x: 200, y: 0, a: 0, e: 1 },
    { i: 'a', x: 10, y: 0, a: 0, e: 1 },
  ]));
  // offset starts at t0 - clock = 0 and is smoothed 5% towards +100 → 5. render time = now + 5 - 90,
  // so the halfway point (t0 + 50) is at now = clock + 135.
  const s = gameFeed.sample(clock + 135)!;
  const byId = Object.fromEntries(s.players.map((p) => [p.i, p.x]));
  assert.ok(Math.abs(byId.a - 5) < 0.6 && Math.abs(byId.b - 150) < 6, JSON.stringify(byId));
});
