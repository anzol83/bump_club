/**
 * Input while the connection is down is never queued (a flushed backlog trips the server's rate
 * limit and gets the socket dropped), and the current input reaches the server right after
 * reconnecting. While connected, input is sent exactly as before.
 */
import './fakeBrowser';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { InputController } = await import('../src/game/InputController');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const sent: Array<[string, unknown]> = [];
const socket = { connected: true, emit: (ev: string, payload?: unknown) => void sent.push([ev, payload]) };
const key = (type: 'keydown' | 'keyup', code: string) => {
  const e = Object.assign(new Event(type), { code, key: code, repeat: false, metaKey: false, ctrlKey: false, altKey: false });
  window.dispatchEvent(e);
};
const inputs = () => sent.filter(([ev]) => ev === 'game:input').map(([, p]) => p as { x: number; y: number });

let dashes = 0;
const ctl = new InputController(socket as never, () => void dashes++);

test('connected: key changes are sent at once, the held key is re-sent by the heartbeat', async () => {
  sent.length = 0;
  key('keydown', 'KeyD');
  assert.deepEqual(inputs().at(-1), { x: 1, y: 0 });
  await sleep(300);
  assert.ok(inputs().length >= 2, 'heartbeat re-sent the held input');
  key('keyup', 'KeyD');
  await sleep(50);
  assert.deepEqual(inputs().at(-1), { x: 0, y: 0 });
  key('keydown', 'Space');
  key('keyup', 'Space');
  assert.equal(sent.filter(([ev]) => ev === 'game:dash').length, 1);
});

test('offline: nothing is emitted (so nothing can be queued), however much the player steers', async () => {
  socket.connected = false;
  sent.length = 0;
  for (let i = 0; i < 20; i++) {
    key('keydown', i % 2 ? 'KeyW' : 'KeyA');
    await sleep(20);
    key('keyup', i % 2 ? 'KeyW' : 'KeyA');
  }
  key('keydown', 'KeyS'); // still holding "down" when the connection returns
  key('keydown', 'Space');
  key('keyup', 'Space');
  await sleep(600);
  assert.equal(sent.length, 0);
  assert.ok(dashes >= 2, 'local dash feedback still runs');
});

test('back online: the current input reaches the server within one heartbeat', async () => {
  socket.connected = true;
  await sleep(300);
  assert.deepEqual(inputs()[0], { x: 0, y: 1 }, 'held "down" delivered after reconnect');
  key('keyup', 'KeyS');
  await sleep(50);
  assert.deepEqual(inputs().at(-1), { x: 0, y: 0 });
});

test('released while offline: the stop reaches the server after reconnecting', async () => {
  key('keydown', 'KeyA');
  await sleep(50);
  assert.deepEqual(inputs().at(-1), { x: -1, y: 0 });
  socket.connected = false;
  key('keyup', 'KeyA');
  await sleep(100);
  sent.length = 0;
  socket.connected = true;
  await sleep(300);
  assert.deepEqual(inputs()[0], { x: 0, y: 0 }, 'the player stops instead of drifting');
  sent.length = 0;
  await sleep(600);
  assert.equal(inputs().length, 0, 'and nothing more is sent while idle');
  ctl.dispose();
});
