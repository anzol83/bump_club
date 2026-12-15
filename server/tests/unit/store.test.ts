/** Snapshot stores: file (atomic), Upstash REST (against a local fake of the API), config validation. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FileStore, MemoryStore, UpstashStore, createStore } from '../../src/rooms/SessionStore';

test('file store: save then load; missing file → null; corrupt file → null (no crash)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bump-'));
  const file = path.join(dir, 'nested', 'sessions.json');
  const s = new FileStore(file);
  assert.equal(await s.load(), null);
  await s.save({ savedAt: 1, rooms: [{ code: 'ABCDEF' }] });
  assert.deepEqual(await s.load(), { savedAt: 1, rooms: [{ code: 'ABCDEF' }] });
  assert.deepEqual(await readdir(path.dirname(file)), ['sessions.json'], 'temp file renamed away (atomic write)');
  await writeFile(file, '{oops');
  assert.equal(await s.load(), null);
});

test('memory store keeps a copy, not a reference', async () => {
  const s = new MemoryStore();
  const obj = { a: 1 };
  await s.save(obj);
  obj.a = 2;
  assert.deepEqual(await s.load(), { a: 1 });
});

test('upstash store talks the REST protocol (SET with expiry, GET) with a bearer token', async () => {
  const db = new Map<string, string>();
  const calls: unknown[][] = [];
  let auth = '';
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      auth = req.headers.authorization ?? '';
      const cmd = JSON.parse(body) as unknown[];
      calls.push(cmd);
      let result: unknown = null;
      if (cmd[0] === 'SET') {
        db.set(String(cmd[1]), String(cmd[2]));
        result = 'OK';
      } else if (cmd[0] === 'GET') result = db.get(String(cmd[1])) ?? null;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  try {
    const s = new UpstashStore(`http://127.0.0.1:${port}`, 'secret-token');
    assert.equal(await s.load(), null);
    await s.save({ savedAt: 5, rooms: [] });
    assert.deepEqual(await s.load(), { savedAt: 5, rooms: [] });
    assert.equal(auth, 'Bearer secret-token');
    const set = calls.find((c) => c[0] === 'SET')!;
    assert.equal(set[3], 'EX', 'snapshot has an expiry');
  } finally {
    srv.close();
  }
});

test('upstash failures surface as errors without leaking the token', async () => {
  const srv = createServer((_req, res) => {
    res.statusCode = 401;
    res.end('{"error":"WRONGPASS"}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  try {
    const s = new UpstashStore(`http://127.0.0.1:${port}`, 'very-secret');
    await assert.rejects(s.save({}), (e: Error) => /HTTP 401/.test(e.message) && !e.message.includes('very-secret'));
  } finally {
    srv.close();
  }
});

test('config validation: upstash without credentials falls back to memory (and says so)', () => {
  const warn = console.warn;
  const msgs: string[] = [];
  console.warn = (m: string) => msgs.push(m);
  try {
    assert.equal(createStore({ sessionStore: 'upstash', sessionStoreFile: '', upstashUrl: '', upstashToken: '' }).kind, 'memory');
    assert.equal(createStore({ sessionStore: 'upstash', sessionStoreFile: '', upstashUrl: 'http://evil.example.com', upstashToken: 't' }).kind, 'memory', 'non-https remote URL rejected');
    assert.equal(createStore({ sessionStore: 'upstash', sessionStoreFile: '', upstashUrl: 'https://x.upstash.io', upstashToken: 't' }).kind, 'upstash');
    assert.equal(createStore({ sessionStore: 'file', sessionStoreFile: './x.json', upstashUrl: '', upstashToken: '' }).kind, 'file');
    assert.ok(msgs.some((m) => /will NOT survive restarts/.test(m)));
  } finally {
    console.warn = warn;
  }
});

test('the config module reads the timing defaults (5 s results, 5 min reconnect, 20 s host, 2 min AFK)', async () => {
  const { config } = await import('../../src/config');
  assert.equal(config.roundResultsMs, 5000);
  assert.equal(config.reconnectGraceMs, 300_000);
  assert.equal(config.hostHandoffMs, 20_000);
  assert.equal(config.afkAfterMs, 120_000);
  assert.equal(config.countdownMs, 3000, 'pre-round countdown unchanged');
});
