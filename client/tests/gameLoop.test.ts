/**
 * GameClient render loop: 60 fps cap (M2) and stop/restart on static screens (M1).
 * Runs the real GameClient against a fake canvas and a hand-driven requestAnimationFrame clock.
 */
import { storage } from './fakeBrowser';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// ---- fake clock + requestAnimationFrame ---------------------------------------------------------
let clock = 1000;
(globalThis.performance as unknown as { now: () => number }).now = () => clock;
let nextId = 1;
const pending = new Map<number, (t: number) => void>();
const g = globalThis as Record<string, unknown>;
g.requestAnimationFrame = (cb: (t: number) => void) => {
  const id = nextId++;
  pending.set(id, cb);
  return id;
};
g.cancelAnimationFrame = (id: number) => void pending.delete(id);

/** Advance the clock like a display refreshing at `hz` for `ms`, firing pending callbacks each vsync. */
function runDisplay(hz: number, ms: number): void {
  const step = 1000 / hz;
  const end = clock + ms;
  while (clock + step <= end + 1e-9) {
    clock += step;
    const due = [...pending.entries()];
    pending.clear();
    for (const [, cb] of due) cb(clock);
  }
}

// ---- fake DOM bits GameClient touches -------------------------------------------------------------
let resizeCb: (() => void) | null = null;
g.ResizeObserver = class {
  constructor(cb: () => void) {
    resizeCb = cb;
  }
  observe() {}
  disconnect() {
    resizeCb = null;
  }
};
g.devicePixelRatio = 2;
g.getComputedStyle = () => ({ fontFamily: 'sans-serif' });
(document as unknown as { body: object }).body = {};

let draws = 0;
const ctx = new Proxy(
  {},
  {
    get: (_t, prop) => {
      if (prop === 'setTransform') return () => void draws++; // exactly one per drawn frame
      if (prop === 'createRadialGradient') return () => ({ addColorStop() {} });
      return () => {};
    },
    set: () => true,
  },
);
function fakeCanvas() {
  const parent = { getBoundingClientRect: () => ({ width: 390, height: 844 }) };
  return { getContext: () => ctx, parentElement: parent, style: {}, width: 0, height: 0 } as unknown as HTMLCanvasElement;
}

// A fake socket so we can feed snapshots/events through the real GameFeed.
const handlers: Record<string, (x: unknown) => void> = {};
const fakeSocket = { on: (ev: string, fn: (x: unknown) => void) => (handlers[ev] = fn) };

const { GameClient } = await import('../src/game/GameClient');
const { gameFeed } = await import('../src/game/SnapshotBuffer');
gameFeed.attach(fakeSocket as never);
void storage;

const hud = { timer: null, mode: null, alive: null, countdown: null, dashButton: null };
function make(toasts: string[] = []) {
  pending.clear();
  draws = 0;
  return new GameClient(fakeCanvas(), 'me', hud, { reducedMotion: false, onToast: (t) => toasts.push(t) });
}
const pendingFrames = () => pending.size;

// ---- M2: 60 fps cap -----------------------------------------------------------------------------
for (const hz of [60, 90, 120, 144, 240]) {
  test(`draws ~60 times a second on a ${hz} Hz display`, () => {
    const c = make();
    runDisplay(hz, 2000);
    const perSecond = draws / 2;
    assert.ok(perSecond >= 58 && perSecond <= 61, `${hz} Hz → ${perSecond} draws/s`);
    c.dispose();
  });
}

test('below 60 Hz every frame is drawn (the cap never slows things further)', () => {
  const c = make();
  runDisplay(30, 2000);
  assert.ok(draws / 2 >= 29 && draws / 2 <= 31, `30 Hz → ${draws / 2}`);
  c.dispose();
});

test('the cap does not add extra animation loops: one frame pending at a time', () => {
  const c = make();
  for (let i = 0; i < 50; i++) {
    runDisplay(120, 9);
    assert.ok(pendingFrames() <= 1, `pending ${pendingFrames()}`);
  }
  c.dispose();
});

// ---- M1: stop on static screens, restart for the next round --------------------------------------
test('round ends → keeps drawing ~1 s for effects, draws a final frame, then stops', () => {
  const c = make();
  runDisplay(60, 500);
  c.setLive(false);
  const before = draws;
  runDisplay(60, 900);
  assert.ok(draws - before >= 50, 'still drawing during the settle time');
  assert.equal(c.isRendering, true);
  runDisplay(60, 200); // crosses the 1 s mark
  assert.equal(c.isRendering, false, 'no animation frame pending after settling');
  const stoppedAt = draws;
  runDisplay(60, 5000);
  assert.equal(draws, stoppedAt, 'no drawing at all on the static screen');
  c.dispose();
});

