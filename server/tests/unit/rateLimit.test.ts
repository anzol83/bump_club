/**
 * Rate limits: a player mashing dash (or any gameplay key) is never disconnected for it, while a
 * real flood still gets the connection dropped. Over real sockets against the production handlers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StrikeCounter, TokenBucket } from '../../src/sockets/rateLimit';
import { MAX_STRIKES } from '../../src/sockets/socketHandlers';
import { ack, boot, sleep } from './socketHarness';

test('strikes drain over time; only sustained abuse adds up', async () => {
  const s = new StrikeCounter(10); // 10 a second for a quick test
  for (let i = 0; i < 5; i++) s.add();
  await sleep(600); // 6 drained
  assert.ok(s.add() <= 1.01, 'back near zero after a pause');
  let v = 0;
  for (let i = 0; i < 300; i++) v = s.add(); // a burst far faster than the drain
  assert.ok(v > 250);
});

test('token bucket unchanged: burst then refill', async () => {
  const b = new TokenBucket(4, 3);
  for (let i = 0; i < 4; i++) assert.equal(b.take(), true);
  assert.equal(b.take(), false);
  await sleep(400); // ~1.2 tokens
  assert.equal(b.take(), true);
});

async function liveRound(h: Awaited<ReturnType<typeof boot>>) {
  const a = await h.client();
  const b = await h.client();
  const created = await ack(a, 'room:create', { name: 'Masher' });
  await ack(b, 'room:join', { code: created.room.code, name: 'Other' });
  await sleep(550); // action bucket
  const started = await ack(a, 'lobby:start', { force: true });
  assert.equal(started.ok, true, JSON.stringify(started));
  await sleep(400); // countdown 300 ms
  return { a, b, code: created.room.code as string };
}

test('mashing dash at 25 taps a second for 12 s: never disconnected, still in the room', async () => {
  // Before: every refused dash was a strike that never drained; 200 strikes dropped the connection
  // (measured: 50 s at 7 taps/s). 25 taps/s overflows the dash limit by ~22/s, so the old code
  // dropped the player after about 9 s.
  const h = await boot({ timings: { countdownMs: 300 } });
  try {
    const { a } = await liveRound(h);
    let reason = '';
    a.on('disconnect', (r) => (reason = r));
    const end = Date.now() + 12_000;
    let taps = 0;
    while (Date.now() < end) {
      a.emit('game:dash');
      taps++;
      await sleep(40);
    }
    await sleep(200);
    assert.equal(reason, '', `disconnected: ${reason}`);
    assert.equal(a.connected, true);
    assert.ok(taps > 250);
    const ping = await new Promise<number>((r) => a.timeout(2000).emit('net:ping', (_e: unknown, t: number) => r(t)));
    assert.ok(ping > 0, 'connection still answers');
  } finally {
    await h.close();
  }
});

test('mashing every gameplay message at once (movement, dash, taps, pings) stays connected', async () => {
  const h = await boot({ timings: { countdownMs: 300 } });
  try {
    const { a } = await liveRound(h);
    let reason = '';
    a.on('disconnect', (r) => (reason = r));
    const end = Date.now() + 6000;
    while (Date.now() < end) {
      // ~60 messages a second, all over their own limits except movement
      a.emit('game:input', { x: Math.random() * 2 - 1, y: 0 });
      a.emit('game:dash');
      if (Math.random() < 0.3) a.emit('player:active');
      await sleep(33);
    }
    await sleep(200);
    assert.equal(reason, '');
  } finally {
    await h.close();
  }
});

test('a real flood still gets the connection dropped', async () => {
  const h = await boot();
  try {
    const a = await h.client();
    const reason = new Promise<string>((r) => a.on('disconnect', r));
    const t0 = Date.now();
    // Thousands of messages a second: far beyond any person or honest client.
    const flood = setInterval(() => {
      for (let i = 0; i < 100; i++) a.emit('game:input', { x: 1, y: 0 });
    }, 10);
    const r = await Promise.race([reason, sleep(15_000).then(() => 'still connected')]);
    clearInterval(flood);
    assert.equal(r, 'io server disconnect');
    assert.ok(Date.now() - t0 < 15_000);
    assert.equal(MAX_STRIKES, 200);
  } finally {
    await h.close();
  }
});

test('spamming room actions still earns strikes (unchanged), but slower spam drains away', async () => {
  const h = await boot();
  try {
    const a = await h.client();
    let reason = '';
    a.on('disconnect', (r) => (reason = r));
    // 5 ready toggles a second for 8 s: ~3/s over the action limit (burst 8, 2/s), so ~3 strikes/s
    // against a 1/s drain: about 16 strikes after 8 s, far below 200.
    const end = Date.now() + 8000;
    while (Date.now() < end) {
      a.emit('lobby:ready', true);
      await sleep(200);
    }
    assert.equal(reason, '');
  } finally {
    await h.close();
  }
});
