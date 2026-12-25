/**
 * Dash mashing can no longer get a player dropped: the client only sends presses the server could
 * accept (gameplay-neutral), and a connection the server closed comes back by itself.
 */
import { gesture, setHidden } from './fakeBrowser';
import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DASH_GATE_MARGIN_MS, DASH_MIN_INTERVAL_MS, shouldSendDash } from '../src/game/dashGate';
import { DASH_COOLDOWN_MS } from '../src/game/constants';

const { InputController } = await import('../src/game/InputController');
const { installServerDropRecovery, SERVER_DROP_RETRY_MS, SERVER_DROP_RETRY_MAX_MS } = await import('../src/services/connectionGuards');

afterEach(() => {
  mock.timers.reset();
  setHidden(false);
});

// ------------------------------------------------------------ the gate

test('ready to dash: the press is sent', () => {
  assert.equal(shouldSendDash({ now: 5000, lastSentAt: 0, me: { c: 0, e: 1 }, snapshotAgeMs: 20 }), true);
});

test('cooldown certainly still running when the press reaches the server: not sent', () => {
  // Just dashed: c = 1 (2 s left), snapshot 20 ms old.
  assert.equal(shouldSendDash({ now: 5000, lastSentAt: 0, me: { c: 1, e: 1 }, snapshotAgeMs: 20 }), false);
});

test('gameplay-neutral: a press the server could still accept always goes out', () => {
  // Any cooldown the server could have finished by the time the press arrives (round trip up to
  // the margin) must be sent, so a well-timed press is never lost.
  for (let leftMs = 0; leftMs <= DASH_GATE_MARGIN_MS; leftMs += 20) {
    const c = leftMs / DASH_COOLDOWN_MS;
    assert.equal(shouldSendDash({ now: 5000, lastSentAt: 0, me: { c, e: 1 }, snapshotAgeMs: 0 }), true, `${leftMs} ms left`);
  }
  // The snapshot's age counts: 500 ms left when sent, received 250 ms ago → 250 ms left now.
  assert.equal(shouldSendDash({ now: 5000, lastSentAt: 0, me: { c: 500 / DASH_COOLDOWN_MS, e: 1 }, snapshotAgeMs: 250 }), true);
});

test('no reliable snapshot (none yet, or stale): let the server decide', () => {
  assert.equal(shouldSendDash({ now: 5000, lastSentAt: 0, me: null, snapshotAgeMs: null }), true);
  assert.equal(shouldSendDash({ now: 5000, lastSentAt: 0, me: { c: 1, e: 1 }, snapshotAgeMs: 5000 }), true);
});

test('knocked out: nothing to dash with', () => {
  assert.equal(shouldSendDash({ now: 5000, lastSentAt: 0, me: { c: 0, e: 0 }, snapshotAgeMs: 20 }), false);
});

test('never more than ~10 dash messages a second', () => {
  const ready = { c: 0, e: 1 };
  assert.equal(shouldSendDash({ now: 5000, lastSentAt: 5000 - DASH_MIN_INTERVAL_MS + 1, me: ready, snapshotAgeMs: 10 }), false);
  assert.equal(shouldSendDash({ now: 5000, lastSentAt: 5000 - DASH_MIN_INTERVAL_MS, me: ready, snapshotAgeMs: 10 }), true);
});

test('mashing for a whole cooldown cycle sends a handful of dashes, not dozens', () => {
  // 15 taps a second for 2 s after a dash: cooldown drains from 1 to 0.
  let sent = 0;
  let last = 0;
  for (let t = 0; t < DASH_COOLDOWN_MS; t += 1000 / 15) {
    const c = Math.max(0, 1 - t / DASH_COOLDOWN_MS);
    if (shouldSendDash({ now: 10_000 + t, lastSentAt: last, me: { c, e: 1 }, snapshotAgeMs: 30 })) {
      sent++;
      last = 10_000 + t;
    }
  }
  assert.ok(sent <= 4, `${sent} sent`); // within the server's dash burst of 4
  assert.ok(sent >= 1, 'the press near the end of the cooldown still goes out');
});

// ------------------------------------------------------------ InputController uses the gate

class FakeSocket {
  connected = true;
  active = true;
  connects = 0;
  emitted: string[] = [];
  private ls = new Map<string, Set<(...a: unknown[]) => void>>();
  on(ev: string, fn: (...a: unknown[]) => void) {
    if (!this.ls.has(ev)) this.ls.set(ev, new Set());
    this.ls.get(ev)!.add(fn);
    return this;
  }
  off(ev: string, fn: (...a: unknown[]) => void) {
    this.ls.get(ev)?.delete(fn);
    return this;
  }
  fire(ev: string, ...args: unknown[]) {
    for (const fn of [...(this.ls.get(ev) ?? [])]) fn(...args);
  }
  connect() {
    this.connects++;
    this.active = true;
    return this;
  }
  emit(ev: string) {
    this.emitted.push(ev);
    return this;
  }
}