test('elimination effects queued at the end of the round are played before drawing stops', () => {
  const toasts: string[] = [];
  const c = make(toasts);
  c.setPlayers([
    { id: 'me', name: 'Me', color: '#fff', shape: 'circle' },
    { id: 'x', name: 'Xan', color: '#f00', shape: 'square' },
  ]);
  gameFeed.reset();
  handlers['game:event']({ type: 'eliminated', id: 'x', by: null, x: 0, y: 0, remaining: 1, reason: 'ring' });
  c.setLive(false); // the round ended in the same instant
  runDisplay(60, 1500);
  assert.equal(c.isRendering, false);
  assert.ok(toasts.some((t) => t.includes('Xan fell out')), `toast played: ${JSON.stringify(toasts)}`);
  c.dispose();
});

test('setLive(false) twice does not extend the settle time; setLive(true) restarts immediately', () => {
  const c = make();
  c.setLive(false);
  runDisplay(60, 600);
  c.setLive(false);
  runDisplay(60, 500);
  assert.equal(c.isRendering, false, 'stopped ~1 s after the first call');
  c.setLive(true); // e.g. resumed after a pause, or a reconnect into a live round
  assert.equal(c.isRendering, true);
  const before = draws;
  runDisplay(60, 1000);
  assert.ok(draws - before >= 58, `drawing again: ${draws - before}`);
  c.dispose();
});

test('repeated setLive(true) never creates a second loop', () => {
  const c = make();
  c.setLive(false);
  runDisplay(60, 1200);
  for (let i = 0; i < 10; i++) c.setLive(true);
  assert.equal(pendingFrames(), 1);
  runDisplay(120, 1000);
  assert.ok(draws > 0);
  const perSecond = draws;
  draws = 0;
  runDisplay(120, 1000);
  assert.ok(draws <= 61, `still capped, not doubled (${draws}/s, first second ${perSecond})`);
  c.dispose();
});

test('a resize on a stopped screen redraws exactly once and stays stopped', () => {
  const c = make();
  c.setLive(false);
  runDisplay(60, 1200);
  assert.equal(c.isRendering, false);
  const before = draws;
  resizeCb?.(); // e.g. phone rotated on the results screen (resizing clears the canvas)
  runDisplay(60, 2000);
  assert.ok(draws - before >= 1 && draws - before <= 2, `redrew ${draws - before} time(s)`);
  assert.equal(c.isRendering, false);
  c.dispose();
});

test('insets change on a stopped screen also redraws once', () => {
  const c = make();
  c.setLive(false);
  runDisplay(60, 1200);
  const before = draws;
  c.setInsets({ top: 64, right: 8, bottom: 220, left: 8 });
  runDisplay(60, 1000);
  assert.ok(draws - before >= 1 && draws - before <= 2);
  assert.equal(c.isRendering, false);
  c.dispose();
});

test('dispose cancels the pending frame and nothing can restart it', () => {
  const c = make();
  runDisplay(60, 200);
  assert.equal(pendingFrames(), 1);
  c.dispose();
  assert.equal(pendingFrames(), 0, 'no animation frame left running');
  assert.equal(c.isRendering, false);
  c.setLive(true);
  c.setInsets({ top: 1, right: 1, bottom: 1, left: 1 });
  runDisplay(60, 500);
  assert.equal(pendingFrames(), 0);
  const d = draws;
  runDisplay(60, 500);
  assert.equal(draws, d, 'no drawing after dispose');
});

test('dispose during the settle time also leaves nothing running', () => {
  const c = make();
  c.setLive(false);
  runDisplay(60, 300);
  c.dispose();
  assert.equal(pendingFrames(), 0);
});

test('one client per round: the old one is disposed, the new one draws, only one frame pending overall', () => {
  const a = make();
  runDisplay(60, 300);
  a.setLive(false);
  runDisplay(60, 1200);
  a.dispose(); // GameView disposes the previous round's client
  draws = 0;
  const b = new GameClient(fakeCanvas(), 'me', hud, { reducedMotion: false, onToast: () => {} });
  b.setLive(true);
  runDisplay(60, 1000);
  assert.equal(pendingFrames(), 1);
  assert.ok(draws >= 58 && draws <= 61);
  b.dispose();
  assert.equal(pendingFrames(), 0);
});
