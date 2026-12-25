/**
 * Abuse limits: per-client caps keyed on the real client address, generous to shared networks;
 * abandoned lobbies; idle connections. Mostly over real sockets against the production handlers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClientLimits, clientKey, resolveClient, type ClientLimitConfig } from '../../src/sockets/clientLimits';
import { ack, boot, renderHeaders, sleep } from './socketHarness';
import { Socket as EngineSocket } from 'engine.io-client';

// The production defaults (config.ts).
const LIMITS: ClientLimitConfig = {
  enabled: true,
  clientIpHeader: 'cf-connecting-ip',
  trustProxyHops: 2,
  maxIdleConnections: 20,
  maxConnections: 100,
  maxRoomsHeld: 10,
  maxCreatesPerMinute: 6,
};

// ------------------------------------------------------------ the client address

test("client address on Render: Cloudflare's CF-Connecting-IP, the edge-written header", () => {
  const r = resolveClient(renderHeaders('203.0.113.7'), '10.21.157.68', 2, 'cf-connecting-ip');
  assert.deepEqual(r, { key: '203.0.113.7', via: 'header', forwardedAgrees: true });
  // Render keeps whatever X-Forwarded-For the client sent and appends to it; the header is unaffected.
  const spoof = resolveClient(
    { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '1.2.3.4, 203.0.113.7, 162.158.0.1' },
    '10.21.157.68', 2, 'cf-connecting-ip',
  );
  assert.equal(spoof.key, '203.0.113.7');
  assert.equal(spoof.forwardedAgrees, true);
  // Header names are matched case-insensitively (Node lower-cases incoming headers).
  assert.equal(clientKey(renderHeaders('203.0.113.7'), '', 2, 'CF-Connecting-IP'), '203.0.113.7');
  // A garbage value is ignored, not used as a key.
  const bad = resolveClient({ 'cf-connecting-ip': 'not-an-ip', 'x-forwarded-for': '203.0.113.7, 162.158.0.1' }, '', 2, 'cf-connecting-ip');
  assert.deepEqual(bad, { key: '203.0.113.7', via: 'forwarded', forwardedAgrees: null });
  // Disagreement between the two is flagged for the metrics.
  assert.equal(resolveClient({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1, 162.158.0.1' }, '', 2, 'cf-connecting-ip').forwardedAgrees, false);
});

test('client address from X-Forwarded-For: the hops-th entry from the right, never a proxy', () => {
  // Render's chain "client, Cloudflare edge" with 2 trusted hops: the client, not the edge address.
  assert.equal(clientKey({ 'x-forwarded-for': '203.0.113.7, 162.158.0.1' }, '10.21.157.68', 2), '203.0.113.7');
  // Entries the client wrote itself sit further left and are ignored.
  assert.equal(clientKey({ 'x-forwarded-for': '1.2.3.4, 9.9.9.9, 203.0.113.7, 162.158.0.1' }, '10.21.157.68', 2), '203.0.113.7');
  assert.equal(clientKey({ 'x-forwarded-for': '1.2.3.4, 203.0.113.7' }, '10.0.0.1', 1), '203.0.113.7', 'one trusted proxy');
  // Shorter chain than configured: its left-most entry, never the shared proxy socket address.
  assert.deepEqual(resolveClient({ 'x-forwarded-for': '203.0.113.7' }, '10.21.157.68', 2), { key: '203.0.113.7', via: 'forwarded-short', forwardedAgrees: null });
  assert.deepEqual(resolveClient({}, '::ffff:192.0.2.9', 2), { key: '192.0.2.9', via: 'socket', forwardedAgrees: null }, 'no proxy: the socket address');
  assert.equal(clientKey({ 'x-forwarded-for': '203.0.113.7' }, '10.0.0.1', 0), '10.0.0.1', 'no trusted proxy: header ignored');
  // With no edge header configured, a client-sent CF-Connecting-IP means nothing.
  assert.equal(clientKey({ 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '203.0.113.7' }, '', 1, ''), '203.0.113.7');
});

test('client address: IPv6 grouped by /64 (one household or phone owns a whole /64)', () => {
  const a = clientKey({ 'x-forwarded-for': '2001:db8:abcd:12:1111:2222:3333:4444' }, '', 1);
  const b = clientKey({ 'x-forwarded-for': '2001:db8:abcd:12::99' }, '', 1);
  const c = clientKey({ 'x-forwarded-for': '2001:db8:abcd:13::99' }, '', 1);
  assert.equal(a, '2001:db8:abcd:12::/64');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(clientKey({ 'x-forwarded-for': '2001:db8::1' }, '', 1), '2001:db8:0:0::/64');
});

// ------------------------------------------------------------ the limits themselves

test('room creations: 6 a minute per address, a sliding window', () => {
  const l = new ClientLimits(LIMITS);
  const t0 = 1_000_000;
  for (let i = 0; i < 6; i++) {
    assert.equal(l.refuseCreate('A', 0, t0 + i * 1000), null);
    l.recordCreate('A', t0 + i * 1000);
  }
  assert.match(l.refuseCreate('A', 0, t0 + 6000) ?? '', /try again in a minute/);
  assert.equal(l.refuseCreate('B', 0, t0 + 6000), null, 'another address is unaffected');
  assert.equal(l.refuseCreate('A', 0, t0 + 60_001), null, 'the oldest creation has left the window');
});

test('rooms held: 10 per address', () => {
  const l = new ClientLimits(LIMITS);
  assert.equal(l.refuseCreate('A', 9), null);
  assert.match(l.refuseCreate('A', 10) ?? '', /Too many rooms open/);
});

test('switched off (CLIENT_LIMITS=off): nothing is refused', () => {
  const l = new ClientLimits({ ...LIMITS, enabled: false });
  assert.equal(l.refuseCreate('A', 10_000), null);
  assert.equal(l.refuseConnection('A'), null);
});

// ------------------------------------------------------------ over real sockets

test('the audit attack: one address can no longer take every room slot', async () => {
  // Before: 500 rooms in 0.46 s and real players got "Server is busy" for 5 minutes.
  const h = await boot({ maxRooms: 500, handlers: { clientLimits: new ClientLimits(LIMITS) } });
  try {
    let created = 0;
    const errors = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const s = await h.client({ ip: '198.51.100.66' });
      const r = await ack(s, 'room:create', { name: `x${i}` });
      if (r.ok) created++;
      else errors.add(r.error);
      s.close(); // walk away
    }
    assert.equal(created, 6, 'six a minute');
    assert.ok([...errors].some((e) => /try again in a minute/.test(e)));
    const real = await h.client({ ip: '203.0.113.10' });
    const r = await ack(real, 'room:create', { name: 'RealPlayer' });
    assert.equal(r.ok, true, 'a real player elsewhere can still create a room');
  } finally {
    await h.close();
  }
});

test('rooms held: an address with 10 open rooms must close one first', async () => {
  const h = await boot({ maxRooms: 500, handlers: { clientLimits: new ClientLimits({ ...LIMITS, maxCreatesPerMinute: 100 }) } });
  try {
    const hosts = [];
    for (let i = 0; i < 10; i++) {
      const s = await h.client({ ip: '198.51.100.70' });
      assert.equal((await ack(s, 'room:create', { name: `h${i}` })).ok, true);
      hosts.push(s);
    }
    const extra = await h.client({ ip: '198.51.100.70' });
    const refused = await ack(extra, 'room:create', { name: 'h10' });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /Too many rooms open/);
    hosts[0].emit('room:leave'); // the room empties and is deleted
    await sleep(100);
    assert.equal((await ack(extra, 'room:create', { name: 'h10' })).ok, true);
  } finally {
    await h.close();
  }
});

test('shared network (one address): 40 players in rooms are fine; only idle connections are capped', async () => {
  const h = await boot({ maxRooms: 500, handlers: { clientLimits: new ClientLimits(LIMITS) } });
  try {
    const ip = '192.0.2.50'; // a university behind one public address
    let playing = 0;
    for (let r = 0; r < 5; r++) {
      const host = await h.client({ ip });
      const c = await ack(host, 'room:create', { name: `Host${r}` });
      assert.equal(c.ok, true);
      playing++;
      for (let k = 1; k < 8; k++) {
        const p = await h.client({ ip });
        assert.equal((await ack(p, 'room:join', { code: c.room.code, name: `P${r}x${k}` })).ok, true);
        playing++;
      }
    }
    assert.equal(playing, 40, '40 players from one address, all in rooms');
    // Idle connections (people still on the home page) from that same address: 20 allowed.
    let idleOk = 0;
    let refused = '';
    for (let i = 0; i < 22; i++) {
      try {
        await h.client({ ip });
        idleOk++;
      } catch (e) {
        refused = (e as Error).message;
      }
    }
    assert.equal(idleOk, 20);
    assert.match(refused, /Too many connections from your network/);
    // Another address is unaffected.
    await h.client({ ip: '203.0.113.99' });
  } finally {
    await h.close();
  }
});

test('idle connection limit frees up as people join rooms', async () => {
  const h = await boot({ handlers: { clientLimits: new ClientLimits({ ...LIMITS, maxIdleConnections: 3 }) } });
  try {
    const ip = '192.0.2.60';
    const a = await h.client({ ip });
    const b = await h.client({ ip });
    const c = await h.client({ ip });
    await assert.rejects(h.client({ ip }), /Too many connections/);
    const room = await ack(a, 'room:create', { name: 'A' });
    await ack(b, 'room:join', { code: room.room.code, name: 'B' });
    await h.client({ ip }); // two of the three are now in a room
    void c;
  } finally {
    await h.close();
  }
});

test('idle timeout: a connection in no room is closed; one in a room is not', async () => {
  const h = await boot({ handlers: { idleSocketMs: 300 } });
  try {
    const idle = await h.client();
    const playing = await h.client();
    await ack(playing, 'room:create', { name: 'P' });
    const reason = new Promise<string>((r) => idle.on('disconnect', r));
    let playingDropped = false;
    playing.on('disconnect', () => (playingDropped = true));
    assert.equal(await Promise.race([reason, sleep(2000).then(() => 'still connected')]), 'io server disconnect');
    await sleep(500);
    assert.equal(playingDropped, false);
    // Leaving the room starts the idle clock again.
    playing.emit('room:leave');
    const again = await Promise.race([new Promise<string>((r) => playing.on('disconnect', r)), sleep(2000).then(() => 'still connected')]);
    assert.equal(again, 'io server disconnect');
  } finally {
    await h.close();
  }
});

test('abandoned lobby over sockets: everyone gone → room removed after the timeout; the seat link then fails cleanly', async () => {
  const h = await boot({ timings: { abandonedLobbyMs: 300 } });
  try {
    const a = await h.client();
    const c = await ack(a, 'room:create', { name: 'Ann' });
    a.close();
    await sleep(150);
    assert.ok(h.rooms.get(c.room.code), 'still there before the timeout');
    await sleep(300);
    assert.equal(h.rooms.get(c.room.code), undefined, 'removed after it');
    const back = await h.client();
    const r = await ack(back, 'room:resume', { code: c.room.code, playerId: c.playerId, token: c.token });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'Room not found');
  } finally {
    await h.close();
  }
});

test('abandoned lobby: coming back before the timeout keeps the room', async () => {
  const h = await boot({ timings: { abandonedLobbyMs: 400 } });
  try {
    const a = await h.client();
    const c = await ack(a, 'room:create', { name: 'Ann' });
    a.close();
    await sleep(200);
    const back = await h.client();
    assert.equal((await ack(back, 'room:resume', { code: c.room.code, playerId: c.playerId, token: c.token })).ok, true);
    await sleep(500);
    assert.ok(h.rooms.get(c.room.code), 'kept: the deletion was cancelled');
  } finally {
    await h.close();
  }
});

test('abandoned lobby after a restart: a restored lobby nobody comes back to is removed too', async () => {
  const { MemoryStore } = await import('../../src/rooms/SessionStore');
  const { RoomManager } = await import('../../src/rooms/RoomManager');
  const store = new MemoryStore();
  const h = await boot();
  try {
    const a = await h.client();
    const c = await ack(a, 'room:create', { name: 'Ann' });
    await store.save({ savedAt: Date.now(), rooms: [h.rooms.get(c.room.code)!.toJSON()] }); // as persistNow() does
    // "Restart": a fresh manager restores from the store; nobody is connected.
    const fresh = new RoomManager(h.io, 2, 50, { ...(await import('./socketHarness')).TEST_TIMINGS, abandonedLobbyMs: 200 }, store);
    assert.equal(await fresh.restore(), 1);
    assert.ok(fresh.get(c.room.code));
    await sleep(300);
    assert.equal(fresh.get(c.room.code), undefined, 'removed after the abandoned-lobby timeout');
    fresh.stop();
  } finally {
    await h.close();
  }
});

// ------------------------------------------------------------ raw connections that never join

/** Open a bare Engine.IO connection (what an attacker can do without ever sending Socket.IO's connect). */
function rawConnection(url: string, ip: string): Promise<{ s: EngineSocket; open: boolean }> {
  return new Promise((resolve) => {
    const s = new EngineSocket(url, { path: '/socket.io/', transports: ['websocket'], extraHeaders: renderHeaders(ip) });
    s.once('open', () => resolve({ s, open: true }));
    s.once('error', () => resolve({ s, open: false }));
  });
}

