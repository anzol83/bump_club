/**
 * Room session state machine, driven directly (no sockets): lobby config, round progression and timing,
 * duplicate/skip protection, pause/resume, reconnect windows, host handoff, AFK, restart restore.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Room, type RoomTimings } from '../../src/rooms/Room';
import type { RoomNotice, RoomState } from '../../src/types/protocol';
import type { IO } from '../../src/types/io';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fakeIO() {
  const sent: Array<{ ev: string; data: unknown }> = [];
  const emitter = { emit: (ev: string, data: unknown) => sent.push({ ev, data }) };
  // `sockets` is the minimum sendSnapshot() needs: one room member with no live connection to inspect.
  const io = {
    to: () => ({ ...emitter, volatile: emitter, except: () => emitter }),
    sockets: { adapter: { rooms: { get: () => new Set(['fake-socket']) } }, sockets: new Map() },
  } as unknown as IO;
  return {
    io,
    sent,
    notices: () => sent.filter((s) => s.ev === 'room:notice').map((s) => s.data as RoomNotice),
    states: () => sent.filter((s) => s.ev === 'room:state').map((s) => s.data as RoomState),
  };
}

const FAST: RoomTimings = { roundResultsMs: 120, countdownMs: 500, reconnectGraceMs: 400, hostHandoffMs: 150, afkAfterMs: 300 };

function setup(n: number, t: Partial<RoomTimings> = {}) {
  const f = fakeIO();
  const room = new Room('ABCDEF', f.io, 2, { ...FAST, ...t });
  const players = Array.from({ length: n }, (_, i) => {
    const r = room.addMember(`P${i}`, `sock${i}`);
    if (typeof r === 'string') throw new Error(r);
    return { ...r, sock: `sock${i}` };
  });
  return { room, players, ...f };
}

let clock = Date.now();
/** Run the room's engine until the round ends: P0 survives, everyone else walks off the edge. */
function playRound(room: Room, winnerIndex = 0) {
  const engine = room.engine!;
  for (let i = 0; i < 2000 && !engine.isPlaying; i++) room.tick((clock += 16.7));
  const ids = [...engine.players.keys()];
  ids.forEach((id, i) => {
    if (i === winnerIndex) return;
    const p = engine.players.get(id)!;
    p.x = engine.arena.radius - 3;
    p.y = i * 40;
    p.vx = 0;
    p.vy = 0;
    engine.setInput(id, 1, 0);
  });
  for (let i = 0; i < 2000 && !engine.isFinished; i++) room.tick((clock += 16.7));
  assert.ok(engine.isFinished, 'round finished');
}

test('host-only, lobby-only session length; invalid values rejected; everyone sees it', () => {
  const { room, players, states } = setup(3);
  assert.equal(room.publicState().session.rounds, 10);
  assert.equal(room.configure(players[1].member.id, 20), 'Only the host can do that');
  for (const bad of [5, 25, 0, '30', null]) assert.equal(room.configure(players[0].member.id, bad), 'Choose 10, 20 or 30 rounds');
  for (const ok of [20, 30, 10]) {
    assert.equal(room.configure(players[0].member.id, ok), null);
    assert.equal(states().at(-1)!.session.rounds, ok, 'broadcast to the room');
  }
  assert.equal(room.start(players[1].member.id, true), 'Only the host can do that');
  assert.equal(room.start(players[0].member.id, true), null);
  assert.equal(room.configure(players[0].member.id, 20), 'The session has already started');
  assert.equal(room.publicState().session.rounds, 10);
  room.dispose();
});

