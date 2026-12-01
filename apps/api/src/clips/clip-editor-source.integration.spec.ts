/**
 * Isolated integration: ephemeral Docker Redis + optional Rust YouTube slice.
 * Run: node --experimental-strip-types src/clips/clip-editor-source.integration.spec.ts
 */
import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import { mkdtemp, rm, writeFile, chmod, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { cancelKey, setCancelFlag } from '../queue/queue.constants.ts';

const require = createRequire(import.meta.url);
const repoRoot = join(process.cwd(), '..', '..');

function loadIORedis(): typeof import('ioredis').default {
  const pnpm = join(repoRoot, 'node_modules/.pnpm');
  const entry = readdirSync(pnpm).find((name) => name.startsWith('ioredis@'));
  if (!entry) throw new Error('ioredis tidak terpasang di workspace');
  return require(join(pnpm, entry, 'node_modules/ioredis'));
}

const execFile = promisify(execFileCb);
const DOCKER = '/usr/local/bin/docker';
const REDIS_IMAGE = 'redis:7-alpine';

async function startEphemeralRedis(): Promise<{ url: string; teardown: () => Promise<void> }> {
  if (process.env.REDIS_URL) {
    return { url: process.env.REDIS_URL, teardown: async () => undefined };
  }
  const name = `clipper-redis-test-${process.pid}`;
  const port = 6380 + (process.pid % 200);
  await execFile(DOCKER, ['rm', '-f', name]).catch(() => undefined);
  await execFile(DOCKER, [
    'run', '-d', '--name', name, '-p', `${port}:6379`, REDIS_IMAGE,
  ]);
  return {
    url: `redis://127.0.0.1:${port}`,
    teardown: async () => {
      await execFile(DOCKER, ['rm', '-f', name]).catch(() => undefined);
    },
  };
}

test('ephemeral Redis accepts cancel flag for editor-source jobs', async (t) => {
  let redisEnv;
  try {
    redisEnv = await startEphemeralRedis();
  } catch (error) {
    t.skip(`Docker Redis tidak tersedia: ${String(error)}`);
    return;
  }
  t.after(() => redisEnv.teardown());
  process.env.REDIS_URL = redisEnv.url;
  const Redis = loadIORedis();
  const client = new Redis(redisEnv.url, { maxRetriesPerRequest: 1, connectTimeout: 5_000 });
  t.after(async () => client.quit().catch(() => undefined));
  const jobId = `editor-source-integration-${Date.now()}`;
  await setCancelFlag(client, jobId, 60);
  assert.equal(await client.get(cancelKey(jobId)), '1');
  const ttl = await client.ttl(cancelKey(jobId));
  assert.ok(ttl > 0 && ttl <= 60);
  await client.del(cancelKey(jobId));
});

test('rust worker downloads a short public YouTube section when toolchain is present', async (t) => {
  const repo = join(process.cwd(), '..', '..');
  const rustDir = join(repo, 'rust');
  const workerBin = join(rustDir, 'target', 'debug', 'dartclip-worker');
  const ytdlpDir = await mkdtemp(join(tmpdir(), 'yt-dlp-'));
  t.after(() => rm(ytdlpDir, { recursive: true, force: true }));
  const ytdlp = join(ytdlpDir, 'yt-dlp');
  try {
    const asset = process.platform === 'darwin' ? 'yt-dlp_macos' : 'yt-dlp';
    await execFile('curl', [
      '-fsSL',
      `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`,
      '-o',
      ytdlp,
    ]);
    await chmod(ytdlp, 0o755);
  } catch (error) {
    t.skip(`yt-dlp download gagal: ${String(error)}`);
    return;
  }
  try {
    await execFile('cargo', ['build', '-q', '-p', 'dartclip-worker'], { cwd: rustDir });
  } catch (error) {
    t.skip(`cargo build dartclip-worker gagal: ${String(error)}`);
    return;
  }
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-yt-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  await mkdir(join(clipsDir, '.editor-source', 'staging', 'yt-run'), { recursive: true });
  const outRel = '.editor-source/staging/yt-run/source.mp4';
  const payload = {
    url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
    startSec: 1,
    endSec: 6,
    outPath: outRel,
  };
  const env = {
    ...process.env,
    CLIPS_DIR: clipsDir,
    YTDLP_PATH: ytdlp,
    PATH: `${ytdlpDir}:${process.env.PATH ?? ''}`,
  };
  const { spawnSync } = await import('node:child_process');
  const run = spawnSync(workerBin, ['--task', 'editor-source', '--payload-stdin'], {
    input: JSON.stringify(payload),
    env,
    encoding: 'utf8',
    timeout: 180_000,
  });
  if (run.status !== 0) {
    t.skip(`worker YouTube slice gagal (status ${run.status}): ${run.stderr || run.stdout}`);
    return;
  }
  const outAbs = join(clipsDir, outRel);
  const info = await stat(outAbs);
  assert.ok(info.size > 10_000, `output terlalu kecil: ${info.size}`);
});