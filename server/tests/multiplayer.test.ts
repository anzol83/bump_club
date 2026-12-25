/**
 * End-to-end multiplayer test: boots the real server and drives it with real Socket.IO clients.
 * Run: npm test   (takes ~100s: it waits for an untouched 1v1 to close its arena)
 */
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { io as connect, type Socket } from 'socket.io-client';
import type { ClientToServerEvents, GameEvent, MatchResults, RoomState, ServerToClientEvents, Snapshot } from '../src/types/protocol';

type C = Socket<ServerToClientEvents, ClientToServerEvents>;
const PORT = 4000 + Math.floor(Math.random() * 900);
const URL = `http://localhost:${PORT}`;

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, extra = ''): void {
  if (cond) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.log(`  ✗ ${label} ${extra}`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Client {
  s: C;
  name: string;
  id: string;
  token: string;
  state: RoomState | null;
  snap: Snapshot | null;
  events: GameEvent[];
  results: MatchResults | null;
}

function makeClient(name: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const s: C = connect(URL, { transports: ['websocket'], forceNew: true, extraHeaders: { origin: 'http://localhost:5173' } });
    const c: Client = { s, name, id: '', token: '', state: null, snap: null, events: [], results: null };
    s.on('room:state', (st) => (c.state = st));
    s.on('game:snapshot', (sn) => (c.snap = sn));
    s.on('game:event', (e) => c.events.push(e));
    s.on('game:results', (r) => (c.results = r));
    s.on('connect', () => resolve(c));
    s.on('connect_error', reject);
  });
}

function create(c: Client): Promise<string> {
  return new Promise((resolve, reject) => {
    c.s.emit('room:create', { name: c.name }, (res) => {
      if (!res.ok) return reject(new Error(res.error));
      c.id = res.playerId;
      c.token = res.token;
      c.state = res.room;
      resolve(res.room.code);
    });
  });
}

function join(c: Client, code: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    c.s.emit('room:join', { code, name: c.name }, (res) => {
      if (res.ok) {
        c.id = res.playerId;
        c.token = res.token;
        c.state = res.room;
        resolve({ ok: true });
      } else resolve({ ok: false, error: res.error });
    });
  });
}

function start(c: Client, force: boolean): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => c.s.emit('lobby:start', { force }, (r) => resolve(r.ok ? { ok: true } : { ok: false, error: r.error })));
}
function rematch(c: Client): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => c.s.emit('room:rematch', (r) => resolve(r.ok ? { ok: true } : { ok: false, error: r.error })));
}

async function waitFor(pred: () => boolean, ms = 5000, step = 25): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(step);
  }
  return pred();
}

const me = (c: Client) => c.snap?.p.find((p) => p.i === c.id);

/** Steer a client towards a target point using the latest snapshot, for `ms` milliseconds. */
async function steer(c: Client, target: () => { x: number; y: number } | null, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const p = me(c);
    const t = target();
    if (p && t) {
      const dx = t.x - p.x;
      const dy = t.y - p.y;
      const d = Math.hypot(dx, dy) || 1;
      c.s.emit('game:input', { x: dx / d, y: dy / d });
    }
    await sleep(33);
  }
}

