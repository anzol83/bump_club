/** Session scoreboard: accumulation, ordering rules, integrity guards. Pure logic, no timers. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../../src/session/Session';
import type { MatchResults, PlayerStats } from '../../src/types/protocol';

const P = (id: string, slot: number) => ({ id, name: id, color: '#fff', shape: 'circle' as const, slot });

/** Build round results: `order` is the finishing order (winner first); kos maps id → knockouts. */
function round(order: string[], kos: Record<string, number> = {}, left: string[] = []): MatchResults {
  const stats: PlayerStats[] = order.map((id, i) => {
    const placement = i + 1;
    const isLeft = left.includes(id);
    const placementPoints = isLeft ? 0 : placement === 1 ? 3 : placement === 2 ? 2 : 0;
    const knockouts = kos[id] ?? 0;
    return { id, name: id, color: '#fff', shape: 'circle', placement, placementPoints, knockouts, points: placementPoints + knockouts, hitsLanded: knockouts, dashes: 1, survivedMs: 1000, left: isLeft };
  });
  return { mode: order.length === 2 ? 'duel' : 'ffa', winnerId: order[0], durationMs: 1000, stats };
}

test('only 10, 20 or 30 rounds can be configured, and only before the start', () => {
  const s = new Session();
  assert.equal(s.rounds, 10, 'default');
  for (const bad of [0, 5, 15, 31, -10, 10.5, '20', null, undefined, NaN, {}]) assert.equal(s.configure(bad), false, String(bad));
  assert.equal(s.configure(20), true);
  assert.equal(s.configure(30), true);
  assert.equal(s.configure(10), true);
  s.start([P('a', 0), P('b', 1)]);
  assert.equal(s.configure(20), false, 'fixed once started');
  assert.equal(s.rounds, 10);
});

test('worked example: round totals = placement + eliminations', () => {
  const s = new Session();
  s.start(['A', 'B', 'C', 'D'].map(P));
  const sum = s.recordRound(1, round(['A', 'B', 'C', 'D'], { A: 2, B: 3, C: 2, D: 1 }))!;
  const pts = Object.fromEntries(sum.lines.map((l) => [l.id, l.points]));
  assert.deepEqual(pts, { A: 5, B: 5, C: 2, D: 1 });
  const placement = Object.fromEntries(sum.lines.map((l) => [l.id, l.placementPoints]));
  assert.deepEqual(placement, { A: 3, B: 2, C: 0, D: 0 });
});

test('points accumulate across rounds and the summary shows the running total', () => {
  const s = new Session();
  s.start(['A', 'B', 'C'].map(P));
  s.recordRound(1, round(['A', 'B', 'C'], { A: 1 }));
  s.recordRound(2, round(['C', 'A', 'B'], { C: 2 }));
  const sum = s.recordRound(3, round(['B', 'C', 'A'], {}))!;
  const st = Object.fromEntries(s.standings().map((r) => [r.id, r]));
  assert.equal(st.A.points, 3 + 1 + 2 + 0);
  assert.equal(st.B.points, 2 + 0 + 3);
  assert.equal(st.C.points, 0 + 3 + 2 + 2);
  assert.equal(st.C.knockouts, 2);
  assert.equal(st.A.firsts, 1);
  assert.equal(st.A.seconds, 1);
  assert.equal(st.A.roundsPlayed, 3);
  assert.equal(sum.lines.find((l) => l.id === 'C')!.sessionPoints, st.C.points);
  for (const r of s.standings()) assert.equal(r.points, r.placementPoints + r.knockouts);
});

test('rounds must be recorded in order, exactly once (no duplicates, no skips)', () => {
  const s = new Session();
  s.start(['A', 'B'].map(P));
  assert.equal(s.recordRound(2, round(['A', 'B'])), null, 'cannot skip round 1');
  assert.ok(s.recordRound(1, round(['A', 'B'], { A: 1 })));
  assert.equal(s.recordRound(1, round(['A', 'B'], { A: 1 })), null, 'round 1 again is rejected');
  assert.equal(s.standings()[0].points, 4, 'scored once');
  assert.equal(s.completedRounds, 1);
});

test('the session completes after exactly the chosen number of rounds', () => {
  for (const n of [10, 20, 30] as const) {
    const s = new Session();
    s.configure(n);
    s.start(['A', 'B'].map(P));
    for (let r = 1; r <= n; r++) {
      assert.equal(s.isComplete, false);
      assert.ok(s.recordRound(r, round(r % 2 ? ['A', 'B'] : ['B', 'A'])));
    }
    assert.equal(s.isComplete, true);
    assert.equal(s.recordRound(n + 1, round(['A', 'B'])), null, 'no round after the last');
  }
});

test('ranking: points, then 1st places, then eliminations, then 2nd places, then join order', () => {
  const s = new Session();
  s.start([P('A', 0), P('B', 1), P('C', 2), P('D', 3)]);
  // A: 3+0  B: 2+1  → both 3 points; A has a first place → A ahead.
  s.recordRound(1, round(['A', 'B', 'C', 'D'], { B: 1 }));
  let ids = s.standings().map((r) => r.id);
  assert.deepEqual(ids.slice(0, 2), ['A', 'B']);
  // C and D: equal points/firsts; C gets a KO → ahead.
  const s2 = new Session();
  s2.start([P('A', 0), P('B', 1), P('C', 2), P('D', 3)]);
  s2.recordRound(1, round(['A', 'D', 'C', 'B'], { C: 2 })); // A 3, D 2, C 2 (2 KOs), B 0
  ids = s2.standings().map((r) => r.id);
  assert.deepEqual(ids, ['A', 'C', 'D', 'B'], 'C (2 pts via KOs) ahead of D (2 pts via 2nd) on eliminations');
  // Full tie → earlier join slot first.
  const s3 = new Session();
  s3.start([P('Z', 0), P('Y', 1)]);
  ids = s3.standings().map((r) => r.id);
  assert.deepEqual(ids, ['Z', 'Y']);
  for (const st of [s, s2, s3]) for (const r of st.standings()) assert.equal(r.points, r.placementPoints + r.knockouts, 'tie-breaks never add points');
});

test('a new session starts from zero', () => {
  const s = new Session();
  s.start(['A', 'B'].map(P));
  s.recordRound(1, round(['A', 'B'], { A: 1 }));
  s.reset();
  assert.equal(s.started, false);
  s.start(['A', 'B'].map(P));
  assert.ok(s.standings().every((r) => r.points === 0 && r.roundsPlayed === 0));
  assert.equal(s.lastRound, null);
});

test('players who leave keep their points on the board; leavers get no placement points', () => {
  const s = new Session();
  s.start(['A', 'B', 'C'].map(P));
  s.recordRound(1, round(['A', 'B', 'C'], { A: 1 }, ['B']));
  s.markLeft('B');
  const b = s.standings().find((r) => r.id === 'B')!;
  assert.equal(b.left, true);
  assert.equal(b.points, 0);
  assert.equal(b.seconds, 0, 'a 2nd place with no points is not counted as a 2nd-place finish');
});

test('JSON round-trip keeps everything (for restart persistence)', () => {
  const s = new Session();
  s.configure(20);
  s.start(['A', 'B'].map(P));
  s.recordRound(1, round(['A', 'B'], { A: 2 }));
  const r = Session.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.equal(r.rounds, 20);
  assert.equal(r.completedRounds, 1);
  assert.deepEqual(r.standings(), s.standings());
  assert.equal(r.recordRound(1, round(['A', 'B'])), null, 'restored session still rejects a repeat');
});
