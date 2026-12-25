/** The wire protocol is kept in two files (server and client). They must never drift apart. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

test('server and client protocol.ts are identical', () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
  const server = read('../../src/types/protocol.ts');
  const client = read('../../../client/src/types/protocol.ts');
  assert.ok(server.length > 1000, 'read the real file');
  assert.equal(client, server, 'client/src/types/protocol.ts differs from server/src/types/protocol.ts: copy one over the other');
});
