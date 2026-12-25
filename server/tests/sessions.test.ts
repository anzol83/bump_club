/**
 * Session integration test over real Socket.IO: configuration rules, a full 10-round session,
 * reconnect/refresh mid-session, duplicate sockets, AFK, and restart persistence (file store).
 * Timings are shortened via env vars (results 400 ms, countdown 600 ms, AFK 2 s).
 * Run: npm run test:sessions
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { io as connect, type Socket } from 'socket.io-client';
import type { ClientToServerEvents, GameEvent, MatchResults, RoomNotice, RoomState, ServerToClientEvents, Snapshot } from '../src/types/protocol';

type C = Socket<ServerToClientEvents, ClientToServerEvents>;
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
async function waitFor(pred: () => boolean, ms = 5000, step = 20): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(step);
  }
  return pred();
}

interface Client {
  s: C;
  name: string;
  id: string;
  token: string;
  code: string;
  state: RoomState | null;
  snap: Snapshot | null;
  events: GameEvent[];
  results: MatchResults[];
  notices: RoomNotice[];
  kicked: string | null;
}

function makeClient(url: string, name: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const s: C = connect(url, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: { origin: 'http://localhost:5173' } });
    const c: Client = { s, name, id: '', token: '', code: '', state: null, snap: null, events: [], results: [], notices: [], kicked: null };
    s.on('room:state', (st) => (c.state = st));
    s.on('game:snapshot', (sn) => (c.snap = sn));
    s.on('game:event', (e) => c.events.push(e));
    s.on('game:results', (r) => c.results.push(r));
    s.on('room:notice', (n) => c.notices.push(n));
    s.on('room:kicked', (r) => (c.kicked = r));
    s.on('connect', () => resolve(c));
    s.on('connect_error', reject);
  });
}

/** Room actions are rate limited (burst 8, then 2/s), so the test paces itself like a person would. */
const call = async <T = Record<string, unknown>>(c: Client, ev: string, payload?: unknown) => {
  await sleep(ev === 'room:resume' ? 0 : 520);
  return callNow<T>(c, ev, payload);
};
const callNow = <T = Record<string, unknown>>(c: Client, ev: string, payload?: unknown) =>
  new Promise<({ ok: true } & T) | { ok: false; error: string }>((resolve) => {
    const s = c.s as unknown as { emit: (...a: unknown[]) => void };
    if (payload === undefined) s.emit(ev, resolve);
    else s.emit(ev, payload, resolve);
  });

async function create(c: Client) {
  const r = await call<{ playerId: string; token: string; room: RoomState }>(c, 'room:create', { name: c.name });
  if (!r.ok) throw new Error(r.error);
  Object.assign(c, { id: r.playerId, token: r.token, state: r.room, code: r.room.code });
  return r.room.code;
}
async function join(c: Client, code: string) {
  const r = await call<{ playerId: string; token: string; room: RoomState }>(c, 'room:join', { code, name: c.name });
  if (r.ok) Object.assign(c, { id: r.playerId, token: r.token, state: r.room, code });
  return r;
}
async function resume(c: Client, code: string, id: string, token: string) {
  const r = await call<{ playerId: string; room: RoomState }>(c, 'room:resume', { code, playerId: id, token });
  if (r.ok) Object.assign(c, { id, token, state: r.room, code });
  return r;
}

const me = (c: Client) => c.snap?.p.find((p) => p.i === c.id);

/** Everyone except `winner` walks straight out of the arena. Resolves when the round is scored. */
async function playRound(all: Client[], winner: Client, round: number) {
  const observer = all.find((c) => c.s.connected)!;
  await waitFor(() => observer.state?.phase === 'playing' && observer.state.session.round === round, 8000);
  const walkers = all.filter((c) => c !== winner && c.s.connected);
  const end = Date.now() + 6000;
  while (Date.now() < end && !(observer.state?.session.lastRound?.round === round)) {
    for (const c of walkers) {
      const p = me(c);
      if (p && p.e) c.s.emit('game:input', { x: Math.sign(p.x || 1), y: Math.sign(p.y || 1) * 0.3 });
    }
    await sleep(40);
  }
  for (const c of walkers) c.s.emit('game:input', { x: 0, y: 0 });
  return waitFor(() => observer.state?.session.lastRound?.round === round, 3000);
}

