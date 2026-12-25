/** Server metrics: interval counts, event-loop/CPU figures, the log line and /health details auth. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ServerMetrics, counters, detailsAllowed } from '../../src/metrics';
import { ClientLimits } from '../../src/sockets/clientLimits';
import { ack, boot, sleep } from './socketHarness';

const src = {
  rooms: () => ({ total: 1, byPhase: { lobby: 1 }, members: 2, connected: 1, inRound: 0 }),
  sockets: () => 3,
  clients: () => ({ clients: 2, maxConnectionsFromOne: 2 }),
};

test('a sample reports counts for its own interval only', () => {
  const m = new ServerMetrics(src);
  counters.gameplayDrops += 5;
  counters.refusedCreates += 2;
  const a = m.sample();
  assert.equal(a.counts.gameplayDrops, 5);
  assert.equal(a.counts.refusedCreates, 2);
  counters.gameplayDrops += 1;
  const b = m.sample();
  assert.equal(b.counts.gameplayDrops, 1);
  assert.equal(b.counts.refusedCreates, 0);
  assert.deepEqual(b.rooms, src.rooms());
  assert.equal(b.sockets, 3);
  assert.equal(m.latest, b);
});

test('event-loop delay and CPU reflect a blocked loop', async () => {
  const m = new ServerMetrics(src);
  m.sample();
  await new Promise((r) => setTimeout(r, 50));
  const end = Date.now() + 120;
  while (Date.now() < end); // block the loop for 120 ms
  await new Promise((r) => setTimeout(r, 30));
  const s = m.sample();
  assert.ok(s.eventLoopMs.max >= 100, `max ${s.eventLoopMs.max}`);
  assert.ok(s.cpuPct > 30, `cpu ${s.cpuPct}`);
  assert.ok(s.memoryMB.rss > 0 && s.memoryMB.heap > 0);
});

test('an idle event loop reads near 0 ms, not the 10 ms sampling interval', async () => {
  const m = new ServerMetrics(src);
  m.sample();
  await new Promise((r) => setTimeout(r, 400));
  const s = m.sample();
  assert.ok(s.eventLoopMs.p50 < 3, `p50 ${s.eventLoopMs.p50}`);
});

test('logs one parseable [metrics] line per interval; 0 = off', async () => {
  const lines: string[] = [];
  const m = new ServerMetrics(src);
  const stop = m.startLogging(40, (l) => lines.push(l));
  await new Promise((r) => setTimeout(r, 130));
  stop();
  const n = lines.length;
  assert.ok(n >= 2 && n <= 4, `lines ${n}`);
  const parsed = JSON.parse(lines[0].replace(/^\[metrics\] /, ''));
  assert.equal(parsed.sockets, 3);
  assert.ok('eventLoopMs' in parsed && 'counts' in parsed);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(lines.length, n, 'stopped');
  const off: string[] = [];
  m.startLogging(0, (l) => off.push(l))();
  assert.equal(off.length, 0);
});

test('/health details need the exact bearer token', () => {
  assert.equal(detailsAllowed('Bearer s3cret-token', ''), false, 'no token configured → never');
  assert.equal(detailsAllowed(undefined, 's3cret-token'), false);
  assert.equal(detailsAllowed('s3cret-token', 's3cret-token'), false, 'scheme required');
  assert.equal(detailsAllowed('Bearer s3cret-toke', 's3cret-token'), false);
  assert.equal(detailsAllowed('Bearer s3cret-tokenX', 's3cret-token'), false);
  assert.equal(detailsAllowed('Bearer s3cret-token', 's3cret-token'), true);
});

test('counters move with real traffic: refusals, drops, snapshot deliveries', async () => {
  const before = { ...counters };
  const limits = new ClientLimits({
    enabled: true, clientIpHeader: 'cf-connecting-ip', trustProxyHops: 2, maxIdleConnections: 20, maxConnections: 100, maxRoomsHeld: 10, maxCreatesPerMinute: 1,
  });
  const h = await boot({ handlers: { clientLimits: limits } });
  try {
    const a = await h.client({ ip: '203.0.113.9' });
    assert.equal((await ack<{ ok: boolean }>(a, 'room:create', { name: 'A' })).ok, true);
    assert.equal((await ack<{ ok: boolean }>(a, 'room:create', { name: 'A2' })).ok, false);
    assert.equal(counters.refusedCreates - before.refusedCreates, 1);
    for (let i = 0; i < 60; i++) a.emit('net:ping', () => {}); // ping bucket: 5 burst, then dropped
    await sleep(200);
    assert.ok(counters.gameplayDrops - before.gameplayDrops >= 50, `drops ${counters.gameplayDrops - before.gameplayDrops}`);
    assert.equal(counters.floodDisconnects - before.floodDisconnects, 0, 'gameplay over-limit never disconnects');
    assert.equal(a.connected, true);
  } finally {
    await h.close();
  }
});

test('snapshot deliveries are counted during a round', async () => {
  const before = counters.snapshotDeliveries;
  const h = await boot();
  try {
    const a = await h.client();
    const b = await h.client();
    const created = await ack<{ ok: boolean; room: { code: string } }>(a, 'room:create', { name: 'A' });
    await ack(b, 'room:join', { code: created.room.code, name: 'B' });
    await ack(a, 'lobby:start', { force: true });
    await sleep(900); // 300 ms countdown, then ~30 snapshots/s to each of 2 players
    const n = counters.snapshotDeliveries - before;
    assert.ok(n >= 20, `deliveries ${n}`);
  } finally {
    await h.close();
  }
});

test('metrics show where client addresses came from (to check the proxy settings in production)', async () => {
  const before = { ...counters.clientIp };
  const mismatchBefore = counters.clientIpHeaderMismatch;
  const limits = new ClientLimits({
    enabled: true, clientIpHeader: 'cf-connecting-ip', trustProxyHops: 2, maxIdleConnections: 20, maxConnections: 100, maxRoomsHeld: 10, maxCreatesPerMinute: 6,
  });
  const h = await boot({ handlers: { clientLimits: limits } });
  try {
    await h.client({ ip: '203.0.113.1' }); // as Render delivers it
    await h.client({ headers: { 'x-forwarded-for': '203.0.113.2, 162.158.0.1' } }); // no edge header
    await h.client({ headers: { 'x-forwarded-for': '203.0.113.3' } }); // shorter chain than configured
    await h.client(); // no proxy at all
    await h.client({ headers: { 'cf-connecting-ip': '203.0.113.4', 'x-forwarded-for': '198.51.100.9, 162.158.0.1' } });
    const d = (k: keyof typeof before) => counters.clientIp[k] - before[k];
    assert.deepEqual([d('header'), d('forwarded'), d('forwarded-short'), d('socket')], [2, 1, 1, 1]);
    assert.equal(counters.clientIpHeaderMismatch - mismatchBefore, 1);
    assert.equal(limits.stats().clients, 5);
  } finally {
    await h.close();
  }
});
