/**
 * Snapshot delivery (sockets/snapshotDelivery.ts), with a real Socket.IO server and real clients in
 * this process, so a player's connection can be held "busy" exactly like a slow phone link.
 *
 *  - game events in the same tick never cost a snapshot (2, 4, 6, 8 players; up to 10 events/tick)
 *  - every player receives events and snapshots in exactly the server's order
 *  - a stalled connection never has more than one regular snapshot waiting (MAX_WAITING with the
 *    forced round start/end snapshots), measured in Engine.IO's real write buffer, and our counter
 *    always matches it
 *  - disconnects, reconnects, transport upgrades and racing drain/tick callbacks keep that true
 *  - at most one snapshot per loop call (no duplicates after a server stall), ~30 per second
 *
 * Snapshot cadence is judged by tick accounting, never by elapsed-time or wall-clock gaps: every due
 * snapshot slot (every BROADCAST_EVERY-th tick of a round) is recorded, in tick order with none missing,
 * as sent (exactly one snapshot) or merged (a further slot in the same loop pass as the room's last sent
 * snapshot, which Room.tick() deliberately doesn't send after a stall). Any other slot fails.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import { io as connect, type Socket as ClientSocket } from 'socket.io-client';
import { RoomManager } from '../../src/rooms/RoomManager';
import { Room, type RoomTimings } from '../../src/rooms/Room';
import { BROADCAST_EVERY } from '../../src/game/constants';
import { registerSocketHandlers } from '../../src/sockets/socketHandlers';
import { MAX_WAITING } from '../../src/sockets/snapshotDelivery';
import { GameEngine } from '../../src/game/GameEngine';
import type { IO } from '../../src/types/io';
import type { ClientToServerEvents, GameEvent, ServerToClientEvents, Snapshot } from '../../src/types/protocol';

type C = ClientSocket<ServerToClientEvents, ClientToServerEvents>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TIMINGS: RoomTimings = { roundResultsMs: 400, countdownMs: 500, reconnectGraceMs: 10_000, hostHandoffMs: 20_000, afkAfterMs: 600_000 };

/** What the server sent to the room, in order. `skip` = players this snapshot was not sent to. */
type Sent = { key: string; snap?: Snapshot; skip: Set<string>; at: number };
type Got = { key: string; snap?: Snapshot; at: number };
/**
 * One per due snapshot slot, in order. `tick` = the room's tick count for that slot, `nowMs` = the loop
 * pass's timestamp, `sentInTick` = snapshots logged during that tick, `logIndex` = position in the send log.
 */
type Slot = {
  room: string;
  tick: number;
  nowMs: number;
  phase: string;
  outcome: 'sent' | 'merged' | 'unexplained';
  sentInTick: number;
  el?: number;
  logIndex: number;
};
const keyOf = (ev: string, data: unknown) => (ev === 'game:snapshot' ? `S|${(data as Snapshot).ph}|${(data as Snapshot).el}|${(data as Snapshot).t}` : `E|${JSON.stringify(data)}`);

interface Harness {
  io: IO;
  url: string;
  rooms: RoomManager;
  log: Sent[];
  slots: Slot[];
  close: () => Promise<void>;
}

const realTick = Room.prototype.tick;

