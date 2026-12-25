/**
 * Saved seats (localStorage): scoped by room code, expire with the reconnect window, survive
 * corruption, can't be erased by a tab that lost the seat, and the "taken over by a newer tab" kick
 * keeps the seat for that newer tab.
 */
import { MemoryStorage } from './fakeBrowser';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createSeatStore,
  DEFAULT_GRACE_MS,
  KICKED_BY_NEWER_TAB,
  kickEndsSeat,
  MAX_SAVED_SEATS,
  RETENTION_MS,
  SEATS_KEY,
} from '../src/services/seatStore';

const GRACE = 300_000;
const seat = (code: string, playerId = 'pAAAAAAA', name = 'AZ') => ({ code, playerId, token: `t${playerId}`.padEnd(32, 'x'), name, graceMs: GRACE });

function setup() {
  const storage = new MemoryStorage();
  let t = 1_000_000;
  const store = createSeatStore(() => storage, () => t);
  return { storage, store, advance: (ms: number) => (t += ms), now: () => t };
}

test('a saved seat is scoped to its room code', () => {
  const { store } = setup();
  store.save(seat('ABCDEF'));
  assert.equal(store.get('ABCDEF')?.playerId, 'pAAAAAAA');
  assert.equal(store.get('ZZZZZZ'), null, 'never offered for another room');
});

test('one seat per room: saving again for the same room replaces it', () => {
  const { store } = setup();
  store.save(seat('ABCDEF', 'pOLDOLD1', 'Old'));
  store.save(seat('ABCDEF', 'pNEWNEW1', 'New'));
  assert.equal(store.get('ABCDEF')?.playerId, 'pNEWNEW1');
  assert.equal(store.get('ABCDEF')?.name, 'New');
});

test('seats in different rooms are kept side by side (switching rooms in different tabs)', () => {
  const { store } = setup();
  store.save(seat('ROOMAA', 'pAAAAAAA'));
  store.save(seat('ROOMBB', 'pBBBBBBB'));
  assert.equal(store.get('ROOMAA')?.playerId, 'pAAAAAAA');
  assert.equal(store.get('ROOMBB')?.playerId, 'pBBBBBBB');
});

test('refresh timer never ran (tab suspended, timers paused): the seat is still offered', () => {
  // The server may still hold this seat (connected background tab, fresh window after a server
  // restart): the client's "last seen" can't tell, so it must not hide the seat. The server decides.
  const { store, advance } = setup();
  store.save(seat('ABCDEF'));
  advance(GRACE + 60_000 + 1); // past where the old expiry (window + 1 min) used to hide it
  assert.ok(store.get('ABCDEF'), 'still offered just after the reconnect window');
  advance(3 * 60 * 60_000); // hours with no refresh at all
  assert.equal(store.get('ABCDEF')?.token, seat('ABCDEF').token, 'still offered (stale is fine: the server rejects a dead seat)');
});

test('dropped only after the retention limit (housekeeping, not a validity check)', () => {
  const { store, advance } = setup();
  store.save(seat('ABCDEF'));
  advance(RETENTION_MS);
  assert.ok(store.get('ABCDEF'));
  advance(1);
  assert.equal(store.get('ABCDEF'), null);
});

test('touch pushes the retention limit forward, but only for the same player id', () => {
  const { store, advance } = setup();
  store.save(seat('ABCDEF', 'pAAAAAAA'));
  advance(RETENTION_MS - 1000);
  store.touch('ABCDEF', 'pAAAAAAA');
  advance(RETENTION_MS - 1000);
  assert.ok(store.get('ABCDEF'), 'touched → kept');
  store.touch('ABCDEF', 'pSOMEONE');
  advance(2000);
  assert.equal(store.get('ABCDEF'), null, "another player's touch doesn't extend it");
});

