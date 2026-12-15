/**
 * Elimination-only scoring — runs the real GameEngine (server physics, KO attribution, results).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KO_CREDIT_MS, POINTS_PER_ELIMINATION, TICK_RATE } from '../../src/game/constants';
import { eliminationPointsFor, placementPointsFor, roundPointsFor } from '../../src/game/scoring';
import { dashKnockOut, makeMatch } from './engineHarness';

const statOf = (h: ReturnType<typeof makeMatch>, id: string) => h.results!.stats.find((s) => s.id === id)!;

test('points table: 1st +3, 2nd +2, 3rd and below 0, +1 per elimination', () => {
  assert.equal(POINTS_PER_ELIMINATION, 1);
  assert.deepEqual([1, 2, 3, 4, 5, 8].map((p) => placementPointsFor(p)), [3, 2, 0, 0, 0, 0]);
  assert.deepEqual([0, 1, 3, 5].map(eliminationPointsFor), [0, 1, 3, 5]);
  // The worked examples from the rules.
  assert.equal(roundPointsFor(1, 2), 5); // A: 1st + 2 KOs
  assert.equal(roundPointsFor(2, 3), 5); // B: 2nd + 3 KOs
  assert.equal(roundPointsFor(3, 2), 2); // C: 3rd + 2 KOs
  assert.equal(roundPointsFor(4, 1), 1); // D: 4th + 1 KO
  assert.equal(placementPointsFor(1, true), 0, 'leaving mid-round earns no placement points');
});

test('one valid elimination awards exactly one point', () => {
  const h = makeMatch(['A', 'B', 'C']);
  dashKnockOut(h, 'A', 'B');
  assert.ok(h.until(() => h.eliminations().length === 1), 'B should be knocked out');
  const [e] = h.eliminations();
  assert.equal(e.id, 'B');
  assert.equal(e.by, 'A');
  assert.equal(e.reason, 'ring');
  assert.equal(h.engine.players.get('A')!.knockouts, 1);
  // Finish the match: C walks out alone (no credit).
  h.engine.setInput('A', 0, 0);
  h.place('A', 0, 0);
  h.place('C', h.engine.arena.radius - 5, 0);
  h.engine.setInput('C', 1, 0);
  assert.ok(h.until(() => !!h.results));
  const a = statOf(h, 'A');
  assert.equal(a.knockouts, 1);
  assert.equal(a.placementPoints, 3, 'A won the round');
  assert.equal(a.points, 4, '3 (1st) + 1 (one KO)');
  assert.equal(statOf(h, 'C').points, 2, 'C: 2nd place, no KOs');
  assert.equal(statOf(h, 'B').points, 0, 'B: 3rd place, no KOs');
});

test('multiple eliminations accumulate; winning is worth exactly +3, nothing more', () => {
  const h = makeMatch(['A', 'B', 'C', 'D']);
  for (const victim of ['B', 'C', 'D']) {
    // Wait out the dash cooldown, then knock the next one out.
    h.step(Math.ceil(2.1 * TICK_RATE));
    dashKnockOut(h, 'A', victim);
    const before = h.eliminations().length;
    assert.ok(h.until(() => h.eliminations().length === before + 1), `${victim} should go out`);
    assert.equal(h.eliminations().at(-1)!.by, 'A');
    h.engine.setInput('A', 0, 0);
    h.place('A', 0, 0);
  }
  assert.ok(h.results, 'match finished');
  assert.equal(h.results!.winnerId, 'A');
  const a = statOf(h, 'A');
  assert.equal(a.knockouts, 3);
  assert.equal(a.placementPoints, 3);
  assert.equal(a.points, 6, '3 for 1st + 3 KOs');
  assert.equal(statOf(h, 'D').placementPoints, 2, 'last one knocked out is 2nd');
  for (const id of ['B', 'C']) assert.equal(statOf(h, id).points, 0);
});

test('placement points without knockouts: 1st 3, 2nd 2, 3rd 0', () => {
  const h = makeMatch(['A', 'B', 'C']);
  for (const id of ['B', 'C']) {
    h.place(id, h.engine.arena.radius - 5, id === 'B' ? 40 : -40);
    h.engine.setInput(id, 1, 0);
  }
  assert.ok(h.until(() => !!h.results));
  assert.equal(h.results!.winnerId, 'A');
  for (const s of h.results!.stats) {
    assert.equal(s.knockouts, 0);
    assert.equal(s.points, [3, 2, 0][s.placement - 1], `placement ${s.placement}`);
  }
  assert.ok(h.eliminations().every((e) => e.by === null));
});

test('environmental falls do not create points (walk-off, and fall after the credit window)', () => {
  const h = makeMatch(['A', 'B', 'C']);
  // B is bumped by a dash but stays inside; walks out well after the window.
  const r = h.engine.arena.radius;
  h.place('B', 0, 0);
  h.place('A', -70, 0);
  h.engine.setInput('A', 1, 0);
  h.engine.requestDash('A');
  assert.ok(h.until(() => h.events.some((e) => e.type === 'hit' && e.target === 'B')), 'A should hit B');
  h.engine.setInput('A', 0, 0);
  // Let them settle, then wait past the credit window.
  h.step(Math.ceil(((KO_CREDIT_MS + 300) / 1000) * TICK_RATE));
  assert.equal(h.eliminations().length, 0, 'the hit alone did not eliminate B');
  h.place('B', r - 5, 0);
  h.engine.setInput('B', 1, 0);
  assert.ok(h.until(() => h.eliminations().length === 1));
  assert.equal(h.eliminations()[0].by, null, 'late walk-off is not credited');
  assert.equal(h.engine.players.get('A')!.knockouts, 0);
});

test('arena shrink eliminations without a hit are not credited', () => {
  const h = makeMatch(['A', 'B', 'C']);
  // Nobody moves; skip forward until the arena closes on them.
  for (const id of ['A', 'B', 'C']) h.engine.setInput(id, 0, 0);
  h.place('A', 0, 0);
  h.place('B', 300, 0);
  h.place('C', -300, 0);
  assert.ok(h.until(() => !!h.results, TICK_RATE * 140));
  assert.ok(h.eliminations().length >= 2);
  assert.ok(h.eliminations().every((e) => e.by === null));
  assert.ok(h.results!.stats.every((s) => s.knockouts === 0 && s.points === s.placementPoints));
});

test('leaving mid-match never awards a point, even right after being hit', () => {
  const h = makeMatch(['A', 'B', 'C']);
  h.place('B', 0, 0);
  h.place('A', -70, 0);
  h.engine.setInput('A', 1, 0);
  h.engine.requestDash('A');
  assert.ok(h.until(() => h.events.some((e) => e.type === 'hit' && e.target === 'B')));
  h.engine.forfeit('B', h.now); // inside the credit window
  const e = h.eliminations().find((x) => x.id === 'B')!;
  assert.equal(e.reason, 'left');
  assert.equal(e.by, null);
  assert.equal(h.engine.players.get('A')!.knockouts, 0);
  // Finish the round: the leaver gets no placement points even though they were "2nd last" out.
  h.place('C', h.engine.arena.radius - 5, 0);
  h.engine.setInput('C', 1, 0);
  assert.ok(h.until(() => !!h.results));
  const b = statOf(h, 'B');
  assert.equal(b.left, true);
  assert.equal(b.points, 0);
});

test('a disconnected player stays in the arena (no auto-elimination) and walking off is not a KO', () => {
  const h = makeMatch(['A', 'B', 'C']);
  h.engine.setConnected('B', false, h.now);
  h.step(Math.ceil(10 * TICK_RATE));
  assert.equal(h.engine.players.get('B')!.alive, true, 'still in play 10s after disconnecting');
  assert.equal(h.eliminations().length, 0);
});

test('a disconnected player who is knocked out of the arena still counts as a real KO', () => {
  const h = makeMatch(['A', 'B', 'C']);
  h.engine.setConnected('B', false, h.now);
  dashKnockOut(h, 'A', 'B');
  assert.ok(h.until(() => h.eliminations().length === 1, TICK_RATE));
  assert.equal(h.eliminations()[0].reason, 'ring');
  assert.equal(h.eliminations()[0].by, 'A');
});

test('duplicate elimination events cannot award duplicate points', () => {
  const h = makeMatch(['A', 'B', 'C']);
  dashKnockOut(h, 'A', 'B');
  assert.ok(h.until(() => h.eliminations().length === 1));
  // Try every other path that could eliminate B again.
  h.engine.forfeit('B', h.now);
  h.engine.setConnected('B', false, h.now);
  h.step(Math.ceil(6 * TICK_RATE));
  (h.engine as unknown as { eliminate: (l: unknown[], n: number, r: string) => void }).eliminate([h.engine.players.get('B')], h.now, 'ring');
  assert.equal(h.eliminations().filter((e) => e.id === 'B').length, 1, 'B eliminated exactly once');
  assert.equal(h.engine.players.get('A')!.knockouts, 1);
});

test('a victim hit twice by the same attacker is still one point', () => {
  const h = makeMatch(['A', 'B', 'C']);
  h.place('B', 0, 0);
  h.place('A', -70, 0);
  h.engine.setInput('A', 1, 0);
  h.engine.requestDash('A');
  assert.ok(h.until(() => h.events.filter((e) => e.type === 'hit').length === 1));
  h.step(Math.ceil(2.1 * TICK_RATE));
  h.engine.setInput('A', 0, 0);
  dashKnockOut(h, 'A', 'B');
  assert.ok(h.until(() => h.eliminations().length === 1));
  assert.equal(h.engine.players.get('A')!.knockouts, 1);
});

test('self-inflicted falls are never credited to yourself', () => {
  const h = makeMatch(['A', 'B', 'C']);
  const a = h.engine.players.get('A')!;
  a.lastHitBy = 'A';
  a.lastHitAt = h.now;
  h.place('A', h.engine.arena.radius - 5, 0);
  h.engine.setInput('A', 1, 0);
  assert.ok(h.until(() => h.eliminations().length === 1));
  assert.equal(h.eliminations()[0].by, null);
  assert.equal(a.knockouts, 0);
});

test('results: points always equal placement points + knockouts for every player', () => {
  const h = makeMatch(['A', 'B', 'C']);
  dashKnockOut(h, 'A', 'B');
  assert.ok(h.until(() => h.eliminations().length === 1));
  h.place('C', h.engine.arena.radius - 5, 0);
  h.engine.setInput('C', 1, 0);
  assert.ok(h.until(() => !!h.results));
  for (const s of h.results!.stats) assert.equal(s.points, s.placementPoints + s.knockouts);
  assert.deepEqual(
    h.results!.stats.map((s) => s.placement),
    [1, 2, 3],
    'results are ordered by placement',
  );
});
