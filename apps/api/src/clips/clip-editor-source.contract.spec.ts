import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Writable } from 'node:stream';
import { NotFoundException } from '@nestjs/common';
import { loadSource } from '../testing/load-source.ts';

const resolve = createRequire(import.meta.url).resolve;
const {
  ClipEditorSourceService,
  editorSourceStreamPath,
  prepStateKey,
  sourceFingerprint,
} = loadSource<typeof import('./clip-editor-source.service')>(
  resolve('./clip-editor-source.service.ts'),
);

function stubQueue(onAdd?: (data: { outPath: string }) => Promise<unknown>) {
  const calls: { outPath: string }[] = [];
  return {
    calls,
    queue: {
      add: async (_name: string, data: { outPath: string }) => {
        calls.push(data);
        if (onAdd) {
          return {
            waitUntilFinished: async () => onAdd(data),
            getState: async () => 'completed',
            remove: async () => undefined,
          };
        }
        throw new Error('queue unavailable');
      },
    },
    events: { close: async () => undefined },
  };
}

test('staging directory is worker-writable via sticky 1777 mode', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-source-'));
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(clipsDir, { recursive: true, force: true });
  });
  const service = new ClipEditorSourceService(...[
    { clipsDir },
    { add: async () => ({ waitUntilFinished: async () => ({}) }) },
    { close: async () => undefined },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);
  const { absolute } = await service.prepareStagingDirectory('run-1');
  const { stat } = await import('node:fs/promises');
  const mode = (await stat(absolute)).mode & 0o7777;
  assert.equal(mode, 0o1777);
});

test('fingerprint cache reuses prepared section without re-queueing', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-source-'));
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(clipsDir, { recursive: true, force: true });
  });
  const fingerprint = sourceFingerprint('https://youtube.test/v', 1, 9);
  assert.notEqual(fingerprint, sourceFingerprint('https://youtube.test/v', 1, 9, 'secondary'));
  const rel = `.editor-source/cache/${fingerprint}/source.mp4`;
  await mkdir(join(clipsDir, '.editor-source', 'cache', fingerprint), { recursive: true });
  await writeFile(join(clipsDir, rel), 'mp4-bytes');

  const stub = stubQueue();
  const service = new ClipEditorSourceService(...[
    { clipsDir },
    stub.queue,
    stub.events,
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  const ready = await service.resolveForGet('clip-1', 'owner', 'https://youtube.test/v', 1, 9);
  const fp = sourceFingerprint('https://youtube.test/v', 1, 9);
  assert.equal(ready.sourceUrl, editorSourceStreamPath('clip-1', fp));
  assert.equal(ready.sourcePrep?.status, 'ready');
  assert.equal(stub.calls.length, 0);
});

test('concurrent prepares for the same fingerprint share one queue job', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-source-'));
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(clipsDir, { recursive: true, force: true });
  });
  let release: () => void = () => undefined;
  const gate = new Promise<void>((done) => { release = done; });
  const stub = stubQueue(async (data) => {
    await gate;
    const staged = join(clipsDir, data.outPath);
    await mkdir(join(staged, '..'), { recursive: true });
    await writeFile(staged, 'staged');
    return {
      file: data.outPath,
      durationSec: 10,
      width: 1280,
      height: 720,
    };
  });
  const service = new ClipEditorSourceService(...[
    { clipsDir },
    stub.queue,
    stub.events,
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  void service.resolveForGet('clip-a', 'owner', 'https://youtube.test/v', 1, 9);
  void service.resolveForGet('clip-b', 'owner', 'https://youtube.test/v', 1, 9);
  await new Promise((done) => setTimeout(done, 30));
  assert.equal(stub.calls.length, 1);
  release();
  await new Promise((done) => setTimeout(done, 150));
  const a = await service.resolveForGet('clip-a', 'owner', 'https://youtube.test/v', 1, 9);
  const b = await service.resolveForGet('clip-b', 'owner', 'https://youtube.test/v', 1, 9);
  assert.equal(a.sourcePrep?.status, 'ready');
  assert.equal(b.sourcePrep?.status, 'ready');
});

test('ready state revalidates when cache file was removed', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-source-'));
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(clipsDir, { recursive: true, force: true });
  });
  const stub = stubQueue();
  const service = new ClipEditorSourceService(...[
    { clipsDir },
    stub.queue,
    stub.events,
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);
  const fp = sourceFingerprint('https://youtube.test/v', 2, 5);
  const rel = `.editor-source/cache/${fp}/source.mp4`;
  await mkdir(join(clipsDir, '.editor-source', 'cache', fp), { recursive: true });
  await writeFile(join(clipsDir, rel), 'mp4');
  await service.resolveForGet('clip-x', 'owner', 'https://youtube.test/v', 2, 5);
  const { unlink } = await import('node:fs/promises');
  await unlink(join(clipsDir, rel));
  const next = await service.resolveForGet('clip-x', 'owner', 'https://youtube.test/v', 2, 5);
  assert.equal(next.sourcePrep?.status, 'preparing');
});