test('raw connections that never join count toward the per-client ceiling', async () => {
  const limits = new ClientLimits({ ...LIMITS, maxConnections: 5 });
  const h = await boot({ handlers: { clientLimits: limits } });
  const opened: EngineSocket[] = [];
  try {
    // A burst of 12 simultaneous handshakes from one address: only 5 get through.
    const burst = await Promise.all(Array.from({ length: 12 }, () => rawConnection(h.url, '203.0.113.50')));
    burst.forEach((r) => r.open && opened.push(r.s));
    assert.equal(burst.filter((r) => r.open).length, 5);
    assert.equal(limits.stats().maxRawFromOne, 5);
    // A real player on another network is unaffected and plays normally.
    const other = await h.client({ ip: '198.51.100.20' });
    assert.equal((await ack<{ ok: boolean }>(other, 'room:create', { name: 'Real' })).ok, true);
    // …and a full Socket.IO client from the flooding address is refused too.
    await assert.rejects(h.client({ ip: '203.0.113.50' }));
    // Closing one frees a slot.
    opened.pop()!.close();
    await sleep(100);
    const again = await rawConnection(h.url, '203.0.113.50');
    assert.equal(again.open, true);
    opened.push(again.s);
  } finally {
    opened.forEach((s) => s.close());
    await h.close();
  }
});

test('raw-connection ceiling: a handshake that never completes releases its slot', () => {
  const l = new ClientLimits({ ...LIMITS, maxConnections: 2 });
  assert.equal(l.admitEngine('A'), null);
  assert.equal(l.admitEngine('A'), null);
  assert.notEqual(l.admitEngine('A'), null, 'two reserved');
  l.engineAbandoned('A');
  assert.equal(l.admitEngine('A'), null, 'slot back');
  l.engineOpened('A');
  l.engineClosed('A');
  assert.equal(l.stats().rawConnections, 0);
  const off = new ClientLimits({ ...LIMITS, enabled: false, maxConnections: 0 });
  assert.equal(off.admitEngine('A'), null, 'off switch');
});