async function boot(): Promise<Harness> {
  const http: HttpServer = createServer();
  const io: IO = new Server(http, { pingInterval: 10_000, pingTimeout: 8_000 });
  const log: Sent[] = [];
  // Record every game event / snapshot the room emits, and who a snapshot skipped.
  const wrap = (op: unknown, skip: Set<string>): unknown =>
    new Proxy(op as object, {
      get(target, prop) {
        const t = target as Record<string | symbol, unknown>;
        if (prop === 'emit')
          return (ev: string, data: unknown) => {
            if (ev === 'game:snapshot' || ev === 'game:event') log.push({ key: keyOf(ev, data), snap: ev === 'game:snapshot' ? (data as Snapshot) : undefined, skip, at: performance.now() });
            return (t.emit as (...a: unknown[]) => boolean).call(target, ev, data);
          };
        if (prop === 'volatile') return wrap(t.volatile, skip); // the pre-fix code sent snapshots this way
        if (prop === 'except')
          return (r: string | string[]) => wrap((t.except as (r: unknown) => unknown).call(target, r), new Set([...skip, ...(Array.isArray(r) ? r : [r])]));
        const v = t[prop];
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
  const to = io.to.bind(io);
  (io as unknown as { to: unknown }).to = (room: string) => wrap(to(room), new Set());
  // Record every due snapshot slot and what the room did with it.
  const slots: Slot[] = [];
  Room.prototype.tick = function (this: Room, nowMs: number) {
    const self = this as unknown as { code: string; tickCount: number; lastSnapshotAt?: number; phase: string };
    const before = self.tickCount;
    const prevLast = self.lastSnapshotAt;
    const phase = self.phase;
    const from = log.length;
    realTick.call(this, nowMs);
    if (self.tickCount !== before + 1 || self.tickCount % BROADCAST_EVERY !== 0) return; // no snapshot due this tick
    const sent = log.flatMap((x, k) => (k >= from && x.snap ? [k] : []));
    slots.push({
      room: self.code,
      tick: self.tickCount,
      nowMs,
      phase,
      // 'merged' only where Room.tick()'s own rule applies: a snapshot already went out at this timestamp
      outcome: sent.length > 0 ? 'sent' : nowMs === prevLast ? 'merged' : 'unexplained',
      sentInTick: sent.length,
      el: sent.length > 0 ? log[sent[0]].snap!.el : undefined,
      logIndex: sent.length > 0 ? sent[0] : log.length,
    });
  };
  const rooms = new RoomManager(io, 2, 50, TIMINGS, null);
  registerSocketHandlers(io, rooms);
  rooms.start();
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return {
    io,
    url,
    rooms,
    log,
    slots,
    close: async () => {
      Room.prototype.tick = realTick;
      rooms.stop();
      io.close();
      await new Promise((r) => setTimeout(r, 50));
    },
  };
}

interface Player {
  s: C;
  sid: string;
  pid: string;
  token: string;
  code: string;
  got: Got[];
  steer?: ReturnType<typeof setInterval>;
}

function client(h: Harness, transports: string[] = ['websocket'], upgrade = true): Promise<Player> {
  return new Promise((resolve, reject) => {
    const s: C = connect(h.url, { transports, upgrade, forceNew: true, reconnection: false });
    const p: Player = { s, sid: '', pid: '', token: '', code: '', got: [] };
    s.on('game:snapshot', (x) => p.got.push({ key: keyOf('game:snapshot', x), snap: x, at: performance.now() }));
    s.on('game:event', (e) => p.got.push({ key: keyOf('game:event', e), at: performance.now() }));
    s.on('connect', () => {
      p.sid = s.id!;
      resolve(p);
    });
    s.on('connect_error', reject);
  });
}

async function room(h: Harness, n: number, opts: { transports?: string[][] } = {}): Promise<Player[]> {
  const ps: Player[] = [];
  for (let i = 0; i < n; i++) ps.push(await client(h, opts.transports?.[i]));
  const host = ps[0];
  await new Promise<void>((r) =>
    host.s.emit('room:create', { name: 'P0' }, (res) => {
      assert.ok(res.ok);
      host.pid = res.playerId;
      host.token = res.token;
      host.code = res.room.code;
      r();
    }),
  );
  for (let i = 1; i < n; i++)
    await new Promise<void>((r) =>
      ps[i].s.emit('room:join', { code: host.code, name: `P${i}` }, (res) => {
        assert.ok(res.ok, JSON.stringify(res));
        ps[i].pid = res.playerId;
        ps[i].token = res.token;
        ps[i].code = host.code;
        r();
      }),
    );
  return ps;
}

async function start(h: Harness, ps: Player[]): Promise<void> {
  h.log.length = 0;
  h.slots.length = 0;
  for (const p of ps) p.got.length = 0;
  await new Promise<void>((r) => ps[0].s.emit('lobby:start', { force: true }, () => r()));
}

/** Players steer at each other and dash: real hits, bumps, dashes and knockouts. */
function brawl(ps: Player[]): void {
  for (const [i, p] of ps.entries())
    p.steer = setInterval(() => {
      const ang = (performance.now() / 700 + i) % (Math.PI * 2);
      p.s.emit('game:input', { x: +Math.cos(ang).toFixed(2), y: +Math.sin(ang).toFixed(2) });
      if (Math.random() < 0.3) p.s.emit('game:dash');
    }, 100);
}

/** Extra synthetic events from inside the physics step, i.e. right before that tick's snapshot. */
function injectEvents(perTick: number): () => void {
  const orig = GameEngine.prototype.step;
  let seq = 0;
  GameEngine.prototype.step = function (this: GameEngine, now: number) {
    orig.call(this, now);
    const self = this as unknown as { phase: string; cb: { onEvent: (e: GameEvent) => void } };
    if (self.phase !== 'playing') return;
    for (let i = 0; i < perTick; i++) {
      const k = seq++;
      const e: GameEvent = k % 3 === 0 ? { type: 'bump', x: k, y: 0 } : k % 3 === 1 ? { type: 'dash', id: `x${k}` } : { type: 'hit', x: k, y: 1, by: 'a', target: 'b', power: 500 };
      self.cb.onEvent(e);
    }
  };
  return () => {
    GameEngine.prototype.step = orig;
  };
}

/** What `p` should have received, in order: everything the room sent except snapshots that skipped it. */
function expectedFor(h: Harness, p: Player, upTo = h.log.length): string[] {
  return h.log.slice(0, upTo).filter((x) => !x.skip.has(p.sid)).map((x) => x.key);
}

/**
 * Every message the server sent (and didn't skip for this player) has arrived, in order. While play is
 * still running, messages sent in the last IN_FLIGHT_MS may legitimately still be on their way; a lost
 * message is never received, so it still fails this check however old it is.
 */
const IN_FLIGHT_MS = 250;
function settledCount(h: Harness): number {
  const cutoff = performance.now() - IN_FLIGHT_MS;
  let n = h.log.length;
  while (n > 0 && h.log[n - 1].at > cutoff) n--;
  return n;
}
function assertComplete(h: Harness, p: Player, label: string, upTo = settledCount(h)): void {
  const exp = expectedFor(h, p, upTo);
  const got = p.got.map((g) => g.key).slice(0, exp.length);
  const firstDiff = exp.findIndex((k, i) => got[i] !== k);
  assert.equal(firstDiff, -1, `${label}: differs at #${firstDiff}: expected ${exp[firstDiff]} got ${got[firstDiff]} (received ${p.got.length}/${exp.length})`);
}

/**
 * A test checkpoint: how much of the send log and how many due slots existed at one instant. The two
 * need separate boundaries: a merged or unexplained slot records `logIndex = log.length` (the next log
 * position), so a log-only boundary taken right after it would leave that trailing slot unchecked.
 */
type Checkpoint = { log: number; slots: number };
function checkpoint(h: Pick<Harness, 'slots' | 'log'>): Checkpoint {
  return { log: h.log.length, slots: h.slots.length };
}

/**
 * Exact accounting of every due snapshot slot, based on tick numbers rather than elapsed time (a merged
 * slot adds no elapsed-time interval of its own between delivered snapshots, so time gaps prove nothing):
 *  - slots of a room step by exactly BROADCAST_EVERY ticks (a round restarts at BROADCAST_EVERY): none missing
 *  - each slot is sent (exactly one snapshot logged, carrying that slot's timestamp) or merged; never unexplained
 *  - a merged slot shares its loop-pass timestamp with the room's last sent snapshot (catch-up after a stall)
 *  - two sent snapshots never share a timestamp, and game time in them only moves forward
 * Every slot recorded up to the checkpoint is checked, trailing merged/unexplained ones included (this is
 * server-side bookkeeping, so it needs no in-flight allowance). Returns counts of sent and merged 'playing' slots.
 */
function assertCadence(h: Pick<Harness, 'slots' | 'log'>, cp: Checkpoint = checkpoint(h)): { sent: number; merged: number } {
  const slots = h.slots.slice(0, cp.slots);
  const outside = slots.filter((x) => x.outcome === 'sent' && x.logIndex >= cp.log);
  assert.equal(outside.length, 0, 'a slot before the checkpoint sent a snapshot after it (checkpoint taken inconsistently)');
  const unexplained = slots.filter((x) => x.outcome === 'unexplained');
  assert.equal(unexplained.length, 0, `${unexplained.length} due snapshot slot(s) neither sent nor merged`);
  const doubled = slots.filter((x) => x.sentInTick > 1);
  assert.equal(doubled.length, 0, `${doubled.length} due slot(s) sent more than one snapshot`);
  const rooms = new Map<string, { tick: number; lastSent: Slot | null }>();
  let merged = 0;
  let sent = 0;
  for (const x of slots) {
    let st = rooms.get(x.room);
    if (x.tick === BROADCAST_EVERY) rooms.set(x.room, (st = { tick: x.tick, lastSent: null })); // first slot of a round
    else {
      assert.ok(st && x.tick === st.tick + BROADCAST_EVERY, `due slot(s) unaccounted for between tick ${st?.tick} and ${x.tick} in ${x.room}`);
      st.tick = x.tick;
    }
    if (x.outcome === 'merged') {
      assert.ok(st.lastSent && st.lastSent.nowMs === x.nowMs, `slot at tick ${x.tick} merged without a snapshot sent in the same loop pass`);
      if (x.phase === 'playing') merged++;
      continue;
    }
    const snap = h.log[x.logIndex].snap!;
    assert.equal(snap.t, x.nowMs, `snapshot logged for tick ${x.tick} isn't that slot's snapshot`);
    if (st.lastSent) {
      assert.notEqual(x.nowMs, st.lastSent.nowMs, `two snapshots sent in one loop pass (tick ${st.lastSent.tick} and ${x.tick})`);
      if (x.phase === 'playing' && st.lastSent.phase === 'playing')
        assert.ok(x.el! > st.lastSent.el!, `snapshot game time went backwards at tick ${x.tick} (${st.lastSent.el} -> ${x.el})`);
    }
    st.lastSent = x;
    if (x.phase === 'playing') sent++;
  }
  return { sent, merged };
}

/** A healthy player was never left out of a snapshot (skips are only for players whose connection is backed up). */
function assertNotSkipped(h: Harness, p: Player, upTo = settledCount(h), since = 0): void {
  const skipped = h.log.slice(0, upTo).filter((x) => x.snap && x.at >= since && x.skip.has(p.sid)).length;
  assert.equal(skipped, 0, `${skipped} snapshot(s) skipped for ${p.sid}`);
}

/**
 * Hold a player's server-side transport "busy": the next batch it is given is kept (as if the
 * network write had not completed) until release(), which writes it for real. Also measures the
 * snapshots really waiting in that connection's Engine.IO write buffer.
 */
function instrument(h: Harness, p: Player) {
  const sock = h.io.sockets.sockets.get(p.sid)!;
  const conn = sock.conn as unknown as {
    transport: { writable: boolean; send: (pk: unknown[]) => void };
    on: (ev: string, fn: (...a: unknown[]) => void) => void;
    listenerCount: (ev: string) => number;
  };
  const isSnap = (pk: unknown) => typeof (pk as { data?: unknown }).data === 'string' && ((pk as { data: string }).data.startsWith('2["game:snapshot"'));
  // Ground truth: the snapshot packets actually sitting in Engine.IO's write buffer right now.
  const realWaiting = () => (sock.conn as unknown as { writeBuffer: unknown[] }).writeBuffer.filter(isSnap).length;
  const m = { waiting: 0, maxWaiting: 0, maxHeld: 0, mismatches: 0, trackingErrors: 0, maxDrainListeners: 0, checks: 0 };
  // Exclude our own pending drain listener (if a snapshot is already waiting when we attach).
  const baselineDrain = conn.listenerCount('drain') - ((sock.data.snapshotsWaiting ?? 0) > 0 ? 1 : 0);
  const check = () => {
    m.checks++;
    const real = realWaiting();
    if ((sock.data.snapshotsWaiting ?? 0) !== real) m.mismatches++; // counter vs the real buffer
    if (m.waiting !== real) m.trackingErrors++; // the event bookkeeping below vs the real buffer
    m.maxDrainListeners = Math.max(m.maxDrainListeners, conn.listenerCount('drain') - baselineDrain);
  };
  // The exact snapshot packets sitting in Engine.IO's write buffer (by identity): a packet joins the
  // buffer right after 'packetCreate' and stays there unless the transport is writable; 'flush'
  // hands the whole buffer to the transport.
  // Seeded with whatever is already waiting when we attach (e.g. a polling client between polls).
  const inBuffer = new Set<unknown>((sock.conn as unknown as { writeBuffer: unknown[] }).writeBuffer.filter(isSnap));
  m.waiting = inBuffer.size;
  m.maxWaiting = m.waiting;
  conn.on('packetCreate', (pk) => {
    if (isSnap(pk) && !conn.transport.writable) {
      inBuffer.add(pk);
      m.waiting = inBuffer.size;
      m.maxWaiting = Math.max(m.maxWaiting, m.waiting);
    }
    setImmediate(check);
  });
  conn.on('flush', (buf) => {
    for (const pk of buf as unknown[]) inBuffer.delete(pk);
    m.waiting = inBuffer.size;
    setImmediate(check);
  });
  const poll = setInterval(check, 1);
  const held: unknown[][] = [];
  let realSend: ((pk: unknown[]) => void) | null = null;
  return {
    m,
    sock,
    hold() {
      const t = conn.transport;
      realSend = t.send;
      t.send = function (this: { writable: boolean }, pk: unknown[]) {
        this.writable = false; // what a real transport does while a write is in flight
        held.push(pk);
        m.maxHeld = Math.max(m.maxHeld, held.length);
      };
    },
    release() {
      const t = conn.transport;
      if (realSend) t.send = realSend;
      realSend = null;
      const batch = held.shift();
      if (batch) t.send.call(t, batch); // real write → 'ready' → flush → 'drain'
      else t.writable = true;
    },
    stop() {
      clearInterval(poll);
    },
  };
}

const cleanups: Array<() => unknown> = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});
async function finish(h: Harness, ps: Player[]): Promise<void> {
  for (const p of ps) {
    if (p.steer) clearInterval(p.steer);
    p.s.close();
  }
  await h.close();
}

// ---------------------------------------------------------------------------------------------

for (const n of [2, 4, 6, 8]) {
  test(`${n} players brawling + 3 extra events every tick: no snapshot lost, same order for everyone, ~30/s`, async () => {
    const h = await boot();
    const ps = await room(h, n);
    const restore = injectEvents(3);
    try {
      brawl(ps);
      await start(h, ps);
      await sleep(3500);
      const cp = checkpoint(h);
      const upTo = cp.log;
      await sleep(300); // let in-flight messages land
      for (const p of ps) {
        assertComplete(h, p, `${n}p ${p.sid}`, upTo);
        assertNotSkipped(h, p, upTo);
      }
      const cad = assertCadence(h, cp); // 30/s: every due slot sent, or merged only after a stall
      // Brawling rounds can end in knockouts within a second or so, so 'playing' covers only part of the window.
      assert.ok(cad.sent > 15, `snapshots were really flowing (${cad.sent})`);
      const events = h.log.filter((x) => x.key.startsWith('E|')).length;
      assert.ok(events > 60, `events were really flowing (${events})`);
    } finally {
      restore();
      await finish(h, ps);
    }
  });
}

test('10 simultaneous events in the tick before every snapshot: nothing lost (8 players)', async () => {
  const h = await boot();
  const ps = await room(h, 8);
  const restore = injectEvents(10);
  try {
    await start(h, ps);
    await sleep(2500);
    const cp = checkpoint(h);
    const upTo = cp.log;
    await sleep(300);
    for (const p of ps) {
      assertComplete(h, p, p.sid, upTo);
      assertNotSkipped(h, p, upTo);
    }
    assert.ok(assertCadence(h, cp).sent > 30);
  } finally {
    restore();
    await finish(h, ps);
  }
});

test('stalled connection: at most one regular snapshot waits, counter matches the real buffer, others unaffected', async () => {
  const h = await boot();
  const ps = await room(h, 4);
  const restore = injectEvents(2);
  const slow = ps[3];
  try {
    await start(h, ps);
    await sleep(1200); // into 'playing'
    const ins = instrument(h, slow);
    ins.hold();
    await sleep(3000);
    const lastBefore = [...slow.got].reverse().find((g) => g.snap)?.snap?.el ?? 0;
    const elAtRelease = [...h.log].reverse().find((x) => x.snap?.ph === 'playing')!.snap!.el;
    const releasedAt = performance.now();
    ins.release();
    await sleep(800);
    ins.stop();
    assert.ok(ins.m.maxWaiting <= 1, `waiting in Engine.IO buffer: ${ins.m.maxWaiting}`);
    assert.equal(ins.m.maxWaiting, 1, 'the stall really queued a snapshot (test is meaningful)');
    assert.ok(ins.m.maxHeld <= 1, `batches in flight: ${ins.m.maxHeld}`);
    assert.equal(ins.m.mismatches, 0, `counter vs real buffer mismatches (of ${ins.m.checks} checks)`);
    assert.equal(ins.m.trackingErrors, 0, 'instrument bookkeeping vs real buffer');
    assert.ok(ins.m.maxDrainListeners <= 1, `drain listeners added: ${ins.m.maxDrainListeners}`);
    const skipped = h.log.filter((x) => x.snap && x.skip.has(slow.sid)).length;
    assert.ok(skipped > 60, `slow player skipped instead of queued (${skipped})`);
    for (const p of ps.slice(0, 3)) {
      assertComplete(h, p, p.sid);
      assertNotSkipped(h, p);
    }
    assertCadence(h);
    // the slow player: everything that wasn't skipped arrives, in order
    assertComplete(h, slow, 'slow');
    const after = slow.got.filter((g) => g.snap && g.at >= releasedAt).map((g) => g.snap!);
    const stale = after.filter((s) => s.el > lastBefore && s.el < elAtRelease - 100);
    assert.ok(stale.length <= 1, `stale snapshots after release: ${stale.length}`);
    const fresh = after.find((s) => s.el >= elAtRelease);
    assert.ok(fresh, 'fresh snapshots resume after release');
    const firstFreshAt = slow.got.find((g) => g.snap === fresh)!.at;
    assert.ok(firstFreshAt - releasedAt < 60, `first fresh snapshot ${Math.round(firstFreshAt - releasedAt)} ms after release`);
    // Once flowing again it is no longer skipped (and assertComplete above shows everything sent arrived).
    assertNotSkipped(h, slow, settledCount(h), firstFreshAt);
  } finally {
    restore();
    await finish(h, ps);
  }
});

test('forced round-end and round-start snapshots on a stalled connection: bounded at MAX_WAITING, counter stays exact', async () => {
  const h = await boot();
  const ps = await room(h, 3);
  const slow = ps[2];
  const ko = (pid: string) => {
    const r = (h.rooms as unknown as { rooms: Map<string, { engine: GameEngine | null }> }).rooms.get(ps[0].code)!;
    const pl = r.engine?.players.get(pid) as unknown as { x: number; y: number } | undefined;
    if (pl) pl.x = 99_999; // out of the arena: knocked out on the next physics step
  };
  try {
    await start(h, ps);
    await sleep(900); // playing
    const ins = instrument(h, slow);
    ins.hold();
    // Three round transitions while the slow player's connection stays stalled.
    for (let round = 0; round < 3; round++) {
      ko(ps[1].pid);
      ko(ps[2].pid); // two out → one left → round ends (forced final snapshot), then forced countdown snapshot
      await sleep(400 + 500 + 400); // results + countdown + some play
    }
    const forcedTotal = h.log.filter((x) => x.snap && (x.snap.ph === 'round_results' || x.snap.ph === 'results')).length;
    const forcedSkippedForSlow = h.log.filter((x) => x.snap && x.skip.has(slow.sid) && (x.snap.ph === 'round_results' || x.snap.ph === 'results')).length;
    ins.release();
    await sleep(800);
    ins.stop();
    assert.ok(forcedTotal >= 3, `round ends happened (${forcedTotal})`);
    assert.ok(ins.m.maxWaiting <= MAX_WAITING, `waiting in Engine.IO buffer: ${ins.m.maxWaiting} (cap ${MAX_WAITING})`);
    assert.equal(ins.m.maxWaiting, MAX_WAITING, 'a forced snapshot really joined a waiting regular one (cap exercised)');
    assert.ok(forcedSkippedForSlow >= 1, 'once at the cap, further forced snapshots are skipped, not queued');
    assert.ok(ins.m.maxHeld <= 1, `batches in flight: ${ins.m.maxHeld}`);
    assert.equal(ins.m.mismatches, 0, `counter vs real buffer mismatches (of ${ins.m.checks} checks)`);
    assert.equal(ins.m.trackingErrors, 0, 'instrument bookkeeping vs real buffer');
    assert.ok(ins.m.maxDrainListeners <= 1);
    // Unstalled players got every forced snapshot and everything else, in order.
    for (const p of ps.slice(0, 2)) assertComplete(h, p, p.sid);
    for (const p of ps.slice(0, 2)) assert.equal(p.got.filter((g) => g.snap?.ph === 'round_results').length, h.log.filter((x) => x.snap?.ph === 'round_results').length);
    // Slow player: the queued ones, then live again with the room.
    assertComplete(h, slow, 'slow');
    assert.equal(h.io.sockets.sockets.get(slow.sid)!.data.snapshotsWaiting ?? 0, 0, 'counter back to 0 after the flush');
    const last = slow.got.at(-1)!;
    assert.ok(performance.now() - last.at < 100, 'slow player receiving live snapshots again');
  } finally {
    await finish(h, ps);
  }
});

test('disconnect while a snapshot waits: no error or leak, others unaffected; reconnect starts clean', async () => {
  const h = await boot();
  const ps = await room(h, 3);
  const errors: unknown[] = [];
  const onErr = (e: unknown) => errors.push(e);
  process.on('uncaughtException', onErr);
  const restore = injectEvents(2);
  try {
    await start(h, ps);
    await sleep(900);
    const slow = ps[2];
    const ins = instrument(h, slow);
    ins.hold();
    await sleep(300);
    assert.equal(ins.sock.data.snapshotsWaiting, 1);
    slow.s.close(); // the phone drops off while its snapshot is still waiting
    await sleep(500);
    ins.stop();
    assert.equal(h.io.sockets.sockets.has(slow.sid), false, 'server dropped the socket');
    assert.equal(h.io.sockets.adapter.rooms.get(ps[0].code)?.has(slow.sid) ?? false, false, 'and removed it from the room');
    for (const p of ps.slice(0, 2)) {
      assertComplete(h, p, p.sid);
      assertNotSkipped(h, p);
    }
    assertCadence(h);
    // Reconnect and reclaim the seat.
    const back = await client(h);
    await new Promise<void>((r) => back.s.emit('room:resume', { code: ps[0].code, playerId: slow.pid, token: slow.token }, (res) => (assert.ok(res.ok, JSON.stringify(res)), r())));
    const t0 = performance.now();
    while (!back.got.some((g) => g.snap) && performance.now() - t0 < 500) await sleep(5);
    assert.ok(back.got.some((g) => g.snap), 'snapshots flow to the reconnected player');
    assert.equal(h.io.sockets.sockets.get(back.sid)!.data.snapshotsWaiting ?? 0, 0, 'new connection starts with nothing waiting');
    back.s.close();
    assert.deepEqual(errors, []);
  } finally {
    process.off('uncaughtException', onErr);
    restore();
    await finish(h, ps);
  }
});

test('transport upgrade (polling → WebSocket) mid-round, with snapshots waiting between polls: nothing lost, counter cleared', async () => {
  const h = await boot();
  const ps = await room(h, 2);
  const restore = injectEvents(2);
  let up: Player | null = null;
  try {
    // A third player on long-polling only for now (upgrade held back until we trigger it).
    up = await client(h, ['polling', 'websocket'], false);
    await new Promise<void>((r) => up!.s.emit('room:join', { code: ps[0].code, name: 'Poll' }, (res) => (assert.ok(res.ok), (up!.pid = res.playerId), r())));
    await start(h, [...ps, up]);
    await sleep(900);
    const ins = instrument(h, up); // no hold: a polling transport is naturally busy between polls
    await sleep(1500);
    assert.equal(up.s.io.engine.transport.name, 'polling');
    const beforeUpgrade = ins.m.maxWaiting;
    let upgradedAt = 0;
    up.s.io.engine.on('upgrade', () => (upgradedAt = performance.now()));
    (up.s.io.engine as unknown as { _probe: (n: string) => void })._probe('websocket');
    await sleep(1500);
    const cp = checkpoint(h);
    const upTo = cp.log;
    await sleep(300);
    ins.stop();
    assert.ok(upgradedAt > 0, 'upgrade happened mid-round');
    assert.equal(up.s.io.engine.transport.name, 'websocket');
    assert.equal(h.io.sockets.sockets.get(up.sid)!.conn.transport.name, 'websocket', 'server side switched too');
    assert.ok(beforeUpgrade >= 1, 'snapshots did wait between polls (test is meaningful)');
    assert.ok(ins.m.maxWaiting <= 1);
    assert.equal(ins.m.mismatches, 0, `counter vs real buffer mismatches (of ${ins.m.checks} checks)`);
    assert.equal(ins.m.trackingErrors, 0, 'instrument bookkeeping vs real buffer');
    for (const p of [...ps, up]) assertComplete(h, p, p.sid, upTo);
    for (const p of ps) assertNotSkipped(h, p, upTo); // the polling player may be skipped between polls (by design)
    assertCadence(h, cp);
    const afterUp = up.got.filter((g) => g.snap && g.at > upgradedAt).length;
    assert.ok(afterUp > 30, `snapshots keep flowing after the upgrade (${afterUp})`);
    assert.equal(h.io.sockets.sockets.get(up.sid)!.data.snapshotsWaiting ?? 0, 0);
  } finally {
    restore();
    up?.s.close();
    await finish(h, ps);
  }
});

test('instrument attached while a snapshot is already waiting (polling), then upgrade: counter always equals the real buffer', async () => {
  const h = await boot();
  const ps = await room(h, 2);
  const restore = injectEvents(2);
  let up: Player | null = null;
  try {
    up = await client(h, ['polling', 'websocket'], false);
    await new Promise<void>((r) => up!.s.emit('room:join', { code: ps[0].code, name: 'Poll' }, (res) => (assert.ok(res.ok), r())));
    await start(h, [...ps, up]);
    await sleep(900);
    const sock = h.io.sockets.sockets.get(up.sid)!;
    // Wait for the moment a snapshot is waiting between polls (the timing behind a past flaky failure).
    const until = performance.now() + 3000;
    while ((sock.data.snapshotsWaiting ?? 0) === 0 && performance.now() < until) await new Promise((r) => setImmediate(r));
    assert.equal(sock.data.snapshotsWaiting, 1, 'caught a waiting snapshot');
    const ins = instrument(h, up);
    assert.equal(ins.m.waiting, 1, 'instrument starts from the real buffer');
    await sleep(800);
    (up.s.io.engine as unknown as { _probe: (n: string) => void })._probe('websocket');
    await sleep(1200);
    ins.stop();
    assert.equal(h.io.sockets.sockets.get(up.sid)!.conn.transport.name, 'websocket');
    assert.equal(ins.m.mismatches, 0, `counter vs real buffer mismatches (of ${ins.m.checks} checks)`);
    assert.equal(ins.m.trackingErrors, 0, 'instrument bookkeeping vs real buffer');
    assert.ok(ins.m.maxWaiting <= 1);
    assert.ok(ins.m.maxDrainListeners <= 1);
    assert.equal(sock.data.snapshotsWaiting ?? 0, 0);
  } finally {
    restore();
    up?.s.close();
    await finish(h, ps);
  }
});

test('race fuzz: random stall/release around tick boundaries never breaks the bound or the counter', async () => {
  const h = await boot();
  const ps = await room(h, 3);
  const restore = injectEvents(2);
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  try {
    await start(h, ps);
    await sleep(900);
    const slow = ps[2];
    const ins = instrument(h, slow);
    const end = performance.now() + 6000;
    let cycles = 0;
    while (performance.now() < end) {
      ins.hold();
      await sleep(rnd() * 80);
      const how = rnd();
      // release from different callback kinds so 'drain' lands before/after/between ticks
      await new Promise<void>((r) => {
        if (how < 0.33) setTimeout(() => (ins.release(), r()), rnd() * 10);
        else if (how < 0.66) setImmediate(() => (ins.release(), r()));
        else process.nextTick(() => (ins.release(), r()));
      });
      await sleep(rnd() * 40);
      cycles++;
    }
    await sleep(300);
    ins.stop();
    assert.ok(cycles > 40, `cycles ${cycles}`);
    assert.ok(ins.m.maxWaiting <= 1, `max waiting ${ins.m.maxWaiting}`);
    assert.ok(ins.m.maxHeld <= 1);
    assert.equal(ins.m.mismatches, 0, `counter vs real buffer mismatches (of ${ins.m.checks} checks)`);
    assert.equal(ins.m.trackingErrors, 0, 'instrument bookkeeping vs real buffer');
    assert.ok(ins.m.maxDrainListeners <= 1);
    assertComplete(h, slow, 'slow');
    for (const p of ps.slice(0, 2)) assertNotSkipped(h, p);
    assertCadence(h);
    const last = slow.got.at(-1)!;
    assert.ok(performance.now() - last.at < 100, 'never left stuck');
  } finally {
    restore();
    await finish(h, ps);
  }
});

/** A hand-built send log + slot record for checking assertCadence() itself. [tick, nowMs, outcome, el?, room?] */
type FakeSlot = [number, number, 'sent' | 'merged' | 'unexplained', number?, string?];
function fakeRecord(spec: FakeSlot[], tweak?: (log: Sent[], slots: Slot[]) => void): Pick<Harness, 'slots' | 'log'> {
  const log: Sent[] = [];
  const slots: Slot[] = [];
  for (const [tick, nowMs, outcome, el, room = 'R1'] of spec) {
    if (outcome === 'sent') {
      const snap = { t: nowMs, ph: 'playing', el } as unknown as Snapshot;
      log.push({ key: `S|playing|${el}|${nowMs}`, snap, skip: new Set(), at: 0 });
    }
    slots.push({ room, tick, nowMs, phase: 'playing', outcome, sentInTick: outcome === 'sent' ? 1 : 0, el, logIndex: outcome === 'sent' ? log.length - 1 : log.length });
  }
  tweak?.(log, slots);
  return { log, slots };
}

test('assertCadence: merged catch-up slots add no elapsed-time interval, yet every lost or extra slot is caught', () => {
  const all = (r: Pick<Harness, 'slots' | 'log'>) => assertCadence(r, checkpoint(r));
  // The reported case: sent at el 100, a merged slot in the same loop pass, next sent at el 133 -> correct.
  assert.deepEqual(all(fakeRecord([[2, 1000, 'sent', 100], [4, 1000, 'merged'], [6, 1008, 'sent', 133]])), { sent: 2, merged: 1 });
  // A long stall: three merged slots in one pass, then normal cadence; and two rooms interleaved.
  assert.deepEqual(
    all(fakeRecord([[2, 1000, 'sent', 33], [2, 1000, 'sent', 33, 'R2'], [4, 1000, 'merged'], [4, 1000, 'merged', undefined, 'R2'], [6, 1000, 'merged'], [8, 1000, 'merged'], [10, 1009, 'sent', 166], [6, 1009, 'sent', 99, 'R2']])),
    { sent: 4, merged: 4 },
  );
  // A new round restarts the tick count.
  assert.deepEqual(all(fakeRecord([[2, 1000, 'sent', 33], [4, 1033, 'sent', 66], [2, 5000, 'sent', 33], [4, 5000, 'merged']])), { sent: 3, merged: 1 });

  const fails = (spec: FakeSlot[], msg: RegExp, tweak?: (log: Sent[], slots: Slot[]) => void) => assert.throws(() => all(fakeRecord(spec, tweak)), msg);
  fails([[2, 1000, 'sent', 33], [4, 1033, 'unexplained'], [6, 1066, 'sent', 99]], /neither sent nor merged/); // snapshot lost
  fails([[2, 1000, 'sent', 33], [6, 1066, 'sent', 99]], /unaccounted for between tick 2 and 6/); // a whole slot vanished
  fails([[2, 1000, 'sent', 33], [4, 1033, 'merged'], [6, 1066, 'sent', 99]], /merged without a snapshot sent in the same loop pass/);
  fails([[2, 1000, 'merged'], [4, 1033, 'sent', 66]], /merged without a snapshot sent/); // nothing to merge into
  fails([[2, 1000, 'sent', 33], [4, 1000, 'sent', 66]], /two snapshots sent in one loop pass/);
  fails([[2, 1000, 'sent', 33], [4, 1033, 'sent', 20]], /game time went backwards/);
  fails([[2, 1000, 'sent', 33]], /more than one snapshot/, (_l, sl) => (sl[0].sentInTick = 2));
  fails([[2, 1000, 'sent', 33], [4, 1033, 'sent', 66]], /isn't that slot's snapshot/, (_l, sl) => (sl[1].logIndex = 0));
});

test('assertCadence: merged/unexplained slots right at the checkpoint are still validated', () => {
  // A due slot that sent nothing records logIndex = log.length. The checkpoint below is taken right
  // after it, so a log-only boundary (logIndex < cp.log) would leave exactly this slot out.
  const lost = fakeRecord([[2, 1000, 'sent', 33], [4, 1033, 'unexplained']]);
  const cp = checkpoint(lost);
  assert.equal(lost.slots[1].logIndex, cp.log, 'the trailing slot sits exactly on the log boundary');
  assert.equal(lost.slots.filter((x) => x.logIndex < cp.log).length, 1, 'a log-only boundary would drop it');
  assert.throws(() => assertCadence(lost, cp), /neither sent nor merged/);
  // A quiet stretch after a drop: every trailing slot shares that same log position.
  const quiet = fakeRecord([[2, 1000, 'sent', 33], [4, 1033, 'unexplained'], [6, 1066, 'unexplained'], [8, 1100, 'unexplained']]);
  assert.throws(() => assertCadence(quiet, checkpoint(quiet)), /3 due snapshot slot\(s\) neither sent nor merged/);
  // A trailing merge in the wrong loop pass is rejected; a genuine trailing merge is counted.
  const badMerge = fakeRecord([[2, 1000, 'sent', 33], [4, 1033, 'merged']]);
  assert.throws(() => assertCadence(badMerge, checkpoint(badMerge)), /merged without a snapshot sent in the same loop pass/);
  const goodMerge = fakeRecord([[2, 1000, 'sent', 33], [4, 1000, 'merged']]);
  assert.deepEqual(assertCadence(goodMerge, checkpoint(goodMerge)), { sent: 1, merged: 1 });
  // Slots recorded after the checkpoint belong to a later checkpoint, not this one.
  const later = fakeRecord([[2, 1000, 'sent', 33]]);
  const early = checkpoint(later);
  later.slots.push({ room: 'R1', tick: 4, nowMs: 1033, phase: 'playing', outcome: 'unexplained', sentInTick: 0, logIndex: later.log.length });
  assert.deepEqual(assertCadence(later, early), { sent: 1, merged: 0 });
  assert.throws(() => assertCadence(later, checkpoint(later)), /neither sent nor merged/);
});

test('periodic server stalls (busy CI): merged catch-up slots are accounted for, real delivery still complete', async () => {
  const h = await boot();
  const ps = await room(h, 8);
  const restore = injectEvents(3);
  const blocker = setInterval(() => {
    const until = performance.now() + 70;
    while (performance.now() < until); // event loop blocked, like a GC pause or CPU throttling
  }, 700);
  try {
    await start(h, ps);
    await sleep(3500);
    const cp = checkpoint(h);
    const upTo = cp.log;
    await sleep(300);
    const cad = assertCadence(h, cp);
    assert.ok(cad.merged > 0, 'the stalls really made the server merge catch-up slots (test is meaningful)');
    assert.ok(cad.sent > 40);
    for (const p of ps) {
      assertComplete(h, p, p.sid, upTo);
      assertNotSkipped(h, p, upTo);
    }
  } finally {
    clearInterval(blocker);
    restore();
    await finish(h, ps);
  }
});

test('server stall (catch-up steps): one snapshot per loop call, no duplicate timestamps', async () => {
  const h = await boot();
  const ps = await room(h, 2);
  try {
    await start(h, ps);
    await sleep(900);
    for (let i = 0; i < 3; i++) {
      const until = performance.now() + 120;
      while (performance.now() < until); // block the event loop like a GC pause or CPU throttle
      await sleep(200);
    }
    const regular = h.log.filter((x) => x.snap && (x.snap.ph === 'playing' || x.snap.ph === 'countdown')).map((x) => x.snap!.t);
    for (let i = 1; i < regular.length; i++) assert.notEqual(regular[i], regular[i - 1], 'two snapshots with one timestamp');
    for (const p of ps) {
      const ts = p.got.filter((g) => g.snap).map((g) => g.snap!.t);
      assert.equal(new Set(ts).size, ts.length, 'no duplicates received');
    }
  } finally {
    await finish(h, ps);
  }
});
