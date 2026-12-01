import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { cancelKey, setCancelFlag } from './queue.constants.ts';

const require = createRequire(import.meta.url);
const repoRoot = join(process.cwd(), '..', '..');

function loadIORedis(): typeof import('ioredis').default {
  const pnpm = join(repoRoot, 'node_modules/.pnpm');
  const entry = readdirSync(pnpm).find((name) => name.startsWith('ioredis@'));
  if (!entry) throw new Error('ioredis tidak terpasang di workspace');
  return require(join(pnpm, entry, 'node_modules/ioredis'));
}

test('setCancelFlag round-trips on live redis when REDIS_URL is set', async (t) => {
  const url = process.env.REDIS_URL;
  if (!url) {
    t.skip('REDIS_URL tidak diset; lewati smoke ioredis');
    return;
  }
  const Redis = loadIORedis();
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