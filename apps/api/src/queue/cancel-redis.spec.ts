import assert from 'node:assert/strict';
import test from 'node:test';
import { cancelKey, setCancelFlag } from './queue.constants.ts';

test('setCancelFlag round-trips on live redis when REDIS_URL is set', async (t) => {
  const url = process.env.REDIS_URL;
  if (!url) {
    t.skip('REDIS_URL tidak diset; lewati smoke ioredis');
    return;
  }
  const { default: Redis } = await import('ioredis');
  const client = new Redis(url, { maxRetriesPerRequest: 1, connectTimeout: 2_000 });
  t.after(async () => {
    await client.quit().catch(() => undefined);
  });
  const id = `editor-source-contract-${Date.now()}`;
  await setCancelFlag(client, id, 30);
  assert.equal(await client.get(cancelKey(id)), '1');
  const ttl = await client.ttl(cancelKey(id));
  assert.ok(ttl > 0 && ttl <= 30);
  await client.del(cancelKey(id));
});

test('setCancelFlag uses ioredis positional EX syntax', async () => {
  const calls: unknown[][] = [];
  const client = {
    set: async (...args: unknown[]) => {
      calls.push(args);
      return 'OK';
    },
  };
  await setCancelFlag(client, 'editor-source-abc', 3600);
  assert.deepEqual(calls, [ [cancelKey('editor-source-abc'), '1', 'EX', 3600] ]);
});