test('InputController: a refused press is neither sent nor played locally', () => {
  const socket = new FakeSocket();
  let feedback = 0;
  let allow = false;
  const input = new InputController(socket as never, () => feedback++, () => allow);
  input.dash();
  assert.equal(socket.emitted.filter((e) => e === 'game:dash').length, 0);
  assert.equal(feedback, 0);
  allow = true;
  input.dash();
  assert.equal(socket.emitted.filter((e) => e === 'game:dash').length, 1);
  assert.equal(feedback, 1);
  input.dispose();
});

test('InputController: the gate sees when the last dash was sent', () => {
  const socket = new FakeSocket();
  const seen: number[] = [];
  const input = new InputController(socket as never, () => {}, (last) => {
    seen.push(last);
    return true;
  });
  input.dash();
  input.dash();
  assert.equal(seen[0], 0);
  assert.ok(seen[1] > 0, 'second call gets the first send time');
  input.dispose();
});

// ------------------------------------------------------------ server-closed connection recovery

test('server closed the connection while in a room: reconnects after 1 s, backing off to 10 s', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const socket = new FakeSocket();
  const stop = installServerDropRecovery(socket as never, () => true);
  socket.connected = false;
  socket.active = false;
  socket.fire('disconnect', 'io server disconnect');
  mock.timers.tick(SERVER_DROP_RETRY_MS - 1);
  assert.equal(socket.connects, 0);
  mock.timers.tick(1);
  assert.equal(socket.connects, 1, 'first retry after 1 s');
  // Dropped again before it got back: the next wait doubles, up to the cap.
  const waits: number[] = [];
  for (let i = 0; i < 6; i++) {
    socket.active = false;
    const before = socket.connects;
    socket.fire('disconnect', 'io server disconnect');
    let waited = 0;
    while (socket.connects === before && waited < 60_000) {
      mock.timers.tick(100);
      waited += 100;
    }
    waits.push(waited);
  }
  assert.deepEqual(waits, [2000, 4000, 8000, 10_000, 10_000, 10_000]);
  socket.connected = true;
  socket.fire('connect');
  socket.connected = false;
  socket.active = false;
  socket.fire('disconnect', 'io server disconnect');
  mock.timers.tick(SERVER_DROP_RETRY_MS);
  assert.equal(socket.connects, 8, 'a successful connect resets the wait to 1 s');
  assert.equal(SERVER_DROP_RETRY_MAX_MS, 10_000);
  stop();
});

test('not in a room: waits for the player (tap, key or coming back to the tab), not a timer', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const socket = new FakeSocket();
  const stop = installServerDropRecovery(socket as never, () => false);
  socket.connected = false;
  socket.active = false;
  socket.fire('disconnect', 'io server disconnect');
  mock.timers.tick(60_000);
  assert.equal(socket.connects, 0, 'an idle page does not reconnect on its own');
  gesture();
  assert.equal(socket.connects, 1, 'a tap brings it back');
  gesture();
  assert.equal(socket.connects, 1, 'only once');
  // Again, this time by returning to the tab.
  socket.active = false;
  socket.fire('disconnect', 'io server disconnect');
  setHidden(true);
  assert.equal(socket.connects, 1, 'not while hidden');
  setHidden(false);
  assert.equal(socket.connects, 2);
  stop();
});

test('other disconnect reasons are left to socket.io (it retries those itself)', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const socket = new FakeSocket();
  const stop = installServerDropRecovery(socket as never, () => true);
  socket.active = false;
  for (const r of ['transport close', 'ping timeout', 'transport error', 'io client disconnect']) socket.fire('disconnect', r);
  mock.timers.tick(30_000);
  gesture();
  assert.equal(socket.connects, 0);
  stop();
});

test('connection refused by the server (busy shared network): retried with backoff', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const socket = new FakeSocket();
  const stop = installServerDropRecovery(socket as never, () => false);
  socket.connected = false;
  socket.active = false; // what socket.io does after a middleware refusal
  socket.fire('connect_error', new Error('Too many connections from your network — try again shortly'));
  mock.timers.tick(SERVER_DROP_RETRY_MS);
  assert.equal(socket.connects, 1);
  socket.active = false;
  socket.fire('connect_error', new Error('again'));
  mock.timers.tick(SERVER_DROP_RETRY_MS);
  assert.equal(socket.connects, 1, 'backed off');
  mock.timers.tick(SERVER_DROP_RETRY_MS);
  assert.equal(socket.connects, 2);
  // While socket.io itself is still retrying (active), we stay out of the way.
  socket.active = true;
  socket.fire('connect_error', new Error('network'));
  mock.timers.tick(60_000);
  assert.equal(socket.connects, 2);
  stop();
});