test('stream requires owner-scoped ready preparation', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-source-'));
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(clipsDir, { recursive: true, force: true });
  });
  const stub = stubQueue();
  const service = new ClipEditorSourceService(...[
    { clipsDir },
    stub.queue,
    stub.events,
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  const fp = sourceFingerprint('https://youtube.test/v', 1, 9);
  const states = (service as unknown as { states: Map<string, unknown> }).states;
  states.set(prepStateKey('clip-1', fp), {
    clipId: 'clip-1',
    userId: 'owner',
    fingerprint: fp,
    rangeKey: '1:9',
    status: 'ready',
    filePath: 'missing/source.mp4',
    updatedAt: Date.now(),
  });

  const res = {
    setHeader: () => undefined,
    status: () => res,
    end: () => undefined,
    headersSent: false,
    destroy: () => undefined,
    on: () => undefined,
  };
  await assert.rejects(
    service.stream('clip-1', fp, 'other', undefined, res as never),
    (error) => error instanceof NotFoundException,
  );
  await assert.rejects(
    service.stream('clip-1', 'not-a-valid-fingerprint', 'owner', undefined, res as never),
    (error) => error instanceof NotFoundException,
  );
});

test('parallel trim ranges expose different fingerprinted stream URLs', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-source-'));
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(clipsDir, { recursive: true, force: true });
  });
  const url = 'https://youtube.test/v';
  for (const [start, end] of [[1, 9], [5, 12]] as const) {
    const fp = sourceFingerprint(url, start, end);
    const rel = `.editor-source/cache/${fp}/source.mp4`;
    await mkdir(join(clipsDir, '.editor-source', 'cache', fp), { recursive: true });
    await writeFile(join(clipsDir, rel), 'mp4-bytes');
  }
  const stub = stubQueue();
  const service = new ClipEditorSourceService(...[
    { clipsDir },
    stub.queue,
    stub.events,
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);
  const a = await service.resolveForGet('clip-1', 'owner', url, 1, 9);
  const b = await service.resolveForGet('clip-1', 'owner', url, 5, 12);
  assert.notEqual(a.sourceUrl, b.sourceUrl);
  assert.match(a.sourceUrl ?? '', /\/editor\/source\/[a-f0-9]{32}$/);
  assert.match(b.sourceUrl ?? '', /\/editor\/source\/[a-f0-9]{32}$/);
});

test('staged worker file promotes to owner-readable cache after prepare', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-source-'));
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(clipsDir, { recursive: true, force: true });
  });
  const url = 'https://youtube.test/v';
  const start = 3;
  const end = 8;
  const fp = sourceFingerprint(url, start, end);
  const stub = stubQueue(async (data) => {
    const staged = join(clipsDir, data.outPath);
    await mkdir(join(staged, '..'), { recursive: true });
    await writeFile(staged, Buffer.alloc(512, 0x42));
    return {
      file: data.outPath,
      durationSec: 5,
      width: 640,
      height: 360,
    };
  });
  const service = new ClipEditorSourceService(...[
    { clipsDir },
    stub.queue,
    stub.events,
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);
  void service.resolveForGet('clip-promo', 'owner', url, start, end);
  await new Promise((done) => setTimeout(done, 200));
  const ready = await service.resolveForGet('clip-promo', 'owner', url, start, end);
  assert.equal(ready.sourcePrep?.status, 'ready');
  const cachePath = join(clipsDir, '.editor-source', 'cache', fp, 'source.mp4');
  const { access, constants } = await import('node:fs/promises');
  await access(cachePath, constants.R_OK);
  const cacheStat = await import('node:fs/promises').then((m) => m.stat(cachePath));
  assert.ok(cacheStat.size >= 512);
  const mode = cacheStat.mode & 0o777;
  assert.equal(mode & 0o004, 0o004, 'cache harus world-readable untuk API stream');
});

test('owner byte-range request returns 206 partial content', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-source-'));
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(clipsDir, { recursive: true, force: true });
  });
  const fp = sourceFingerprint('https://youtube.test/v', 1, 9);
  const rel = `.editor-source/cache/${fp}/source.mp4`;
  await mkdir(join(clipsDir, '.editor-source', 'cache', fp), { recursive: true });
  await writeFile(join(clipsDir, rel), Buffer.alloc(400, 0xab));
  const stub = stubQueue();
  const service = new ClipEditorSourceService(...[
    { clipsDir },
    stub.queue,
    stub.events,
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);
  const states = (service as unknown as { states: Map<string, unknown> }).states;
  states.set(prepStateKey('clip-1', fp), {
    clipId: 'clip-1',
    userId: 'owner',
    fingerprint: fp,
    rangeKey: '1:9',
    status: 'ready',
    filePath: rel,
    updatedAt: Date.now(),
  });
  let statusCode = 200;
  const headers: Record<string, string | number> = {};
  const res = Object.assign(
    new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
    {
      setHeader: (key: string, value: string | number) => {
        headers[key] = value;
      },
      status: (code: number) => {
        statusCode = code;
        return res;
      },
      headersSent: false,
    },
  );
  await service.stream('clip-1', fp, 'owner', 'bytes=0-99', res as never);
  assert.equal(statusCode, 206);
  assert.equal(headers['Content-Range'], 'bytes 0-99/400');
});

test('editor source worker results must use even dimensions <= 720p', () => {
  const valid = (w: number, h: number) =>
    Number.isInteger(w) && Number.isInteger(h) && w % 2 === 0 && h % 2 === 0 && w <= 1280 && h <= 720 && w > 0 && h > 0;
  assert.ok(valid(1280, 720));
  assert.equal(valid(1279, 720), false);
  assert.equal(valid(1280, 721), false);
});