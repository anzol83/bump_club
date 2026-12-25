/**
 * Crash isolation: an error in one room or one request no longer stops the whole server.
 * Errors are injected into the real code paths (monkeypatched for the test).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { io as connect } from 'socket.io-client';
import { errorCount } from '../../src/errors';
import { Room } from '../../src/rooms/Room';
import { ack, boot, sleep } from './socketHarness';

const quiet = <T>(fn: () => Promise<T>): Promise<T> => {
  const orig = console.error;
  console.error = () => {}; // the injected errors are expected; keep the test output readable
  return fn().finally(() => (console.error = orig));
};

async function twoPlayingRooms(h: Awaited<ReturnType<typeof boot>>) {
  const make = async (tag: string) => {
    const a = await h.client();
    const b = await h.client();
    const c = await ack(a, 'room:create', { name: `${tag}1` });
    await ack(b, 'room:join', { code: c.room.code, name: `${tag}2` });
    await sleep(550);
    assert.equal((await ack(a, 'lobby:start', { force: true })).ok, true);
    return { a, b, code: c.room.code as string };
  };
  return [await make('A'), await make('B')];
}

test('a room that throws while ticking is closed and its players told; every other room keeps playing', () =>
  quiet(async () => {
    const h = await boot({ timings: { countdownMs: 300 } });
    try {
      const [bad, good] = await twoPlayingRooms(h);
      await sleep(500);
      const kicked = new Promise<string>((r) => bad.a.on('room:kicked', r));
      const errorsBefore = errorCount();
      h.rooms.get(bad.code)!.tick = () => {
        throw new Error('injected tick failure');
      };
      assert.match(await kicked, /server error/);
      assert.equal(h.rooms.get(bad.code), undefined, 'the failing room is gone');
      assert.equal(errorCount(), errorsBefore + 1, 'reported once, not 60 times a second');
      // The other room is unaffected: still playing, snapshots still flowing.
      let snaps = 0;
      good.a.on('game:snapshot', () => snaps++);
      await sleep(500);
      assert.ok(h.rooms.get(good.code), 'other room still there');
      assert.ok(snaps >= 10, `other room still sending snapshots (${snaps} in 0.5 s)`);
    } finally {
      await h.close();
    }
  }));

test('a failing AFK check or sweep closes only that room', () =>
  quiet(async () => {
    const h = await boot();
    try {
      const a = await h.client();
      const b = await h.client();
      const ra = await ack(a, 'room:create', { name: 'A' });
      const rb = await ack(b, 'room:create', { name: 'B' });
      h.rooms.get(ra.room.code)!.checkAfk = () => {
        throw new Error('injected AFK failure');
      };
      const kicked = new Promise<string>((r) => a.on('room:kicked', r));
      assert.match(await Promise.race([kicked, sleep(3000).then(() => 'no kick')]), /server error/);
      assert.ok(h.rooms.get(rb.room.code), 'the other room is untouched');
    } finally {
      await h.close();
    }
  }));

test('a request whose handler throws gets an answer; the connection and server carry on', () =>
  quiet(async () => {
    const h = await boot();
    const orig = Room.prototype.configure;
    try {
      const a = await h.client();
      const other = await h.client();
      await ack(a, 'room:create', { name: 'Host' });
      Room.prototype.configure = () => {
        throw new Error('injected handler failure');
      };
      const before = errorCount();
      const res = await ack(a, 'session:configure', { rounds: 20 });
      assert.deepEqual(res, { ok: false, error: 'Something went wrong — please try again' });
      assert.equal(errorCount(), before + 1);
      Room.prototype.configure = orig;
      assert.deepEqual(await ack(a, 'session:configure', { rounds: 20 }), { ok: true }, 'same connection works afterwards');
      assert.equal((await ack(other, 'room:create', { name: 'Other' })).ok, true, 'other players unaffected');
    } finally {
      Room.prototype.configure = orig;
      await h.close();
    }
  }));

test('an error nothing caught: the server logs it, saves sessions, exits with an error (the host restarts it)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bump-crash-'));
  const file = path.join(dir, 'sessions.json');
  const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const port = 4900 + Math.floor(Math.random() * 90);
  const child = spawn(process.execPath, ['--require', './tests/unit/fixtures/throw-later.cjs', '--import', 'tsx', 'src/index.ts'], {
    cwd: serverDir,
    env: { ...process.env, PORT: String(port), CLIENT_URL: 'http://localhost:5173', SESSION_STORE: 'file', SESSION_STORE_FILE: file, THROW_AFTER_MS: '2500' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  await new Promise<void>((r) => child.stdout.on('data', (d) => String(d).includes('listening') && r()));
  // A player makes a room so there is something to save.
  const s = connect(`http://127.0.0.1:${port}`, { transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: { origin: 'http://localhost:5173' } });
  await new Promise<void>((r) => s.on('connect', () => r()));
  const c = await ack(s, 'room:create', { name: 'Saved' });
  const code: number | null = await new Promise((r) => child.on('exit', (code) => r(code)));
  s.close();
  assert.equal(code, 1, 'exits with an error code so the host restarts it');
  assert.match(out, /error in process \(uncaught exception\): Error: injected uncaught error/);
  assert.match(out, /saving sessions and shutting down/);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.ok(saved.rooms.some((r: { code: string }) => r.code === c.room.code), 'the room was saved before exiting');
});