test('a device clock set back (entry slightly in the future) still offers the seat', () => {
  const { storage, store, now } = setup();
  storage.setItem(SEATS_KEY, JSON.stringify([{ ...seat('ABCDEF'), savedAt: now() + 2 * 60 * 60_000 }]));
  assert.ok(store.get('ABCDEF'));
});

test('remove needs the matching player id: a tab that lost the seat cannot erase a newer one', () => {
  const { store } = setup();
  store.save(seat('ABCDEF', 'pNEWNEW1'));
  store.remove('ABCDEF', 'pOLDOLD1');
  assert.equal(store.get('ABCDEF')?.playerId, 'pNEWNEW1');
  store.remove('ABCDEF', 'pNEWNEW1');
  assert.equal(store.get('ABCDEF'), null);
});

test('corrupt, tampered or future-dated entries are ignored and pruned', () => {
  const { storage, store, now } = setup();
  storage.setItem(SEATS_KEY, '{not json');
  assert.equal(store.get('ABCDEF'), null);
  const good = { ...seat('GOODGD'), savedAt: now() };
  storage.setItem(
    SEATS_KEY,
    JSON.stringify([
      { code: 'ABCDEF', playerId: 'p1', token: 42, name: 'x', savedAt: now(), graceMs: GRACE }, // token not a string
      { code: 'abc', playerId: 'p1', token: 't'.repeat(32), name: 'x', savedAt: now(), graceMs: GRACE }, // bad code
      { ...seat('FUTURE'), savedAt: now() + RETENTION_MS + 60_000 }, // implausibly far in the future
      { ...seat('NOWIN1'), graceMs: -5, savedAt: now() },
      good,
      { ...seat('GOODGD', 'pDUPLICA'), savedAt: now() }, // duplicate code: first one wins
    ]),
  );
  assert.equal(store.get('ABCDEF'), null);
  assert.equal(store.get('FUTURE'), null);
  assert.equal(store.get('NOWIN1'), null);
  assert.equal(store.get('GOODGD')?.playerId, good.playerId);
  assert.equal(JSON.parse(storage.getItem(SEATS_KEY)!).length, 1, 'pruned on read');
});

test('at most MAX_SAVED_SEATS rooms are kept, newest first', () => {
  const { store } = setup();
  for (let i = 0; i < MAX_SAVED_SEATS + 2; i++) store.save(seat(`ROOM0${i}`, `p${i}AAAAAA`));
  assert.equal(store.get('ROOM00'), null);
  assert.equal(store.get('ROOM01'), null);
  assert.ok(store.get(`ROOM0${MAX_SAVED_SEATS + 1}`));
});

test('storage unavailable or throwing: nothing breaks, nothing is offered', () => {
  const none = createSeatStore(() => null);
  none.save(seat('ABCDEF'));
  assert.equal(none.get('ABCDEF'), null);
  const throwing = createSeatStore(() => ({
    getItem: () => null,
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {},
  }));
  assert.doesNotThrow(() => throwing.save(seat('ABCDEF')));
});

test('a missing reconnect window falls back to the server default', () => {
  const { store } = setup();
  store.save({ ...seat('ABCDEF'), graceMs: 0 });
  assert.equal(store.get('ABCDEF')?.graceMs, DEFAULT_GRACE_MS);
});

test('kick policy: a newer tab taking the seat keeps it saved; any other kick ends it', () => {
  assert.equal(kickEndsSeat(KICKED_BY_NEWER_TAB), false);
  assert.equal(kickEndsSeat('Room closed due to inactivity'), true);
  assert.equal(kickEndsSeat('anything else'), true);
});

test("the newer-tab kick reason matches the server's exact text", () => {
  const server = readFileSync(fileURLToPath(new URL('../../server/src/sockets/socketHandlers.ts', import.meta.url)), 'utf8');
  assert.ok(server.includes(`old.emit('room:kicked', '${KICKED_BY_NEWER_TAB}')`), 'client and server agree on the reason text');
});
