/**
 * Connection guards: requests settle exactly once and leave no timer behind; the connection check
 * after time away / coming back online can't loop, can't exceed the server's ping rate limit and
 * never closes a connection newer than the one it checked.
 */
import { setHidden } from './fakeBrowser';
import { test, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const guards = await import('../src/services/connectionGuards');
const { sendRequest, installLinkCheck, NO_RESPONSE, LINK_CHECK_AFTER_HIDDEN_MS, LINK_CHECK_TIMEOUT_MS, LINK_CHECK_MIN_INTERVAL_MS } = guards;

type Fn = (...a: unknown[]) => void;
class FakeSocket {
  connected = true;
  active = true;
  connects = 0;
  emitted: string[] = [];
  lastAck: Fn | null = null;
  pings: Array<() => void> = []; // answer the n-th ping
  private ls = new Map<string, Set<Fn>>();
  io = { engine: new FakeEngine() };
  on(ev: string, fn: Fn) {
    if (!this.ls.has(ev)) this.ls.set(ev, new Set());
    this.ls.get(ev)!.add(fn);
    return this;
  }
  off(ev: string, fn: Fn) {
    this.ls.get(ev)?.delete(fn);
    return this;
  }
  listeners(ev: string) {
    return this.ls.get(ev)?.size ?? 0;
  }
  connect() {
    this.connects++;
    return this;
  }
  fireConnect() {
    this.connected = true;
    for (const fn of [...(this.ls.get('connect') ?? [])]) fn();
  }
  emit(ev: string, ...args: unknown[]) {
    this.emitted.push(ev);
    const ack = args.at(-1);
    if (typeof ack === 'function') this.lastAck = ack as Fn;
    return this;
  }
  timeout(ms: number) {
    return {
      emit: (ev: string, cb: (err: Error | null, t?: number) => void) => {
        this.emitted.push(ev);
        let done = false;
        const t = setTimeout(() => {
          if (!done) (done = true), cb(new Error('operation has timed out'));
        }, ms);
        this.pings.push(() => {
          if (!done) (done = true), clearTimeout(t), cb(null, Date.now());
        });
      },
    };
  }
}
class FakeEngine {
  closes = 0;
  close() {
    this.closes++;
  }
}

const flush = () => new Promise((r) => setImmediate(r));
const created = new Set<unknown>();
const cleared = new Set<unknown>();

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  // count timers on top of the mocked ones
  const st = globalThis.setTimeout;
  const ct = globalThis.clearTimeout;
  created.clear();
  cleared.clear();
  globalThis.setTimeout = ((fn: Fn, ms?: number) => {
    const id = st(fn, ms);
    created.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: unknown) => {
    cleared.add(id);
    ct(id as never);
  }) as typeof clearTimeout;
});
afterEach(() => {
  mock.timers.reset();
  setHidden(false);
});

const sock = (s: FakeSocket) => s as never;

// ---------------------------------------------------------------------------------------------
// sendRequest
// ---------------------------------------------------------------------------------------------

test('answer first: resolves with it and its timeout timer is cleared', async () => {
  const s = new FakeSocket();
  const p = sendRequest<{ ok: true; v: number }>(sock(s), (so, ack) => (so as unknown as FakeSocket).emit('room:create', {}, ack));
  await flush();
  assert.deepEqual(s.emitted, ['room:create']);
  assert.equal(created.size, 1, 'one timeout timer');
  s.lastAck!({ ok: true, v: 7 });
  assert.deepEqual(await p, { ok: true, v: 7 });
  assert.deepEqual([...created], [...cleared], 'timer cleared when the answer came');
  mock.timers.tick(20_000); // nothing left to fire
});

test('timeout first: resolves NO_RESPONSE once; a late answer is ignored', async () => {
  const s = new FakeSocket();
  let settles = 0;
  const p = sendRequest(sock(s), (so, ack) => (so as unknown as FakeSocket).emit('lobby:start', {}, ack)).then((r) => (settles++, r));
  await flush();
  mock.timers.tick(8000);
  assert.deepEqual(await p, { ok: false, error: NO_RESPONSE });
  s.lastAck!({ ok: true }); // the server answers after we gave up
  await flush();
  assert.equal(settles, 1);
});

test('offline: never emitted if no connection within the time limit; nothing queued', async () => {
  const s = new FakeSocket();
  s.connected = false;
  s.active = false;
  const p = sendRequest(sock(s), (so, ack) => (so as unknown as FakeSocket).emit('room:join', {}, ack));
  await flush();
  assert.equal(s.connects, 1, 'asks socket.io to connect');
  mock.timers.tick(8000);
  assert.deepEqual(await p, { ok: false, error: NO_RESPONSE });
  assert.deepEqual(s.emitted, [], 'never sent');
  assert.equal(s.listeners('connect'), 0, 'connect listener removed');
  s.fireConnect(); // connection returns later: still nothing sent
  await flush();
  assert.deepEqual(s.emitted, []);
});