test('round loop: results → next round after the results delay, no duplicates, no skips, final after N', async () => {
  const { room, players, sent } = setup(2);
  room.configure(players[0].member.id, 10);
  room.start(players[0].member.id, true);
  const seenRounds: number[] = [];
  for (let r = 1; r <= 10; r++) {
    assert.equal(room.phase, 'countdown');
    assert.equal(room.publicState().session.round, r, `ROUND ${r} / 10`);
    seenRounds.push(room.publicState().session.round);
    playRound(room, r % 2);
    if (r < 10) {
      assert.equal(room.phase, 'round_results');
      const st = room.publicState();
      assert.equal(st.session.lastRound!.round, r);
      const wait = st.session.nextRoundAt! - st.serverNow;
      assert.ok(wait > 100 && wait <= 120, `next round scheduled after the results delay (${wait}ms)`);
      // Nothing can start the next round early.
      assert.equal(room.start(players[0].member.id, true), 'The session has already started');
      await sleep(FAST.roundResultsMs + 30);
    }
  }
  assert.deepEqual(seenRounds, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(room.phase, 'results', 'final leaderboard after exactly 10 rounds');
  assert.equal(room.session.completedRounds, 10);
  const st = room.publicState().session.standings;
  // Alternating winners in a duel: each round 3 (1st) + 2 (2nd), no KOs.
  assert.equal(st[0].points + st[1].points, 10 * 5);
  assert.equal(st[0].roundsPlayed, 10);
  assert.equal(sent.filter((s) => s.ev === 'game:results').length, 10, 'one result per round');
  await sleep(FAST.roundResultsMs + 50);
  assert.equal(room.phase, 'results', 'no stray timer starts an 11th round');
  room.dispose();
});

test('a duplicate finish for the same round is ignored (no double points)', () => {
  const { room, players } = setup(2);
  room.start(players[0].member.id, true);
  playRound(room);
  const before = JSON.stringify(room.publicState().session.standings);
  const results = room.results!;
  (room as unknown as { finishRound: (r: number, x: unknown) => void }).finishRound(1, results);
  assert.equal(JSON.stringify(room.publicState().session.standings), before);
  room.dispose();
});

test('new session after the final leaderboard starts from zero', async () => {
  const { room, players } = setup(2);
  room.start(players[0].member.id, true);
  (room.session as unknown as { _rounds: number })._rounds = 1; // shorten for the test
  playRound(room);
  assert.equal(room.phase, 'results');
  assert.equal(room.rematch(players[1].member.id), 'Only the host can do that');
  assert.equal(room.rematch(players[0].member.id), null);
  assert.equal(room.phase, 'lobby');
  room.start(players[0].member.id, true);
  assert.ok(room.publicState().session.standings.every((s) => s.points === 0));
  room.dispose();
});

test('disconnect keeps the seat and score for the reconnect window; resume restores it', async () => {
  const { room, players, notices } = setup(3);
  room.start(players[0].member.id, true);
  playRound(room);
  const pts = room.publicState().session.standings.find((s) => s.id === players[1].member.id)!.points;
  room.handleDisconnect(players[1].member.id, players[1].sock);
  const p = room.publicState().players.find((x) => x.id === players[1].member.id)!;
  assert.equal(p.connected, false);
  assert.ok(p.seatExpiresAt! > Date.now());
  assert.equal(p.afk, false, 'disconnected is never shown as AFK');
  assert.ok(notices().some((n) => n.type === 'disconnected'));
  // A stale socket id can't do anything.
  assert.equal(room.resume(players[1].member.id, 'x'.repeat(32), 'sockX'), 'Invalid session');
  assert.ok(room.resume(players[1].member.id, players[1].token, 'sockNew'));
  assert.equal(room.members.size, 3, 'no duplicate seat');
  assert.equal(room.publicState().session.standings.find((s) => s.id === players[1].member.id)!.points, pts);
  assert.ok(notices().some((n) => n.type === 'reconnected'));
  room.dispose();
});

test('the reserved seat expires after the window; points stay on the board, marked left', async () => {
  const { room, players, notices } = setup(3);
  room.start(players[0].member.id, true);
  playRound(room);
  room.handleDisconnect(players[2].member.id, players[2].sock);
  await sleep(FAST.reconnectGraceMs + 60);
  assert.equal(room.members.has(players[2].member.id), false);
  assert.ok(notices().some((n) => n.type === 'seat_expired'));
  const row = room.publicState().session.standings.find((s) => s.id === players[2].member.id)!;
  assert.equal(row.left, true);
  assert.equal(room.resume(players[2].member.id, players[2].token, 's'), 'Invalid session');
  room.dispose();
});

test('mid-round disconnect: the character stays in play and the round finishes normally', () => {
  const { room, players } = setup(3);
  room.start(players[0].member.id, true);
  const engine = room.engine!;
  for (let i = 0; i < 100 && !engine.isPlaying; i++) room.tick((clock += 16.7));
  room.handleDisconnect(players[1].member.id, players[1].sock);
  for (let i = 0; i < 600; i++) room.tick((clock += 16.7));
  assert.equal(engine.players.get(players[1].member.id)!.alive, true, 'not auto-eliminated');
  playRound(room);
  assert.equal(room.phase, 'round_results');
  room.dispose();
});

test('fewer than 2 connected between rounds → paused; a reconnect resumes with a fresh countdown', async () => {
  const { room, players, notices } = setup(2, { reconnectGraceMs: 5000 });
  room.start(players[0].member.id, true);
  playRound(room);
  room.handleDisconnect(players[1].member.id, players[1].sock);
  await sleep(FAST.roundResultsMs + 40);
  assert.equal(room.phase, 'paused');
  assert.ok(notices().some((n) => n.type === 'paused'));
  room.resume(players[1].member.id, players[1].token, 'back');
  assert.equal(room.phase, 'round_results');
  assert.ok(notices().some((n) => n.type === 'resumed'));
  await sleep(FAST.roundResultsMs + 40);
  assert.equal(room.phase, 'countdown');
  assert.equal(room.publicState().session.round, 2, 'continues at round 2 — nothing skipped');
  room.dispose();
});

test('paused session ends with the rounds played if the missing player never returns', async () => {
  const { room, players } = setup(2);
  room.start(players[0].member.id, true);
  playRound(room);
  room.handleDisconnect(players[1].member.id, players[1].sock);
  await sleep(FAST.reconnectGraceMs + 80);
  assert.equal(room.phase, 'results');
  assert.equal(room.session.completedRounds, 1);
  room.dispose();
});

test('host handoff after the recovery window; original host takes back control on return', async () => {
  const { room, players, notices } = setup(3, { reconnectGraceMs: 5000 });
  const [host, second] = players;
  room.handleDisconnect(host.member.id, host.sock);
  assert.equal(room.hostId, host.member.id, 'still host during the recovery window');
  await sleep(FAST.hostHandoffMs + 40);
  assert.equal(room.hostId, second.member.id, 'earliest-joined connected player is acting host');
  const st = room.publicState();
  assert.equal(st.players.find((p) => p.id === host.member.id)!.isOriginalHost, true);
  assert.ok(notices().some((n) => n.type === 'host' && n.acting));
  // Acting host can run the lobby…
  assert.equal(room.configure(second.member.id, 20), null);
  // …and the original host gets it back on return.
  room.resume(host.member.id, host.token, 'hostBack');
  assert.equal(room.hostId, host.member.id);
  assert.equal(room.configure(second.member.id, 30), 'Only the host can do that');
  room.dispose();
});

test('host back within the window: no handoff happens', async () => {
  const { room, players, notices } = setup(2, { reconnectGraceMs: 5000 });
  room.handleDisconnect(players[0].member.id, players[0].sock);
  await sleep(FAST.hostHandoffMs / 3);
  room.resume(players[0].member.id, players[0].token, 'back');
  await sleep(FAST.hostHandoffMs + 40);
  assert.equal(room.hostId, players[0].member.id);
  assert.ok(!notices().some((n) => n.type === 'host'));
  room.dispose();
});

test('AFK after the threshold with no meaningful input; real input clears it; no kick, no penalty', async () => {
  const { room, players, notices } = setup(2);
  room.start(players[0].member.id, true);
  const engine = room.engine!;
  for (let i = 0; i < 100 && !engine.isPlaying; i++) room.tick((clock += 16.7));
  // P0 keeps playing; P1 sends only zero vectors (what a hidden tab sends).
  const until = Date.now() + FAST.afkAfterMs + 60;
  while (Date.now() < until) {
    room.input(players[0].member.id, 1, 0);
    room.input(players[1].member.id, 0, 0);
    room.checkAfk(Date.now());
    await sleep(20);
  }
  const st = room.publicState();
  assert.equal(st.players.find((p) => p.id === players[1].member.id)!.afk, true);
  assert.equal(st.players.find((p) => p.id === players[0].member.id)!.afk, false);
  assert.ok(notices().some((n) => n.type === 'afk' && n.id === players[1].member.id));
  assert.equal(room.members.has(players[1].member.id), true, 'not kicked');
  assert.equal(engine.players.get(players[1].member.id)!.alive, true, 'not eliminated');
  // During a round, the "I'm here" ping doesn't count — only real input.
  room.markActive(players[1].member.id);
  assert.equal(room.publicState().players.find((p) => p.id === players[1].member.id)!.afk, true);
  room.input(players[1].member.id, 0.4, 0.2);
  assert.equal(room.publicState().players.find((p) => p.id === players[1].member.id)!.afk, false);
  assert.ok(notices().some((n) => n.type === 'back'));
  room.dispose();
});

test('returning after a long time away is not AFK; normal AFK detection carries on afterwards', async () => {
  const { room, players, notices } = setup(2, { reconnectGraceMs: 5000 });
  const p1 = players[1];
  const before = Date.now();
  room.handleDisconnect(p1.member.id, p1.sock);
  await sleep(FAST.afkAfterMs + 60); // away (phone backgrounded) for longer than the AFK threshold
  const seen = notices().length;
  const m = room.resume(p1.member.id, p1.token, 'backAgain');
  assert.equal(typeof m, 'object');
  assert.ok(room.members.get(p1.member.id)!.lastInputAt >= before + FAST.afkAfterMs, 'AFK clock restarted on resume');
  room.checkAfk(Date.now()); // the once-a-second check runs right after they return
  assert.equal(room.publicState().players.find((p) => p.id === p1.member.id)!.afk, false);
  assert.ok(!notices().slice(seen).some((n) => n.type === 'afk' && n.id === p1.member.id), 'no AFK notice just for coming back');
  assert.ok(notices().slice(seen).some((n) => n.type === 'reconnected' && n.id === p1.member.id));
  // Detection still works: idle for the full threshold after returning → AFK as usual.
  room.checkAfk(Date.now() + FAST.afkAfterMs - 50);
  assert.equal(room.publicState().players.find((p) => p.id === p1.member.id)!.afk, false, 'not before the threshold');
  room.checkAfk(Date.now() + FAST.afkAfterMs + 10);
  assert.equal(room.publicState().players.find((p) => p.id === p1.member.id)!.afk, true, 'AFK after the threshold');
  assert.ok(notices().slice(seen).some((n) => n.type === 'afk' && n.id === p1.member.id));
  room.markActive(p1.member.id); // lobby tap clears it, as before
  assert.equal(room.publicState().players.find((p) => p.id === p1.member.id)!.afk, false);
  room.dispose();
});

test('reconnecting mid-round restarts the AFK clock; only real input counts after that', async () => {
  const { room, players, notices } = setup(2, { reconnectGraceMs: 5000 });
  room.start(players[0].member.id, true);
  const engine = room.engine!;
  for (let i = 0; i < 100 && !engine.isPlaying; i++) room.tick((clock += 16.7));
  const p1 = players[1];
  room.handleDisconnect(p1.member.id, p1.sock);
  await sleep(FAST.afkAfterMs + 60);
  const seen = notices().length;
  room.resume(p1.member.id, p1.token, 'back');
  room.input(p1.member.id, 0, 0); // a hidden or idle tab sends zero vectors: not meaningful input
  room.checkAfk(Date.now());
  assert.equal(room.publicState().players.find((p) => p.id === p1.member.id)!.afk, false);
  room.checkAfk(Date.now() + FAST.afkAfterMs + 10);
  assert.equal(room.publicState().players.find((p) => p.id === p1.member.id)!.afk, true);
  room.input(p1.member.id, 0.5, 0);
  assert.equal(room.publicState().players.find((p) => p.id === p1.member.id)!.afk, false);
  assert.equal(notices().slice(seen).filter((n) => n.type === 'afk' && n.id === p1.member.id).length, 1);
  room.dispose();
});

test('resuming an AFK seat from a newer tab (still connected) clears AFK with a "back" notice', () => {
  const { room, players, notices } = setup(2);
  const p1 = players[1];
  room.checkAfk(Date.now() + FAST.afkAfterMs + 10);
  assert.equal(room.members.get(p1.member.id)!.afk, true);
  const seen = notices().length;
  room.resume(p1.member.id, p1.token, 'newerTab');
  assert.equal(room.members.get(p1.member.id)!.afk, false);
  const after = notices().slice(seen);
  assert.ok(after.some((n) => n.type === 'back' && n.id === p1.member.id));
  assert.ok(!after.some((n) => n.type === 'reconnected'), 'it never disconnected');
  room.dispose();
});

test('host handoff waits the full hostHandoffMs; acting host gives control back on return', async () => {
  const handoff = 300;
  const { room, players, notices } = setup(3, { reconnectGraceMs: 5000, hostHandoffMs: handoff });
  const [host, second] = players;
  room.handleDisconnect(host.member.id, host.sock);
  await sleep(handoff - 120);
  assert.equal(room.hostId, host.member.id, 'still host before the handoff time');
  assert.equal(room.configure(second.member.id, 20), 'Only the host can do that');
  await sleep(160);
  assert.equal(room.hostId, second.member.id, 'acting host once the handoff time has passed');
  assert.ok(notices().some((n) => n.type === 'host' && n.id === second.member.id && n.acting === true));
  assert.equal(room.configure(second.member.id, 20), null, 'acting host can run the lobby');
  room.resume(host.member.id, host.token, 'hostBack');
  assert.equal(room.hostId, host.member.id, 'original host takes control back');
  assert.equal(room.publicState().players.find((p) => p.id === host.member.id)!.isOriginalHost, false);
  assert.equal(room.configure(second.member.id, 30), 'Only the host can do that');
  assert.equal(room.configure(host.member.id, 30), null);
  assert.equal(room.start(second.member.id, true), 'Only the host can do that');
  room.dispose();
});

test('original host never returns: when their seat expires the acting host keeps control for good', async () => {
  const { room, players, notices } = setup(3, { reconnectGraceMs: 400, hostHandoffMs: 150 });
  const [host, second] = players;
  room.handleDisconnect(host.member.id, host.sock);
  await sleep(150 + 60);
  assert.equal(room.hostId, second.member.id);
  await sleep(400);
  assert.equal(room.members.has(host.member.id), false, 'seat expired');
  assert.equal(room.hostId, second.member.id);
  assert.ok(notices().some((n) => n.type === 'host' && n.id === second.member.id && n.acting === false), 'now the permanent host');
  assert.equal(room.resume(host.member.id, host.token, 'tooLate'), 'Invalid session');
  room.dispose();
});

// ------------------------------------------------------------ spectators (late join)

/** Run ticks until the round is live. */
function untilPlaying(room: Room) {
  const engine = room.engine!;
  for (let i = 0; i < 200 && !engine.isPlaying; i++) room.tick((clock += 16.7));
  assert.ok(engine.isPlaying, 'round is live');
}

test('round roster: only the round\'s players are in it; someone back mid-round watches and can\'t steer or dash', () => {
  const { room, players } = setup(3, { reconnectGraceMs: 5000 });
  const [p0, p1, p2] = players;
  room.handleDisconnect(p2.member.id, p2.sock); // away when the session starts
  room.start(p0.member.id, true);
  untilPlaying(room);
  room.resume(p2.member.id, p2.token, 'back');
  const st = room.publicState();
  assert.deepEqual(st.players.map((p) => [p.name, p.inRound]), [['P0', true], ['P1', true], ['P2', false]]);
  assert.equal(room.isSpectating(p2.member.id), true);
  const engine = room.engine!;
  const before = JSON.stringify([...engine.players.values()].map((q) => [q.id, q.x, q.y, q.vx, q.vy, q.dashes]));
  const lastInput = room.members.get(p2.member.id)!.lastInputAt;
  room.input(p2.member.id, 1, 0);
  room.dash(p2.member.id);
  assert.equal(engine.players.has(p2.member.id), false, 'never part of the simulation');
  assert.equal(JSON.stringify([...engine.players.values()].map((q) => [q.id, q.x, q.y, q.vx, q.vy, q.dashes])), before, 'nothing in the round changed');
  assert.equal(room.members.get(p2.member.id)!.lastInputAt, lastInput, "a spectator's input isn't activity");
  room.input(p1.member.id, 1, 0); // a round player still steers
  assert.ok(room.members.get(p1.member.id)!.lastInputAt >= lastInput);
  room.dispose();
});

test('between rounds nobody is "in the round"; the next round includes everyone connected', async () => {
  const { room, players } = setup(3, { reconnectGraceMs: 5000 });
  room.handleDisconnect(players[2].member.id, players[2].sock);
  room.start(players[0].member.id, true);
  untilPlaying(room);
  room.resume(players[2].member.id, players[2].token, 'back');
  playRound(room);
  assert.equal(room.phase, 'round_results');
  assert.ok(room.publicState().players.every((p) => !p.inRound), 'no spectators between rounds');
  await sleep(FAST.roundResultsMs + 40);
  assert.equal(room.phase, 'countdown');
  assert.equal(room.engine!.players.has(players[2].member.id), true, 'promoted at the round boundary');
  assert.ok(room.publicState().players.every((p) => p.inRound));
  assert.equal(room.session.has(players[2].member.id), true, 'on the scoreboard from their first round');
  room.dispose();
});

const join = (room: Room, name: string, sock = `s-${name}`) => {
  const r = room.addMember(name, sock);
  if (typeof r === 'string') throw new Error(r);
  return { ...r, sock };
};
const standingsJSON = (room: Room) => JSON.stringify(room.session.standings());

test('late join during the countdown and during play: admitted as a spectator, nothing else changes', () => {
  const { room, players, notices } = setup(2);
  room.configure(players[0].member.id, 20);
  room.start(players[0].member.id, true);
  assert.equal(room.phase, 'countdown');
  const board = standingsJSON(room);
  const engine = room.engine!;
  const early = join(room, 'Early');
  assert.equal(room.phase, 'countdown', 'no restart');
  assert.equal(room.engine, engine, 'same round');
  assert.equal(engine.players.has(early.member.id), false);
  assert.equal(room.publicState().players.find((p) => p.id === early.member.id)!.inRound, false);
  untilPlaying(room);
  const mid = join(room, 'Mid');
  assert.equal(room.phase, 'playing');
  assert.equal(engine.players.size, 2, 'the round keeps its players');
  assert.equal(room.isSpectating(mid.member.id), true);
  assert.equal(standingsJSON(room), board, 'scores untouched');
  assert.equal(room.session.rounds, 20, 'session length untouched');
  assert.ok(notices().some((n) => n.type === 'joined' && n.id === mid.member.id));
  room.dispose();
});

test('late joiners play from the next round; their round points count from then on', async () => {
  const { room, players } = setup(2);
  room.start(players[0].member.id, true);
  untilPlaying(room);
  const a = join(room, 'Ann');
  const b = join(room, 'Ben'); // several spectators
  playRound(room);
  const r1 = room.session.lastRound!;
  assert.deepEqual(r1.lines.map((l) => l.id).sort(), [players[0].member.id, players[1].member.id].sort(), 'spectators not in round 1 results');
  assert.equal(r1.lines.reduce((t, l) => t + l.placementPoints, 0), 5, '+3 / +2 between the two players only');
  assert.equal(room.session.has(a.member.id), false, 'not on the board before playing');
  await sleep(FAST.roundResultsMs + 40);
  assert.equal(room.phase, 'countdown');
  assert.deepEqual([...room.engine!.players.keys()].sort(), [players[0].member.id, players[1].member.id, a.member.id, b.member.id].sort(), 'both promoted together');
  assert.equal(room.engine!.profile.mode, 'ffa', 'four players: free-for-all');
  playRound(room);
  const ann = room.session.standings().find((r) => r.id === a.member.id)!;
  assert.equal(ann.roundsPlayed, 1);
  room.dispose();
});

test('late join during round results: plays the next round', async () => {
  const { room, players } = setup(2);
  room.start(players[0].member.id, true);
  playRound(room);
  assert.equal(room.phase, 'round_results');
  const late = join(room, 'Late');
  assert.equal(room.publicState().players.find((p) => p.id === late.member.id)!.inRound, false);
  await sleep(FAST.roundResultsMs + 40);
  assert.equal(room.engine!.players.has(late.member.id), true);
  room.dispose();
});

test('late join into a paused session resumes it with the newcomer', async () => {
  const { room, players, notices } = setup(2);
  room.start(players[0].member.id, true);
  playRound(room);
  room.handleDisconnect(players[1].member.id, players[1].sock);
  await sleep(FAST.roundResultsMs + 40);
  assert.equal(room.phase, 'paused');
  const late = join(room, 'Late');
  assert.ok(notices().some((n) => n.type === 'resumed'));
  assert.equal(room.phase, 'round_results');
  await sleep(FAST.roundResultsMs + 40);
  assert.equal(room.phase, 'countdown');
  assert.deepEqual([...room.engine!.players.keys()].sort(), [players[0].member.id, late.member.id].sort());
  assert.equal(room.session.completedRounds, 1, 'the session carried on, no reset');
  room.dispose();
});

test('late join during the final round: watches it, is not added to that session, plays after a rematch', async () => {
  const { room, players } = setup(2);
  room.start(players[0].member.id, true);
  for (let r = 1; r < 10; r++) {
    playRound(room);
    await sleep(FAST.roundResultsMs + 40);
  }
  assert.equal(room.session.nextRound, 10);
  untilPlaying(room);
  const late = join(room, 'Late');
  assert.equal(room.isSpectating(late.member.id), true);
  playRound(room);
  assert.equal(room.phase, 'results');
  assert.equal(room.session.completedRounds, 10, 'no 11th round');
  assert.equal(room.session.has(late.member.id), false, 'not on the final board');
  const joinedAfter = join(room, 'AtResults'); // joining on the final leaderboard
  assert.equal(room.rematch(players[0].member.id), null);
  assert.equal(room.start(players[0].member.id, true), null);
  assert.deepEqual([...room.engine!.players.keys()].sort(), [players[0].member.id, players[1].member.id, late.member.id, joinedAfter.member.id].sort());
  assert.ok(room.session.standings().every((r) => r.points === 0), 'new session from zero');
  room.dispose();
});

test('room capacity counts spectators', () => {
  const { room, players } = setup(2);
  room.start(players[0].member.id, true);
  untilPlaying(room);
  for (let i = 0; i < 6; i++) join(room, `S${i}`);
  assert.equal(room.members.size, 8);
  assert.equal(room.addMember('Ninth', 's9'), 'Room is full');
  room.dispose();
});

test("a name still on this session's board can't be reused; free again in the next session", async () => {
  const { room, players } = setup(3);
  room.start(players[0].member.id, true);
  playRound(room);
  room.removeMember(players[2].member.id); // P2 leaves; their row stays, marked left
  assert.equal(room.addMember('p2', 'sX'), 'That name is already taken in this room');
  assert.equal(typeof room.addMember('P2b', 'sY'), 'object');
  room.dispose();
  const fresh = setup(2);
  assert.equal(typeof fresh.room.addMember('Left', 'sZ'), 'object', 'lobby: only current members count');
  fresh.room.dispose();
});

test('edge fix: only opponent leaves mid-round while someone watches → round not scored, session goes on', async () => {
  const { room, players, notices, sent } = setup(2);
  room.start(players[0].member.id, true);
  untilPlaying(room);
  const watcher = join(room, 'Watcher');
  const resultsBefore = sent.filter((x) => x.ev === 'game:results').length;
  room.removeMember(players[1].member.id);
  assert.equal(room.phase, 'round_results', 'session continues');
  assert.equal(room.session.completedRounds, 0, 'round 1 not scored');
  assert.equal(sent.filter((x) => x.ev === 'game:results').length, resultsBefore, 'no results for a void round');
  assert.ok(notices().some((n) => n.type === 'round_void' && n.round === 1));
  assert.ok(room.session.standings().every((r) => r.points === 0), 'nobody got points for beating no one');
  await sleep(FAST.roundResultsMs + 40);
  assert.equal(room.phase, 'countdown');
  assert.deepEqual([...room.engine!.players.keys()].sort(), [players[0].member.id, watcher.member.id].sort());
  playRound(room);
  assert.equal(room.session.lastRound!.round, 1, 'round 1 is played again and scored now');
  room.dispose();
});

test('unchanged without spectators: the other player leaving mid-round still ends the session', () => {
  const { room, players } = setup(2);
  room.start(players[0].member.id, true);
  untilPlaying(room);
  room.removeMember(players[1].member.id);
  assert.equal(room.phase, 'results');
  room.dispose();
});

test('edge fix: spectators are not flagged AFK while watching; their AFK clock starts fresh when they play', async () => {
  const { room, players, notices } = setup(2, { afkAfterMs: 300 });
  room.start(players[0].member.id, true);
  untilPlaying(room);
  const w = join(room, 'Watcher');
  const until = Date.now() + 300 + 200; // watch for longer than the AFK threshold, checked like the server does
  while (Date.now() < until) {
    room.checkAfk(Date.now());
    await sleep(25);
  }
  assert.equal(room.members.get(w.member.id)!.afk, false, 'watching is not AFK');
  assert.ok(!notices().some((n) => n.type === 'afk' && n.id === w.member.id));
  playRound(room);
  room.checkAfk(Date.now()); // the check right after the round
  assert.equal(room.members.get(w.member.id)!.afk, false, 'not AFK the moment the round ends');
  room.checkAfk(Date.now() + 300 + 50); // idle for the full threshold after that → AFK as usual
  assert.equal(room.members.get(w.member.id)!.afk, true, 'normal AFK detection afterwards');
  room.dispose();
});

test('edge fix: during a round a spectator\'s tap clears AFK (round players still need real input)', () => {
  const { room, players } = setup(3, { reconnectGraceMs: 5000 });
  room.start(players[0].member.id, true);
  untilPlaying(room);
  const m1 = room.members.get(players[1].member.id)!;
  m1.afk = true;
  room.markActive(players[1].member.id);
  assert.equal(m1.afk, true, 'a round player is not cleared by a tap (unchanged)');
  const w = join(room, 'Watcher');
  const m = room.members.get(w.member.id)!;
  m.afk = true; // e.g. flagged before the round
  room.markActive(w.member.id);
  assert.equal(m.afk, false);
  room.dispose();
});

test('spectator disconnects and reconnects mid-round: still watching, same seat, no duplicate', () => {
  const { room, players } = setup(2, { reconnectGraceMs: 5000 });
  room.start(players[0].member.id, true);
  untilPlaying(room);
  const w = join(room, 'Watcher');
  room.handleDisconnect(w.member.id, w.sock);
  assert.ok(room.members.get(w.member.id)!.seatExpiresAt! > Date.now(), 'seat held');
  assert.equal(typeof room.resume(w.member.id, w.token, 'newTab'), 'object');
  assert.equal(room.isSpectating(w.member.id), true, 'reconnecting never puts them in the round');
  assert.equal(room.engine!.players.has(w.member.id), false);
  assert.equal(room.members.size, 3);
  room.resume(w.member.id, w.token, 'newerTab'); // newest connection wins
  assert.equal(room.members.get(w.member.id)!.socketId, 'newerTab');
  assert.equal(room.isSpectating(w.member.id), true);
  room.dispose();
});

test('round player disconnects and reconnects mid-round with a spectator present: back in control', () => {
  const { room, players } = setup(2, { reconnectGraceMs: 5000 });
  room.start(players[0].member.id, true);
  untilPlaying(room);
  join(room, 'Watcher');
  room.handleDisconnect(players[1].member.id, players[1].sock);
  assert.equal(room.engine!.players.get(players[1].member.id)!.connected, false);
  room.resume(players[1].member.id, players[1].token, 'back');
  assert.equal(room.engine!.players.get(players[1].member.id)!.connected, true);
  assert.equal(room.isInRound(players[1].member.id), true);
  room.dispose();
});

test('a spectator leaving mid-round changes nothing in the round', () => {
  const { room, players } = setup(2);
  room.start(players[0].member.id, true);
  untilPlaying(room);
  const w = join(room, 'Watcher');
  room.removeMember(w.member.id);
  assert.equal(room.phase, 'playing');
  assert.equal(room.engine!.players.size, 2);
  assert.equal(room.session.has(w.member.id), false);
  room.dispose();
});

test('host away with only a spectator online: spectator can act as host; the host takes control back', async () => {
  const { room, players } = setup(2, { reconnectGraceMs: 5000, hostHandoffMs: 150 });
  room.start(players[0].member.id, true);
  untilPlaying(room);
  const w = join(room, 'Watcher');
  room.handleDisconnect(players[1].member.id, players[1].sock);
  room.handleDisconnect(players[0].member.id, players[0].sock);
  await sleep(150 + 60);
  assert.equal(room.hostId, w.member.id, 'acting host');
  room.resume(players[0].member.id, players[0].token, 'hostBack');
  assert.equal(room.hostId, players[0].member.id);
  room.dispose();
});

test('restart while someone spectates: restored paused, everyone eligible again', () => {
  const { room, players, io } = setup(2);
  room.start(players[0].member.id, true);
  untilPlaying(room);
  join(room, 'Watcher');
  const restored = Room.restore(JSON.parse(JSON.stringify(room.toJSON())), io, FAST);
  assert.equal(restored.phase, 'paused');
  assert.equal(restored.members.size, 3);
  assert.ok(restored.publicState().players.every((p) => !p.inRound));
  room.dispose();
  restored.dispose();
});

// ------------------------------------------------------------ abandoned lobbies

function watchAbandoned(room: Room) {
  const box = { count: 0 };
  room.onAbandoned = () => box.count++;
  return box;
}

test('abandoned lobby: nobody connected, no session started → removed after abandonedLobbyMs, not before', async () => {
  const { room, players } = setup(2, { abandonedLobbyMs: 200 });
  const gone = watchAbandoned(room);
  room.handleDisconnect(players[0].member.id, players[0].sock);
  await sleep(250);
  assert.equal(gone.count, 0, 'someone is still connected');
  room.handleDisconnect(players[1].member.id, players[1].sock);
  await sleep(120);
  assert.equal(gone.count, 0, 'not before the timeout');
  await sleep(140);
  assert.equal(gone.count, 1, 'after it');
  room.dispose();
});

test('abandoned lobby: reconnecting or a new player joining before the timeout cancels the removal', async () => {
  const { room, players } = setup(2, { abandonedLobbyMs: 200 });
  const gone = watchAbandoned(room);
  for (const p of players) room.handleDisconnect(p.member.id, p.sock);
  await sleep(100);
  room.resume(players[0].member.id, players[0].token, 'back');
  await sleep(200);
  assert.equal(gone.count, 0, 'cancelled by a reconnect');
  room.handleDisconnect(players[0].member.id, 'back');
  await sleep(100);
  room.addMember('Newcomer', 'sN');
  await sleep(200);
  assert.equal(gone.count, 0, 'cancelled by a join');
  room.dispose();
});

test('abandoned lobby: a started session keeps the full reconnect window for every seat (unchanged)', async () => {
  const { room, players } = setup(2, { abandonedLobbyMs: 150, reconnectGraceMs: 5000 });
  const gone = watchAbandoned(room);
  room.start(players[0].member.id, true);
  for (const p of players) room.handleDisconnect(p.member.id, p.sock);
  await sleep(300);
  assert.equal(gone.count, 0);
  assert.equal(room.members.size, 2, 'seats still held');
  assert.equal(typeof room.resume(players[1].member.id, players[1].token, 'back'), 'object');
  room.dispose();
});

test('abandoned lobby: a session that finished and went back to the lobby follows the lobby rule', async () => {
  const { room, players } = setup(2, { abandonedLobbyMs: 150 });
  const gone = watchAbandoned(room);
  room.start(players[0].member.id, true);
  for (let r = 0; r < 10; r++) {
    playRound(room);
    if (room.phase !== 'results') await sleep(FAST.roundResultsMs + 40);
  }
  assert.equal(room.phase, 'results');
  assert.equal(room.rematch(players[0].member.id), null);
  assert.equal(room.phase, 'lobby');
  for (const p of players) room.handleDisconnect(p.member.id, p.sock);
  await sleep(250);
  assert.equal(gone.count, 1);
  room.dispose();
});

test('abandoned lobby: during results (a session was played) everyone keeps the reconnect window', async () => {
  const { room, players } = setup(2, { abandonedLobbyMs: 150, reconnectGraceMs: 5000 });
  const gone = watchAbandoned(room);
  room.start(players[0].member.id, true);
  room.removeMember(players[1].member.id); // session ends → results
  assert.equal(room.phase, 'results');
  room.handleDisconnect(players[0].member.id, players[0].sock);
  await sleep(250);
  assert.equal(gone.count, 0);
  room.dispose();
});

test('snapshot → restore after a restart: seats, scores and round progress survive; tokens are hashed', async () => {
  const { room, players, io } = setup(3);
  room.configure(players[0].member.id, 20);
  room.start(players[0].member.id, true);
  playRound(room);
  await sleep(FAST.roundResultsMs + 40);
  const json = JSON.parse(JSON.stringify(room.toJSON()));
  const text = JSON.stringify(json);
  for (const p of players) assert.equal(text.includes(p.token), false, 'raw tokens never stored');
  const before = room.publicState().session.standings;
  room.dispose();

  const restored = Room.restore(json, io, { ...FAST, reconnectGraceMs: 5000 });
  assert.equal(restored.phase, 'paused');
  assert.equal(restored.session.rounds, 20);
  assert.equal(restored.session.completedRounds, 1, 'the interrupted round 2 is not scored');
  assert.deepEqual(restored.publicState().session.standings, before);
  assert.ok(restored.publicState().players.every((p) => !p.connected && p.seatExpiresAt));
  assert.equal(restored.resume(players[0].member.id, 'y'.repeat(32), 's'), 'Invalid session');
  assert.ok(restored.resume(players[0].member.id, players[0].token, 's0'));
  restored.resume(players[1].member.id, players[1].token, 's1');
  assert.equal(restored.phase, 'round_results', 'two players back → resumes');
  await sleep(FAST.roundResultsMs + 40);
  assert.equal(restored.publicState().session.round, 2);
  restored.dispose();
});

test('the other player leaving mid-round ends the session at once; that round is not scored', () => {
  const { room, players } = setup(2);
  room.start(players[0].member.id, true);
  playRound(room);
  const before = JSON.stringify(room.publicState().session.standings.map((s) => s.points));
  // Round 2: still in the countdown when the opponent leaves.
  return new Promise<void>((resolve) =>
    setTimeout(() => {
      assert.equal(room.phase, 'countdown');
      room.removeMember(players[1].member.id, 'left');
      assert.equal(room.phase, 'results', 'no 3 s wait for a round nobody can play');
      assert.equal(room.session.completedRounds, 1);
      assert.equal(JSON.stringify(room.publicState().session.standings.map((s) => s.points)), before);
      room.dispose();
      resolve();
    }, FAST.roundResultsMs + 40),
  );
});

test('a leaver during a 3-player round: round still scored for those who stayed, leaver gets 0', () => {
  const { room, players } = setup(3);
  room.start(players[0].member.id, true);
  const engine = room.engine!;
  for (let i = 0; i < 100 && !engine.isPlaying; i++) room.tick((clock += 16.7));
  room.removeMember(players[2].member.id, 'left');
  playRound(room);
  assert.equal(room.phase, 'round_results');
  const line = room.publicState().session.lastRound!.lines.find((l) => l.id === players[2].member.id)!;
  assert.equal(line.points, 0);
  assert.equal(room.publicState().session.standings.find((s) => s.id === players[2].member.id)!.left, true);
  room.dispose();
});