async function main() {
  const server: ChildProcess = spawn(process.execPath, [path.join(__dirname, '../node_modules/tsx/dist/cli.mjs'), path.join(__dirname, '../src/index.ts')], {
    // Short reconnect / host windows so the test doesn't wait 5 minutes; results delay stays at its 5 s default.
    env: { ...process.env, PORT: String(PORT), CLIENT_URL: 'http://localhost:5173', RECONNECT_GRACE_MS: '3000', HOST_HANDOFF_MS: '1500', SESSION_STORE: 'memory', ROUND_RESULTS_MS: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((resolve) => server.stdout!.on('data', (d) => String(d).includes('listening') && resolve()));

  try {
    console.log('\nRooms & lobby');
    const host = await makeClient('Host');
    const code = await create(host);
    check('1. room created with 6-char code', /^[A-Z2-9]{6}$/.test(code), code);
    check('   creator is host', host.state?.hostId === host.id);

    const solo = await start(host, true);
    check('   start rejected with only 1 player', !solo.ok && solo.error === 'Not enough players', solo.error);
    check('   room reports minPlayers = 2, maxPlayers = 8', host.state?.minPlayers === 2 && host.state?.maxPlayers === 8);

    const others: Client[] = [];
    for (let i = 2; i <= 8; i++) others.push(await makeClient(`P${i}`));
    const r2 = await join(others[0], code);
    check('2. second client can join', r2.ok, r2.error);

    await join(others[1], code);
    await join(others[2], code);
    check('3. four players joined', host.state?.players.length === 4 || (await waitFor(() => host.state?.players.length === 4)));
    for (let i = 3; i < 7; i++) await join(others[i], code);
    const all = [host, ...others];
    check('4. eight players joined', await waitFor(() => all.every((c) => c.state?.players.length === 8)));

    const ninth = await makeClient('Ninth');
    const r9 = await join(ninth, code);
    check('5. ninth player rejected', !r9.ok && r9.error === 'Room is full', r9.error);

    const bad = await join(ninth, 'ZZZZZZ');
    check('6. unknown room code rejected', !bad.ok, bad.error);
    const malformed = await join(ninth, 'ab!');
    check('   malformed room code rejected', !malformed.ok, malformed.error);

    const dupe = await makeClient('host'); // same name, different case
    // Room is full, so test duplicate names in a fresh room
    const room2Host = await makeClient('Alpha');
    const code2 = await create(room2Host);
    const dupeName = await makeClient('alpha');
    const rd = await join(dupeName, code2);
    check('   duplicate name rejected', !rd.ok && /taken/.test(rd.error ?? ''), rd.error);
    dupe.s.disconnect();

    const colors = new Set(host.state!.players.map((p) => p.color));
    check('7. players visible in every client, unique colours', all.every((c) => c.state?.players.length === 8) && colors.size === 8);

    const nonHost = await start(others[0], true);
    check('   non-host cannot start', !nonHost.ok && nonHost.error === 'Only the host can do that', nonHost.error);

    const notReady = await start(host, false);
    check('   start without everyone ready asks for confirmation', !notReady.ok && notReady.error === 'Not everyone is ready');
    for (const c of others) c.s.emit('lobby:ready', { ready: true });
    check('   ready state syncs', await waitFor(() => host.state!.players.every((p) => p.ready)));

    // ---- Second room runs in parallel (test 20): an idle 1v1 nobody fights in ----
    const roomB: Client[] = [await makeClient('B1')];
    const codeB = await create(roomB[0]);
    const b2 = await makeClient('B2');
    await join(b2, codeB);
    roomB.push(b2);
    const startB = await start(roomB[0], true);
    check('20a. independent 1v1 room B starts with exactly 2 players', startB.ok, startB.error);
    const roomBStartedAt = Date.now();

    console.log('\nMatch');
    const st = await start(host, false);
    check('8. host starts match', st.ok, st.error);
    check('   countdown 3-2-1 broadcast', await waitFor(() => [3, 2, 1].every((v) => others[3].events.some((e) => e.type === 'countdown' && e.value === v)), 4500));
    check('   match start event', await waitFor(() => host.events.some((e) => e.type === 'start'), 1500));
    check('   phase is playing', await waitFor(() => host.state?.phase === 'playing'));
    check('   8 players → free-for-all mode with the full-size arena', host.snap?.m === 'ffa' && host.snap?.r0 === 560 && host.snap.p.length === 8, JSON.stringify({ m: host.snap?.m, r0: host.snap?.r0 }));

    const late = await makeClient('Late');
    const rl = await join(late, code);
    // Late join is open during a match, but capacity still counts everyone: this room already has 8.
    check('   joining a full room mid-match is refused; the match carries on', !rl.ok && /full/i.test(rl.error ?? '') && host.state!.players.length === 8 && host.state!.phase === 'playing', rl.error);

    // Snapshot rate
    let snaps = 0;
    const counter = () => snaps++;
    host.s.on('game:snapshot', counter);
    await sleep(1000);
    host.s.off('game:snapshot', counter);
    check(`   snapshot rate ~30/s (got ${snaps})`, snaps >= 22 && snaps <= 34);

    // 9. Movement
    const p0 = me(host)!;
    host.s.emit('game:input', { x: -Math.sign(p0.x) || 1, y: 0 });
    await sleep(400);
    host.s.emit('game:input', { x: 0, y: 0 });
    const p1 = me(host)!;
    check('9. keyboard-style input moves player (server-side)', Math.abs(p1.x - p0.x) > 60, `${p0.x}→${p1.x}`);

    // Tampering: client cannot set position
    (host.s as unknown as Socket).emit('game:input', { x: 999, y: -999, posX: 0 });
    (host.s as unknown as Socket).emit('game:input', 'garbage');
    (host.s as unknown as Socket).emit('game:input', { x: NaN, y: 0 });
    await sleep(100);
    const clamped = me(host)!;
    host.s.emit('game:input', { x: 0, y: 0 });
    check('   out-of-range input is clamped, malformed input ignored', !!clamped && clamped.e === 1);

    // 10. Analog (touch joystick) input — partial magnitude
    const a = others[1];
    const q0 = me(a)!;
    a.s.emit('game:input', { x: 0.4, y: 0 });
    await sleep(400);
    a.s.emit('game:input', { x: 0, y: 0 });
    const q1 = me(a)!;
    check('10. analog joystick input moves player proportionally', q1.x - q0.x > 15, `${q0.x}→${q1.x}`);

    // 11/12. Dash and cooldown
    const dasher = others[2];
    const dashesBefore = host.events.filter((e) => e.type === 'dash' && e.id === dasher.id).length;
    dasher.s.emit('game:dash');
    dasher.s.emit('game:dash');
    dasher.s.emit('game:dash');
    await sleep(150);
    const dp = me(dasher)!;
    const dashesAfter = host.events.filter((e) => e.type === 'dash' && e.id === dasher.id).length;
    check('11. dash executes', dashesAfter - dashesBefore === 1 && dp.c > 0.8, `count=${dashesAfter - dashesBefore} c=${dp.c}`);
    check('12. repeated dash blocked during cooldown', dashesAfter - dashesBefore === 1);
    await sleep(500);
    dasher.s.emit('game:dash');
    await sleep(100);
    check('   still blocked at ~0.7s', host.events.filter((e) => e.type === 'dash' && e.id === dasher.id).length === dashesAfter);
    await sleep(1500);
    dasher.s.emit('game:dash');
    await sleep(100);
    check('   dash available again after ~2s', host.events.filter((e) => e.type === 'dash' && e.id === dasher.id).length === dashesAfter + 1);

    // 13. Collision + knockback: attacker hunts a target and dashes into it
    const attacker = others[4];
    const target = others[5];
    const hitsBefore = host.events.filter((e) => e.type === 'hit').length;
    let hitLanded = false;
    const hunt = async () => {
      for (let tries = 0; tries < 8 && !hitLanded; tries++) {
        const tp = () => me(target) ?? null;
        await steer(attacker, tp, 250);
        const ap = me(attacker)!;
        const t = me(target)!;
        if (Math.hypot(t.x - ap.x, t.y - ap.y) < 170) {
          attacker.s.emit('game:dash');
          await steer(attacker, tp, 260);
          hitLanded = host.events.slice(hitsBefore).some((e) => e.type === 'hit' && e.by === attacker.id);
          await sleep(1900);
        }
      }
    };
    const tBefore = me(target)!;
    await hunt();
    attacker.s.emit('game:input', { x: 0, y: 0 });
    const hit = host.events.slice(hitsBefore).find((e) => e.type === 'hit' && e.by === attacker.id);
    const tAfter = me(target)!;
    check('13. dash collision registers a hit with knockback', !!hit && hit.type === 'hit' && hit.power >= 500, JSON.stringify(hit));
    check('   target was displaced', Math.hypot(tAfter.x - tBefore.x, tAfter.y - tBefore.y) > 40);
    // Overlap check across all alive players
    const sn = host.snap!;
    let minDist = Infinity;
    for (const p of sn.p) for (const q of sn.p) if (p !== q && p.e && q.e) minDist = Math.min(minDist, Math.hypot(p.x - q.x, p.y - q.y));
    check(`   no lasting overlap (min centre distance ${minDist.toFixed(1)})`, minDist > 40);

    // 19a. Disconnect during a round → marked, stays in play, removed only when the seat expires
    console.log('\nDisconnects');
    const leaver = others[6];
    const leaverId = leaver.id;
    leaver.s.disconnect();
    check('19a. disconnected player flagged in snapshots', await waitFor(() => host.snap?.p.find((p) => p.i === leaverId)?.dc === 1, 1500));
    check('19b. still in play during the reconnect window', host.snap?.p.find((p) => p.i === leaverId)?.e === 1);
    const seat = host.state!.players.find((p) => p.id === leaverId);
    check('   seat reserved with an expiry time', !!seat && !seat.connected && !!seat.seatExpiresAt && seat.seatExpiresAt > host.state!.serverNow);
    check('19c. out of the round when the seat expires (3 s in this test)', await waitFor(() => host.events.some((e) => e.type === 'eliminated' && e.id === leaverId), 7000));

    // Resume with token (page refresh)
    const refresher = others[0];
    const oldId = refresher.id;
    const oldToken = refresher.token;
    refresher.s.disconnect();
    await sleep(300);
    const reborn = await makeClient(refresher.name);
    const resumed = await new Promise<boolean>((resolve) =>
      reborn.s.emit('room:resume', { code, playerId: oldId, token: oldToken }, (r) => resolve(r.ok)),
    );
    reborn.id = oldId;
    check('19d. player can resume their seat after a refresh', resumed && (await waitFor(() => me(reborn)?.dc === 0, 1500)));
    const forged = await makeClient('Forger');
    const forgedRes = await new Promise<boolean>((resolve) =>
      forged.s.emit('room:resume', { code, playerId: oldId, token: 'x'.repeat(24) }, (r) => resolve(r.ok)),
    );
    check('   resume with a wrong token is rejected', !forgedRes);
    others[0] = reborn;

    // 14/16. Eliminate everybody except the host by walking out of the arena
    console.log('\nEliminations & winner');
    const walkers = [...others].filter((c) => c.s.connected && c.id !== host.id && me(c)?.e === 1);
    const elimBefore = host.events.filter((e) => e.type === 'eliminated').length;
    // Move one at a time first to verify a single elimination
    const first = walkers[0];
    await steer(first, () => {
      const p = me(first);
      return p ? { x: p.x * 10 + 1, y: p.y * 10 + 1 } : null;
    }, 2500);
    check('14. player knocked/walked outside the boundary is eliminated', host.events.slice(elimBefore).some((e) => e.type === 'eliminated' && e.id === first.id));
    const elimEvt = host.events.find((e) => e.type === 'eliminated' && e.id === first.id);
    check('   remaining count included in elimination event', !!elimEvt && elimEvt.type === 'eliminated' && elimEvt.remaining >= 1);
    const frozen = me(first)!;
    first.s.emit('game:input', { x: -1, y: 0 });
    first.s.emit('game:dash');
    await sleep(300);
    check('   eliminated player cannot move', me(first)!.x === frozen.x && me(first)!.e === 0);

    host.s.emit('game:input', { x: 0, y: 0 });
    await Promise.all(
      walkers.slice(1).map((c) =>
        steer(c, () => {
          const p = me(c);
          return p ? { x: p.x * 10 + 1, y: p.y * 10 + 1 } : null;
        }, 3000),
      ),
    );
    check('16. winner detected', await waitFor(() => host.events.some((e) => e.type === 'winner'), 4000));
    const winEvt = host.events.find((e) => e.type === 'winner');
    check('   host is the last one standing', winEvt?.type === 'winner' && winEvt.id === host.id, JSON.stringify(winEvt) + ' host=' + host.id + ' ' + JSON.stringify(host.results?.stats.map((s) => [s.name, s.id, s.placement, s.survivedMs])));
    check('17. results delivered to all connected clients', await waitFor(() => [host, ...others].filter((c) => c.s.connected).every((c) => c.results?.winnerId === host.id)));
    const res = host.results!;
    check('   results mode is ffa', res.mode === 'ffa');
    check('   results contain stats for all 8 players with placements 1..8', res.stats.length === 8 && new Set(res.stats.map((s) => s.placement)).size === 8);
    check('   attacker credited with a hit', (res.stats.find((s) => s.id === attacker.id)?.hitsLanded ?? 0) >= 1);
    // Scoring, decided by the server.
    const elimEvents = host.events.filter((e) => e.type === 'eliminated') as Extract<GameEvent, { type: 'eliminated' }>[];
    const creditedBy = new Map<string, number>();
    for (const e of elimEvents) if (e.by) creditedBy.set(e.by, (creditedBy.get(e.by) ?? 0) + 1);
    check('   scoring: knockouts match the credited elimination events', res.stats.every((s) => s.knockouts === (creditedBy.get(s.id) ?? 0)), JSON.stringify([...creditedBy]));
    check('   scoring: winner gets exactly 3 + their knockouts', res.stats.find((s) => s.id === res.winnerId)!.points === 3 + (creditedBy.get(res.winnerId!) ?? 0));
    check('   results ordered by placement', res.stats.every((s, i) => s.placement === i + 1));
    const timedOut = elimEvents.filter((e) => e.id === leaverId);
    check('   scoring: an expired seat credited nobody', timedOut.length === 1 && timedOut[0].reason === 'left' && timedOut[0].by === null, JSON.stringify(timedOut));
    check('   placement points: 1st +3, 2nd +2, others 0', res.stats.every((s) => s.placementPoints === (s.left ? 0 : s.placement === 1 ? 3 : s.placement === 2 ? 2 : 0)));
    check('   round points = placement + knockouts', res.stats.every((s) => s.points === s.placementPoints + s.knockouts));
    check('   phase is round_results', await waitFor(() => host.state?.phase === 'round_results'));
    const rs = host.state!;
    const gap = rs.session.nextRoundAt! - rs.serverNow;
    check(`   next round scheduled in 5 s (${gap} ms)`, gap > 4000 && gap <= 5000);
    check('   ROUND 1 / 10 with standings for every player', rs.session.round === 1 && rs.session.rounds === 10 && rs.session.standings.length === 8);
    check('   session totals match round 1 points', rs.session.standings.every((st) => st.points === (res.stats.find((x) => x.id === st.id)?.points ?? 0)));
    check('   expired seat stays on the board, marked left', rs.session.standings.find((st) => st.id === leaverId)?.left === true);

    // 18. Rounds continue automatically; host can't jump back to the lobby mid-session
    console.log('\nNext round');
    const nr = await rematch(others[1]);
    check('   non-host cannot reset the session', !nr.ok);
    const rm = await rematch(host);
    check('   host cannot reset mid-session', !rm.ok && /not over/.test(rm.error ?? ''), rm.error);
    const cfg = await new Promise<{ ok: boolean }>((resolve) => host.s.emit('session:configure', { rounds: 20 }, (r) => resolve(r)));
    check('   session length is fixed once started', !cfg.ok && host.state!.session.rounds === 10);
    check('18. round 2 starts automatically after the results', await waitFor(() => host.state?.session.round === 2 && host.state.phase !== 'round_results', 6500));
    check('   round 2 runs with the players still here', await waitFor(() => host.events.filter((e) => e.type === 'start').length === 2, 4500));

    // 19e. Host disconnect → transfer
    const hostId = host.id;
    host.s.disconnect();
    await sleep(500);
    check('19e. host keeps control during the 1.5 s recovery window (test setting)', others[1].state!.hostId === hostId);
    check('   then an acting host takes over', await waitFor(() => !!others[1].state && others[1].state.hostId !== hostId && others[1].state.hostId !== '', 4000));
    check('   original host is flagged', others[1].state!.players.find((p) => p.id === hostId)?.isOriginalHost === true);

    // ---- 1v1 duel that is actually fought ----
    console.log('\n1v1 duel');
    const d1 = await makeClient('Duelist A');
    const codeD = await create(d1);
    const d2 = await makeClient('Duelist B');
    await join(d2, codeD);
    d2.s.emit('lobby:ready', { ready: true });
    await waitFor(() => !!d1.state?.players.every((p) => p.ready));
    const sd = await start(d1, false);
    check('1v1. host can start with exactly 2 connected players', sd.ok, sd.error);
    check('   countdown runs for 1v1', await waitFor(() => d2.events.some((e) => e.type === 'countdown'), 1500));
    check('   2 players → duel mode, smaller arena', await waitFor(() => d1.snap?.m === 'duel' && d1.snap.r0 === 400 && d1.snap.p.length === 2), JSON.stringify({ m: d1.snap?.m, r0: d1.snap?.r0 }));
    const [sa, sb] = d1.snap!.p;
    const spawnGap = Math.hypot(sa.x - sb.x, sa.y - sb.y);
    check(`   duelists spawn opposite each other (gap ${spawnGap.toFixed(0)})`, Math.abs(spawnGap - 400) < 2 && Math.abs(sa.x + sb.x) < 1 && Math.abs(sa.y + sb.y) < 1);
    check('   duelists face each other', Math.abs(Math.abs(sa.a - sb.a) - Math.PI) < 0.05);
    await waitFor(() => d1.state?.phase === 'playing', 4000);

    // Fight: A hunts B and dashes; collision + knockback in a 2-player match.
    const dHitsBefore = d1.events.filter((e) => e.type === 'hit').length;
    for (let tries = 0; tries < 8; tries++) {
      await steer(d1, () => me(d2) ?? null, 220);
      const pa = me(d1)!;
      const pb = me(d2)!;
      if (Math.hypot(pb.x - pa.x, pb.y - pa.y) < 170) {
        d1.s.emit('game:dash');
        await steer(d1, () => me(d2) ?? null, 260);
        if (d1.events.slice(dHitsBefore).some((e) => e.type === 'hit')) break;
        await sleep(1800);
      }
    }
    d1.s.emit('game:input', { x: 0, y: 0 });
    const dHit = d1.events.slice(dHitsBefore).find((e) => e.type === 'hit');
    check('   1v1 dash collision + knockback', !!dHit && dHit.type === 'hit' && dHit.by === d1.id && dHit.power >= 500, JSON.stringify(dHit));
    await sleep(400);
    const da = me(d1)!;
    const db = me(d2)!;
    check(`   1v1 bodies never overlap (gap ${Math.hypot(da.x - db.x, da.y - db.y).toFixed(1)})`, Math.hypot(da.x - db.x, da.y - db.y) >= 55);

    // B walks out of the (smaller) arena.
    await steer(d2, () => {
      const p = me(d2);
      return p ? { x: p.x * 10 + 1, y: p.y * 10 + 1 } : null;
    }, 2500);
    check('   1v1 elimination at the smaller boundary', d1.events.some((e) => e.type === 'eliminated' && e.id === d2.id));
    const dElim = d1.events.find((e) => e.type === 'eliminated' && e.id === d2.id);
    check('   remaining count is 1 after the duel elimination', dElim?.type === 'eliminated' && dElim.remaining === 1);
    check('   1v1 winner is the remaining player', await waitFor(() => d1.events.some((e) => e.type === 'winner' && e.id === d1.id), 3000));
    check('   1v1 results: mode duel, 2 stat rows, placements 1 & 2', await waitFor(() => d2.results?.mode === 'duel' && d2.results.winnerId === d1.id && d2.results.stats.length === 2 && [...d2.results.stats].sort((a, b) => a.placement - b.placement).map((x) => x.placement).join() === '1,2'));
    check('   1v1 hit credited in stats', (d1.results?.stats.find((x) => x.id === d1.id)?.hitsLanded ?? 0) >= 1);
    const r1 = d1.results!.stats;
    check('   1v1 round points: winner 3 (+KOs), loser 2', r1.find((x) => x.id === d1.id)!.placementPoints === 3 && r1.find((x) => x.id === d2.id)!.placementPoints === 2);
    check('   second 1v1 round starts automatically', await waitFor(() => d1.snap?.m === 'duel' && d1.state?.matchNumber === 2 && d1.state.session.round === 2, 7000));
    // Opponent disconnects mid-duel and never comes back → seat expires → round and session end.
    await waitFor(() => d1.state?.phase === 'playing', 4000);
    d2.s.disconnect();
    check('   1v1: opponent offline, round keeps going while the seat is held', await waitFor(() => d1.state?.players.find((p) => p.id === d2.id)?.connected === false, 1500) && d1.state!.phase === 'playing');
    check('   1v1: seat expiry ends the session (only 1 player left); unfinished round 2 is not scored', await waitFor(() => d1.state?.phase === 'results' && d1.state.session.round === 1, 8000));
    const tEvt = d1.events.filter((e) => e.type === 'eliminated').at(-1);
    check('   1v1: leaving is never a knockout (reason left, nobody credited)', tEvt?.type === 'eliminated' && tEvt.reason === 'left' && tEvt.by === null);
    check('   1v1: final standings kept for both, leaver marked left', d1.state!.session.standings.length === 2 && d1.state!.session.standings.find((x) => x.id === d2.id)!.left);
    const dr = await rematch(d1);
    check('   new session from the final leaderboard → lobby, scores reset', dr.ok && (await waitFor(() => d1.state?.phase === 'lobby' && d1.state.session.standings.length === 0)));

    // ---- 3-player free-for-all ----
    console.log('\n3-player free-for-all');
    const t: Client[] = [await makeClient('Tri A')];
    const codeT = await create(t[0]);
    for (const n of ['Tri B', 'Tri C']) {
      const c = await makeClient(n);
      await join(c, codeT);
      t.push(c);
    }
    const st3 = await start(t[0], true);
    check('3p. host can start with 3 players', st3.ok, st3.error);
    check('   3 players → free-for-all mode with the full-size arena', await waitFor(() => t[0].snap?.m === 'ffa' && t[0].snap.r0 === 560 && t[0].snap.p.length === 3));
    const sp = t[0].snap!.p;
    const minGap = Math.min(...sp.map((p, k) => Math.hypot(p.x - sp[(k + 1) % 3].x, p.y - sp[(k + 1) % 3].y)));
    check(`   3 spawns evenly spaced (min gap ${minGap.toFixed(0)})`, minGap > 500);
    await waitFor(() => t[0].state?.phase === 'playing', 4000);
    const walkOut = (c: Client, ms: number) =>
      steer(c, () => {
        const p = me(c);
        return p ? { x: p.x * 10 + 1, y: p.y * 10 + 1 } : null;
      }, ms);
    await walkOut(t[2], 2500);
    check('   3p: first elimination leaves 2 playing (no premature winner)', t[0].events.some((e) => e.type === 'eliminated' && e.id === t[2].id && e.remaining === 2) && !t[0].events.some((e) => e.type === 'winner'));
    check('   3p: match keeps its FFA arena after dropping to 2', t[0].snap?.m === 'ffa' && t[0].snap.r0 === 560);
    await walkOut(t[1], 2500);
    check('   3p: winner detected when down to 1', await waitFor(() => t[0].results?.winnerId === t[0].id && t[0].results.mode === 'ffa' && [...t[0].results.stats].sort((a, b) => a.placement - b.placement).map((x) => x.placement).join() === '1,2,3'));
    check('   3p: walk-offs are uncredited (placement points only: 3, 2, 0)', t[0].results!.stats.map((x) => x.points).join() === '3,2,0' && t[0].events.filter((e) => e.type === 'eliminated').every((e) => e.type === 'eliminated' && e.by === null && e.reason === 'ring'));

    // ---- Room B: idle 1v1 must still end, inside the 60–90s window ----
    console.log('\nIdle 1v1 room B (shrinking arena, waiting up to 90s)');
    const b = roomB[0];
    check('   room B still playing independently', b.state?.phase === 'playing' && b.snap?.m === 'duel');
    check('15a. 1v1 shrink warning broadcast before 20s', await waitFor(() => b.events.some((e) => e.type === 'shrink'), 30000, 200));
    await waitFor(() => (b.snap?.el ?? 0) > 26000, 15000, 200);
    check(`15b. 1v1 arena shrinks after 20s (400 → ${b.snap!.r})`, b.snap!.r < 380 && b.snap!.tr < b.snap!.r);
    check('20b. room B unaffected by other rooms (2 players)', b.snap!.p.length === 2);
    const ended = await waitFor(() => !!b.results, 95000 - (Date.now() - roomBStartedAt), 250);
    const lasted = b.results?.durationMs ?? -1;
    check(`   idle 1v1 ends on its own inside 60–90s (lasted ${(lasted / 1000).toFixed(1)}s)`, ended && lasted >= 60000 && lasted <= 90000);
    check('   simultaneous ring-out resolved to a single winner', !!b.results?.winnerId && b.results.stats.filter((x) => x.placement === 1).length === 1);

    // 19f. Lobby disconnect keeps the seat for the reconnect window, then frees it
    const lobbyHost = room2Host;
    const lobbyGuest = await makeClient('Guest');
    await join(lobbyGuest, code2);
    await waitFor(() => lobbyHost.state?.players.length === 2);
    lobbyGuest.s.disconnect();
    check('19f. lobby disconnect keeps the seat (shown offline)', await waitFor(() => lobbyHost.state?.players.find((p) => p.name === 'Guest')?.connected === false, 1500) && lobbyHost.state!.players.length === 2);
    check('   …and frees it when the reconnect window ends', await waitFor(() => lobbyHost.state?.players.length === 1, 6000));

    for (const c of [...others, ninth, late, room2Host, dupeName, forged, ...roomB, d1, ...t]) c.s.disconnect();
  } finally {
  if (server.exitCode === null && server.signalCode === null) {
    await new Promise<void>((resolve) => {
      server.once('exit', () => resolve());
      server.kill('SIGTERM');
    });
  }
}

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