test('offline then back within the limit: sent once, and the overall deadline still applies', async () => {
  const s = new FakeSocket();
  s.connected = false;
  const p = sendRequest(sock(s), (so, ack) => (so as unknown as FakeSocket).emit('room:join', {}, ack));
  await flush();
  assert.equal(s.connects, 0, 'already reconnecting (active): no extra connect()');
  mock.timers.tick(3000);
  s.fireConnect();
  await flush();
  assert.deepEqual(s.emitted, ['room:join']);
  mock.timers.tick(5000); // 3 s + 5 s = 8 s total
  assert.deepEqual(await p, { ok: false, error: NO_RESPONSE });
  assert.equal(s.listeners('connect'), 0);
});

// ---------------------------------------------------------------------------------------------
// installLinkCheck
// ---------------------------------------------------------------------------------------------

const online = () => window.dispatchEvent(new Event('online'));
const pingCount = (s: FakeSocket) => s.emitted.filter((e) => e === 'net:ping').length;

test('a burst of online events sends one check, not one per event; next allowed after the interval', () => {
  const s = new FakeSocket();
  const off = installLinkCheck(sock(s));
  for (let i = 0; i < 20; i++) online();
  assert.equal(pingCount(s), 1);
  s.pings[0](); // answered: link is fine
  for (let i = 0; i < 20; i++) online();
  assert.equal(pingCount(s), 1, 'still inside the minimum interval');
  mock.timers.tick(LINK_CHECK_MIN_INTERVAL_MS);
  online();
  online();
  assert.equal(pingCount(s), 2);
  s.pings[1]();
  assert.equal(s.io.engine.closes, 0, 'answered checks never drop the connection');
  off();
});

test('worst case stays inside the server ping limit (burst 5, refill 2/s)', () => {
  const s = new FakeSocket();
  const off = installLinkCheck(sock(s));
  for (let t = 0; t < 60_000; t += 100) {
    online();
    s.pings.at(-1)?.();
    mock.timers.tick(100);
  }
  assert.ok(pingCount(s) <= 60_000 / LINK_CHECK_MIN_INTERVAL_MS, `${pingCount(s)} checks in 60 s`);
  off();
});

test('unanswered check closes that connection once; socket.io reconnects by itself', () => {
  const s = new FakeSocket();
  const off = installLinkCheck(sock(s));
  online();
  mock.timers.tick(LINK_CHECK_TIMEOUT_MS);
  assert.equal(s.io.engine.closes, 1);
  online(); // still within the interval: no second check, no second close
  mock.timers.tick(LINK_CHECK_TIMEOUT_MS);
  assert.equal(s.io.engine.closes, 1);
  off();
});

test('a check never closes a newer connection that socket.io opened meanwhile', () => {
  const s = new FakeSocket();
  const off = installLinkCheck(sock(s));
  online();
  const checked = s.io.engine;
  s.io.engine = new FakeEngine(); // socket.io noticed the dead link and reconnected on its own
  mock.timers.tick(LINK_CHECK_TIMEOUT_MS);
  assert.equal(checked.closes, 0);
  assert.equal(s.io.engine.closes, 0);
  off();
});

test('offline device: online / visible only call connect(), never ping', () => {
  const s = new FakeSocket();
  s.connected = false;
  const off = installLinkCheck(sock(s));
  online();
  setHidden(true);
  mock.timers.tick(10_000);
  setHidden(false);
  assert.equal(s.connects, 2);
  assert.equal(pingCount(s), 0);
  off();
});

test('visibility: short absence → no check; ≥ 3 s → one check; repeated "visible" events → no more', () => {
  const s = new FakeSocket();
  const off = installLinkCheck(sock(s));
  setHidden(true);
  mock.timers.tick(LINK_CHECK_AFTER_HIDDEN_MS - 1);
  setHidden(false);
  assert.equal(pingCount(s), 0, 'quick tab switch: no check');
  setHidden(true);
  mock.timers.tick(LINK_CHECK_AFTER_HIDDEN_MS);
  setHidden(false);
  assert.equal(pingCount(s), 1);
  s.pings[0]();
  mock.timers.tick(LINK_CHECK_MIN_INTERVAL_MS);
  document.dispatchEvent(new Event('visibilitychange')); // "visible" again with no hide in between
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(pingCount(s), 1, 'the absence was already handled');
  off();
});

test('uninstall removes both listeners', () => {
  const s = new FakeSocket();
  installLinkCheck(sock(s))();
  online();
  setHidden(true);
  mock.timers.tick(10_000);
  setHidden(false);
  assert.equal(pingCount(s), 0);
  assert.equal(s.connects, 0);
});