function startServer(port: number, extraEnv: Record<string, string>): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(__dirname, '../src/index.ts')], {
    env: {
      ...process.env,
      PORT: String(port),
      CLIENT_URL: 'http://localhost:5173',
      ROUND_RESULTS_MS: '400',
      COUNTDOWN_MS: '600',
      AFK_AFTER_MS: '2000',
      RECONNECT_GRACE_MS: '300000',
      HOST_HANDOFF_MS: '20000',
      SESSION_STORE: 'memory',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
    cwd: path.join(__dirname, '..'),
  });
  return new Promise((resolve) => child.stdout!.on('data', (d) => String(d).includes('listening') && resolve(child)));
}

function stopServer(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill(signal);
  });
}

async function main() {
  const port = 5000 + Math.floor(Math.random() * 800);
  const url = `http://localhost:${port}`;
  let server = await startServer(port, {});
  const clients: Client[] = [];
  try {
    // ------------------------------------------------------------ configuration
    console.log('\nSession configuration');
    const host = await makeClient(url, 'Hana');
    const code = await create(host);
    const bob = await makeClient(url, 'Bob');
    const cat = await makeClient(url, 'Cat');
    await join(bob, code);
    await join(cat, code);
    clients.push(host, bob, cat);
    check('default session length is 10', host.state!.session.rounds === 10);
    for (const n of [10, 20, 30]) {
      const r = await call(host, 'session:configure', { rounds: n });
      check(`host can choose ${n} rounds — everyone sees it`, r.ok && (await waitFor(() => clients.every((c) => c.state?.session.rounds === n))));
    }
    for (const bad of [0, 5, 15, 25, 31, 100, -10, 10.5, '20', null]) {
      const r = await call(host, 'session:configure', { rounds: bad });
      check(`invalid length ${JSON.stringify(bad)} rejected`, !r.ok);
    }
    const nh = await call(bob, 'session:configure', { rounds: 20 });
    check('non-host cannot change the length', !nh.ok && /host/.test(nh.error) && host.state!.session.rounds === 30);
    const junk = await call(host, 'session:configure', 'garbage');
    check('malformed configure payload rejected', !junk.ok);
    await call(host, 'session:configure', { rounds: 10 });
    await waitFor(() => clients.every((c) => c.state?.session.rounds === 10));
    const dupJoin = await join(bob, code);
    check('joining the same room twice from one socket never creates a second seat', !dupJoin.ok && host.state!.players.length === 3);

    // ------------------------------------------------------------ full session
    console.log('\nFull 10-round session');
    const st = await call(host, 'lobby:start', { force: true });
    check('host starts the session', st.ok);
    const lateCfg = await call(host, 'session:configure', { rounds: 20 });
    check('length is locked once the session starts', !lateCfg.ok && host.state!.session.rounds === 10);
    const winners = [host, bob, cat];
    const seenRounds: number[] = [];
    const roundGaps: number[] = [];
    let refreshed = false;
    for (let r = 1; r <= 10; r++) {
      const ok = await playRound(clients, winners[r % 3], r);
      seenRounds.push(host.state!.session.lastRound?.round ?? -1);
      if (!ok) {
        check(`round ${r} finished`, false);
        break;
      }
      if (r < 10) {
        await waitFor(() => host.state?.phase === 'round_results' || host.state?.session.round === r + 1, 2000);
        const s = host.state!;
        if (s.phase === 'round_results' && s.session.nextRoundAt) roundGaps.push(s.session.nextRoundAt - s.serverNow);
      }
      if (r === 4 && !refreshed) {
        // Page refresh during the between-round countdown: new socket, same seat, same score.
        refreshed = true;
        const before = host.state!.session.standings.find((x) => x.id === bob.id)!.points;
        bob.s.disconnect();
        await waitFor(() => host.state?.players.find((p) => p.id === bob.id)?.connected === false, 1500);
        const bob2 = await makeClient(url, 'Bob');
        const rr = await resume(bob2, code, bob.id, bob.token);
        check('refresh between rounds: seat resumed', rr.ok);
        check('refresh between rounds: score preserved', bob2.state!.session.standings.find((x) => x.id === bob.id)!.points === before);
        check('refresh between rounds: no duplicate player', host.state!.players.length === 3);
        clients[1] = bob2;
        winners[1] = bob2;
      }
    }
    check('rounds 1→10 in order, none skipped or repeated', seenRounds.join() === '1,2,3,4,5,6,7,8,9,10', seenRounds.join());
    check('final leaderboard after exactly 10 rounds', await waitFor(() => host.state?.phase === 'results', 3000) && host.state!.session.round === 10);
    const resultsCount = host.results.length;
    check(`one results message per round (${resultsCount})`, resultsCount === 10);
    check('between-round wait matches the configured delay every time', roundGaps.length >= 8 && roundGaps.every((g) => g > 300 && g <= 400), roundGaps.join());
    const standings = host.state!.session.standings;
    const sum = new Map<string, number>();
    const pl = new Map<string, number>();
    const ko = new Map<string, number>();
    for (const res of host.results)
      for (const s of res.stats) {
        sum.set(s.id, (sum.get(s.id) ?? 0) + s.points);
        pl.set(s.id, (pl.get(s.id) ?? 0) + s.placementPoints);
        ko.set(s.id, (ko.get(s.id) ?? 0) + s.knockouts);
      }
    check('session totals = sum of every round', standings.every((s) => s.points === sum.get(s.id) && s.placementPoints === pl.get(s.id) && s.knockouts === ko.get(s.id)));
    check('placement points: each round awards exactly 3 + 2', host.results.every((r) => r.stats.reduce((a, s) => a + s.placementPoints, 0) === 5));
    check('standings ranked by points', standings.every((s, i) => s.rank === i + 1 && (i === 0 || standings[i - 1].points >= s.points)));
    check('every player played 10 rounds', standings.every((s) => s.roundsPlayed === 10));
    check('all clients agree on the final standings', clients.every((c) => JSON.stringify(c.state?.session.standings) === JSON.stringify(standings)));
    check('session-complete notice sent', host.notices.some((n) => n.type === 'session_complete'));
    await sleep(700);
    check('no 11th round starts', host.state!.phase === 'results' && host.results.length === 10);

    const nr = await call(clients[1], 'room:rematch');
    check('non-host cannot start a new session', !nr.ok);
    const rm = await call(host, 'room:rematch');
    check('host → new session lobby; previous scores discarded', rm.ok && (await waitFor(() => host.state?.phase === 'lobby' && host.state.session.standings.length === 0)));

    // ------------------------------------------------------------ duplicate sockets + mid-round reconnect
    console.log('\nReconnect during a round');
    await call(host, 'lobby:start', { force: true });
    await waitFor(() => host.state?.phase === 'playing', 4000);
    const b = clients[1];
    const twin = await makeClient(url, 'Twin');
    const tr = await resume(twin, code, b.id, b.token);
    check('second tab resumes the seat; newest connection wins', tr.ok && (await waitFor(() => b.kicked !== null, 1500)));
    check('still exactly 3 players (no duplicate entry)', host.state!.players.length === 3 && host.state!.session.standings.length === 3);
    twin.s.disconnect();
    check('mid-round disconnect: shown offline, still in play', await waitFor(() => host.state?.players.find((p) => p.id === b.id)?.connected === false, 1500) && host.state!.phase === 'playing' && me(host) !== undefined && host.snap!.p.find((p) => p.i === b.id)?.e === 1);
    check('disconnect notice sent', host.notices.some((n) => n.type === 'disconnected' && n.id === b.id));
    const back = await makeClient(url, 'Bob');
    const br = await resume(back, code, b.id, b.token);
    check('reconnect during the round: seat and character restored', br.ok && (await waitFor(() => back.snap?.p.find((p) => p.i === b.id)?.dc === 0, 2000)));
    check('reconnected notice sent', await waitFor(() => host.notices.some((n) => n.type === 'reconnected' && n.id === b.id), 1500));
    clients[1] = back;
    const forged = await makeClient(url, 'X');
    const fr = await resume(forged, code, b.id, 'A'.repeat(32));
    check('wrong token rejected', !fr.ok);

    // ------------------------------------------------------------ AFK
    console.log('\nAFK');
    await playRound(clients, host, 1);
    // Cat stops giving input; others keep playing for > 2 s (AFK_AFTER_MS in this test).
    const afkDeadline = Date.now() + 4500;
    let catAfk = false;
    while (Date.now() < afkDeadline && !catAfk) {
      host.s.emit('game:input', { x: 0.01, y: 0 });
      clients[1].s.emit('game:input', { x: 0.01, y: 0 });
      host.s.emit('player:active');
      clients[1].s.emit('player:active');
      catAfk = !!host.state?.players.find((p) => p.id === cat.id)?.afk;
      await sleep(150);
    }
    check('player becomes AFK after the threshold with no input', catAfk);
    check('active players are not marked AFK', !host.state!.players.find((p) => p.id === host.id)!.afk);
    check('AFK notice sent', host.notices.some((n) => n.type === 'afk' && n.id === cat.id));
    check('AFK player is not kicked or disconnected', host.state!.players.some((p) => p.id === cat.id && p.connected));
    const ptsBefore = host.state!.session.standings.find((s) => s.id === cat.id)!.points;
    await waitFor(() => host.state?.phase === 'playing', 4000);
    if (host.state?.phase === 'playing') {
      cat.s.emit('game:input', { x: 0, y: 0 });
      await sleep(200);
      check('a zero vector (hidden tab) does not clear AFK', !!host.state!.players.find((p) => p.id === cat.id)!.afk);
      cat.s.emit('game:input', { x: 0.5, y: 0.1 });
      check('real input clears AFK immediately', await waitFor(() => host.state?.players.find((p) => p.id === cat.id)?.afk === false, 1000));
      check('back-from-AFK notice sent', host.notices.some((n) => n.type === 'back' && n.id === cat.id));
      check('AFK changed nobody’s score', host.state!.session.standings.find((s) => s.id === cat.id)!.points === ptsBefore);
      cat.s.emit('game:input', { x: 0, y: 0 });
    }

    // ------------------------------------------------------------ late join + spectating
    console.log('\nLate join + spectating');
    const lh = await makeClient(url, 'Lia');
    const lb = await makeClient(url, 'Max');
    const lcode = await create(lh);
    await join(lb, lcode);
    const lst = await call(lh, 'lobby:start', { force: true });
    check('late-join room: session started', lst.ok);
    await waitFor(() => lh.state?.phase === 'playing', 5000);
    const roundBefore = lh.state!.matchNumber;
    const standingsAtJoin = JSON.stringify(lh.state!.session.standings);
    const ls = await makeClient(url, 'Spec');
    const lj = await join(ls, lcode);
    check('joining while a round is live is allowed', lj.ok, lj.ok ? '' : lj.error);
    check('the joiner is spectating (not in the round)', ls.state?.players.find((p) => p.id === ls.id)?.inRound === false);
    check('the round players are in the round', lh.state!.players.filter((p) => p.inRound).map((p) => p.id).sort().join() === [lh.id, lb.id].sort().join());
    check('joining did not restart or interrupt the round', lh.state!.phase === 'playing' && lh.state!.matchNumber === roundBefore);
    check('joining did not touch the scores', JSON.stringify(lh.state!.session.standings) === standingsAtJoin);
    check('others are told someone joined', await waitFor(() => lh.notices.some((n) => n.type === 'joined' && n.id === ls.id), 1500));
    check('the spectator receives live snapshots', await waitFor(() => ls.snap !== null && ls.snap.ph === 'playing', 1500));
    // The spectator tries to play: steering and dashing must change nothing.
    let leaked = false;
    const tryUntil = Date.now() + 800;
    while (Date.now() < tryUntil) {
      ls.s.emit('game:input', { x: 1, y: 0 });
      ls.s.emit('game:dash');
      if (ls.snap?.p.some((p) => p.i === ls.id) || lh.snap?.p.some((p) => p.i === ls.id)) leaked = true;
      await sleep(40);
    }
    check('a spectator never appears in the arena, however they send input', !leaked && lh.snap!.p.length === 2);
    check('no dash event from the spectator', !lh.events.some((e) => e.type === 'dash' && e.id === ls.id));
    // Spectator drops and comes back mid-round in a new tab: still watching, same seat.
    ls.s.disconnect();
    await waitFor(() => lh.state?.players.find((p) => p.id === ls.id)?.connected === false, 1500);
    const ls2 = await makeClient(url, 'Spec');
    const lr = await resume(ls2, lcode, ls.id, ls.token);
    check('spectator resumes their seat mid-round', lr.ok);
    check('…still spectating, no duplicate seat', ls2.state?.players.find((p) => p.id === ls.id)?.inRound === false && lh.state!.players.length === 3);
    await playRound([lh, lb], lh, 1);
    check('round 1 scored between the two round players only', lh.state!.session.lastRound!.lines.length === 2 && !lh.state!.session.lastRound!.lines.some((l) => l.id === ls.id));
    check('placement points 3 + 2 in round 1', lh.state!.session.lastRound!.lines.reduce((t, l) => t + l.placementPoints, 0) === 5);
    check('the spectator plays from round 2', await waitFor(() => lh.state?.session.round === 2 && !!lh.state.players.find((p) => p.id === ls.id)?.inRound, 6000));
    check('…and is in round 2\'s arena', await waitFor(() => !!lh.snap?.p.some((p) => p.i === ls.id), 3000));
    ls2.id = ls.id;
    await playRound([lh, lb, ls2], lh, 2);
    const spec = lh.state!.session.standings.find((r) => r.id === ls.id);
    check('the late joiner is on the board after their first round', !!spec && spec.roundsPlayed === 1);
    check('a joiner with a name already on the board is refused', !(await join(await makeClient(url, 'max'), lcode)).ok);
    for (const c of [lh, lb, ls2]) c.s.disconnect();

    // ------------------------------------------------------------ persistence across a restart
    console.log('\nRestart persistence (file store)');
    for (const c of [...clients, forged]) c.s.disconnect();
    await stopServer(server);
    const dir = mkdtempSync(path.join(tmpdir(), 'bump-sessions-'));
    const file = path.join(dir, 'sessions.json');
    server = await startServer(port, { SESSION_STORE: 'file', SESSION_STORE_FILE: file });
    const p1 = await makeClient(url, 'Ann');
    const p2 = await makeClient(url, 'Ben');
    const pcode = await create(p1);
    await join(p2, pcode);
    await call(p1, 'session:configure', { rounds: 20 });
    await call(p1, 'lobby:start', { force: true });
    await playRound([p1, p2], p1, 1);
    await waitFor(() => p1.state?.phase === 'round_results', 2000);
    const standingsBefore = JSON.stringify(p1.state!.session.standings);
    await sleep(800); // let the debounced save run
    p1.s.disconnect();
    p2.s.disconnect();
    await stopServer(server);
    const saved = readFileSync(file, 'utf8');
    check('snapshot written to disk', saved.includes(pcode));
    check('raw seat tokens are never written to disk', !saved.includes(p1.token) && !saved.includes(p2.token));
    server = await startServer(port, { SESSION_STORE: 'file', SESSION_STORE_FILE: file });
    const a2 = await makeClient(url, 'Ann');
    const ra = await resume(a2, pcode, p1.id, p1.token);
    check('after restart: seat resumes with the same token', ra.ok);
    check('after restart: 20-round session, round 1 scored, standings unchanged', a2.state!.session.rounds === 20 && JSON.stringify(a2.state!.session.standings) === standingsBefore);
    check('after restart: waiting for players (paused)', a2.state!.phase === 'paused');
    const b2 = await makeClient(url, 'Ben');
    await resume(b2, pcode, p2.id, p2.token);
    check('after restart: second player back → session continues at round 2', await waitFor(() => a2.state?.session.round === 2 && (a2.state.phase === 'countdown' || a2.state.phase === 'playing'), 3000));
    a2.s.disconnect();
    b2.s.disconnect();
  } finally {
    for (const c of clients) c.s.disconnect();
    await stopServer(server);
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
