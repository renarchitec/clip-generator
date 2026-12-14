import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Writable } from 'node:stream';
import { NotFoundException } from '@nestjs/common';
import { loadSource } from '../testing/load-source.ts';

const resolve = createRequire(import.meta.url).resolve;
const {
  ClipEditorSourceService,
  classifyEditorSourceFailure,
  editorSourceErrorMessage,
  editorSourceStreamPath,
  editorSourceWorkerWaitMs,
  paddedDownloadRange,
  prepStateKey,
  segmentsFingerprint,
  sourceFingerprint,
  workspaceScopeId,
  workspaceSourceStreamPath,
} = loadSource<typeof import('./clip-editor-source.service')>(
  resolve('./clip-editor-source.service.ts'),
);
const { buildEditorProxySegmentMap, formatEditorSegmentsRangeKey } = loadSource<typeof import('@clipper/shared')>(
  resolve('../../../../packages/shared/src/index.ts'),
);

async function writeScopedCacheEntry(
  clipsDir: string,
  options: {
    url: string;
    startSec: number;
    endSec: number;
    secondaryClipId?: string;
    workspaceScope?: string;
    bytes?: string | Buffer;
    durationSec?: number;
    reachedEof?: boolean;
    fingerprintOverride?: string;
    omitMeta?: boolean;
    rawMeta?: string;
  },
): Promise<string> {
  const {
    url,
    startSec,
    endSec,
    secondaryClipId,
    workspaceScope,
    bytes = 'mp4-bytes',
    durationSec = endSec - startSec,
    reachedEof = false,
    fingerprintOverride,
    omitMeta = false,
    rawMeta,
  } = options;
  const fp = fingerprintOverride ?? sourceFingerprint(url, startSec, endSec, secondaryClipId, workspaceScope);
  const dir = join(clipsDir, '.editor-source', 'cache', fp);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'source.mp4'), bytes);
  if (!omitMeta) {
    const content = rawMeta ?? JSON.stringify({
      ...(workspaceScope !== undefined ? { workspaceScope } : {}),
      ...(secondaryClipId ? { secondaryClipId } : {}),
      url,
      startSec,
      endSec,
      keyStartSec: startSec,
      keyEndSec: endSec,
      durationSec,
      reachedEof,
    });
    await writeFile(join(dir, 'meta.json'), content);
  }
  return fp;
}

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
  const scope = workspaceScopeId('owner');
  const fingerprint = await writeScopedCacheEntry(clipsDir, {
    url: 'https://youtube.test/v',
    startSec: 1,
    endSec: 9,
    workspaceScope: scope,
  });
  assert.notEqual(fingerprint, sourceFingerprint('https://youtube.test/v', 1, 9, 'secondary', scope));
  assert.notEqual(fingerprint, sourceFingerprint('https://youtube.test/v', 1, 9, undefined, workspaceScopeId('other')));

  const stub = stubQueue();
  const service = new ClipEditorSourceService(...[
    { clipsDir },
    stub.queue,
    stub.events,
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  const ready = await service.resolveForGet('clip-1', 'owner', 'https://youtube.test/v', 1, 9);
  assert.equal(ready.sourceUrl, editorSourceStreamPath('clip-1', fingerprint));
  assert.equal(ready.sourcePrep?.status, 'ready');
  assert.equal(stub.calls.length, 0);
});

test('disk index reuses the narrowest covering download across slots and clips', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-source-'));
  const { rm } = await import('node:fs/promises');
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const url = 'https://youtube.test/v';
  const scope = workspaceScopeId('another-owner');
  for (const [startSec, endSec] of [[40, 140], [60, 95]]) {
    await writeScopedCacheEntry(clipsDir, {
      url,
      startSec,
      endSec,
      secondaryClipId: 'secondary',
      workspaceScope: scope,
      reachedEof: endSec === 95,
    });
  }
  const stub = stubQueue();
  const service = new ClipEditorSourceService(...[
    { clipsDir }, stub.queue, stub.events,
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);
  const ready = await service.resolveForGet('another-clip', 'another-owner', url, 65, 110);
  assert.equal(ready.sourceUrl, editorSourceStreamPath('another-clip', sourceFingerprint(url, 60, 95, 'secondary', scope)));
  assert.equal(ready.sourceTimelineOffset, 60);
  assert.deepEqual(ready.sourcePrep, {
    status: 'ready', rangeKey: '65:110', coveredStartSec: 60, coveredEndSec: 95, reachedEof: true,
  });
  assert.equal(stub.calls.length, 0);
});

test('global and per-user download caps keep requests pollable and cancel a superseded waiter', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-source-'));
  const { rm } = await import('node:fs/promises');
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const pending = new Map<string, { finish: () => void }>();
  const cancelled = new Set<string>();
  const queue = {
    client: Promise.resolve({ set: async (key: string) => { cancelled.add(key); } }),
    add: async (_name: string, data: { url: string; outPath: string }, { jobId }: { jobId: string }) => {
      let finish: () => void = () => undefined;
      let state = 'waiting';
      const done = new Promise<void>((resolve) => { finish = resolve; });
      const settle = () => { state = 'completed'; finish(); };
      pending.set(data.url, { finish: settle });
      return {
        id: jobId,
        getState: async () => state,
        remove: async () => settle(),
        waitUntilFinished: async () => {
          await done;
          await writeFile(join(clipsDir, data.outPath), 'mp4-bytes').catch(() => undefined);
          return { file: data.outPath, durationSec: 100, width: 640, height: 360 };
        },
      };
    },
  };
  const service = new ClipEditorSourceService(...[
    { clipsDir }, queue, { close: async () => undefined },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);
  const check = async (condition: () => boolean) => {
    for (let i = 0; i < 100 && !condition(); i++) await new Promise((done) => setTimeout(done, 5));
    assert.ok(condition());
  };
  const urls = Array.from({ length: 7 }, (_, i) => `https://youtube.test/${i}`);
  for (let i = 0; i < 6; i++) {
    if (i === 3) {
      const busy = await service.resolveForGet('new', 'owner', urls[6], 1, 5);
      assert.deepEqual(busy.sourcePrep, { status: 'preparing', rangeKey: '1:5' });
      await check(() => pending.size === 3);
    }
    const prep = await service.resolveForGet(`clip-${i < 2 ? 0 : i}`, i < 3 ? 'owner' : 'other', urls[i], 1, 5, i % 2 ? 'broll' : undefined);
    assert.equal(prep.sourcePrep?.status, 'preparing');
  }
  await check(() => pending.size === 6);
  const busy = await service.resolveForGet('new', 'third-owner', urls[6], 1, 5);
  assert.deepEqual(busy.sourcePrep, { status: 'preparing', rangeKey: '1:5' });
  const { states, flights } = service as unknown as { states: Map<string, unknown>; flights: Map<string, unknown> };
  assert.ok(!states.has(prepStateKey('new', sourceFingerprint(urls[6], 1, 5, undefined, workspaceScopeId('third-owner')))));

  const superseded = await service.resolveForGet('clip-0', 'owner', urls[0], 100, 110);
  assert.equal(superseded.sourcePrep?.status, 'preparing');
  await check(() => cancelled.size === 1);
  const active = () => flights.size;
  await check(() => active() === 5);
  const retried = await service.resolveForGet('new', 'owner', urls[6], 1, 5);
  assert.equal(retried.sourcePrep?.status, 'preparing');
  await check(() => pending.size === 7);
  for (const work of pending.values()) work.finish();
  await check(() => active() === 0);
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
      reachedEof: true,
    };
  });
  const service = new ClipEditorSourceService(...[
    { clipsDir },
    stub.queue,
    stub.events,
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  void service.resolveForGet('clip-a', 'owner', 'https://youtube.test/v', 1, 9);
  void service.resolveForGet('clip-b', 'owner', 'https://youtube.test/v', 2, 8);
  await new Promise((done) => setTimeout(done, 30));
  assert.equal(stub.calls.length, 1);
  release();
  await new Promise((done) => setTimeout(done, 150));
  const a = await service.resolveForGet('clip-a', 'owner', 'https://youtube.test/v', 1, 9);
  const b = await service.resolveForGet('clip-b', 'owner', 'https://youtube.test/v', 2, 8);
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
  const fp = await writeScopedCacheEntry(clipsDir, {
    url: 'https://youtube.test/v',
    startSec: 2,
    endSec: 5,
    workspaceScope: workspaceScopeId('owner'),
    bytes: 'mp4',
  });
  const first = await service.resolveForGet('clip-x', 'owner', 'https://youtube.test/v', 2, 5);
  assert.equal(first.sourcePrep?.status, 'ready');
  const { unlink } = await import('node:fs/promises');
  await unlink(join(clipsDir, `.editor-source/cache/${fp}/source.mp4`));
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

  const fp = sourceFingerprint('https://youtube.test/v', 1, 9, undefined, workspaceScopeId('owner'));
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
  const scope = workspaceScopeId('owner');
  for (const [start, end] of [[1, 9], [5, 12]] as const) {
    await writeScopedCacheEntry(clipsDir, { url, startSec: start, endSec: end, workspaceScope: scope });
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
  const [dlStart, dlEnd] = paddedDownloadRange(start, end);
  assert.deepEqual([dlStart, dlEnd], [0, 23]);
  const scope = workspaceScopeId('owner');
  const fp = sourceFingerprint(url, dlStart, dlEnd, undefined, scope);
  const stub = stubQueue(async (data) => {
    const staged = join(clipsDir, data.outPath);
    await mkdir(join(staged, '..'), { recursive: true });
    await writeFile(staged, Buffer.alloc(512, 0x42));
    return {
      file: data.outPath,
      durationSec: 5,
      width: 640,
      height: 360,
      reachedEof: true,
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
  assert.equal(ready.sourceTimelineOffset, 0);
  assert.deepEqual(ready.sourcePrep, {
    status: 'ready', rangeKey: '3:8', coveredStartSec: 0, coveredEndSec: 5, reachedEof: true,
  });
  const cacheDir = join(clipsDir, '.editor-source', 'cache', fp);
  const cachePath = join(cacheDir, 'source.mp4');
  const metaPath = join(cacheDir, 'meta.json');
  const { access, constants } = await import('node:fs/promises');
  await access(cachePath, constants.R_OK);
  const cacheStat = await stat(cachePath);
  assert.ok(cacheStat.size >= 512);
  const mode = cacheStat.mode & 0o777;
  assert.equal(mode & 0o004, 0o004, 'cache harus world-readable untuk API stream');
  const publishedMeta = JSON.parse(await readFile(metaPath, 'utf8')) as { workspaceScope?: string; url: string };
  assert.equal(publishedMeta.workspaceScope, scope);
  assert.equal(publishedMeta.url, url);
  const cacheEntries = await readdir(join(clipsDir, '.editor-source', 'cache'));
  assert.deepEqual(cacheEntries, [fp]);
});

test('owner byte-range request returns 206 partial content', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-source-'));
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(clipsDir, { recursive: true, force: true });
  });
  const fp = await writeScopedCacheEntry(clipsDir, {
    url: 'https://youtube.test/v',
    startSec: 1,
    endSec: 9,
    workspaceScope: workspaceScopeId('owner'),
    bytes: Buffer.alloc(400, 0xab),
  });
  const stub = stubQueue();
  const service = new ClipEditorSourceService(...[
    { clipsDir },
    stub.queue,
    stub.events,
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);
  const resolved = await service.resolveForGet('clip-1', 'owner', 'https://youtube.test/v', 1, 9);
  assert.equal(resolved.sourcePrep?.status, 'ready');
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
  await assert.rejects(
    service.stream('clip-1', fp, 'other', 'bytes=0-99', res as never),
    NotFoundException,
  );
});

test('editor source worker results must use even dimensions <= 720p', () => {
  const valid = (w: number, h: number) =>
    Number.isInteger(w) && Number.isInteger(h) && w % 2 === 0 && h % 2 === 0 && w <= 1280 && h <= 720 && w > 0 && h > 0;
  assert.ok(valid(1280, 720));
  assert.equal(valid(1279, 720), false);
  assert.equal(valid(1280, 721), false);
});

test('workspace preview is authenticated, serves owned inputs, and scopes remote cache and ranges', async (t) => {
  const { Module } = await import('@nestjs/common');
  const { NestFactory, Reflector } = await import('@nestjs/core');
  const { rm, utimes } = await import('node:fs/promises');
  const { EditorPreviewController } = loadSource<typeof import('./editor-preview.controller')>(resolve('./editor-preview.controller.ts'));
  const { MediaResolverService } = loadSource<typeof import('../media/media-resolver.service')>(resolve('../media/media-resolver.service.ts'));
  const { AuthGuard } = loadSource<typeof import('../auth/auth.guard')>(resolve('../auth/auth.guard.ts'));
  const { hashToken } = loadSource<typeof import('../auth/crypto')>(resolve('../auth/crypto.ts'));
  const { workspaceScopeId, workspaceSourceStreamPath } = loadSource<typeof import('./clip-editor-source.service')>(resolve('./clip-editor-source.service.ts'));
  const clipsDir = await mkdtemp(join(tmpdir(), 'workspace-source-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));

  const url = 'https://www.youtube.com/watch?v=12345678901';
  const primarySource = { kind: 'url', url };
  const cache = async (userId: string, bytes: string) => {
    const workspaceScope = workspaceScopeId(userId);
    const fp = sourceFingerprint(url, 20, 90, undefined, workspaceScope);
    const dir = join(clipsDir, '.editor-source', 'cache', fp);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'source.mp4'), bytes);
    await writeFile(join(dir, 'meta.json'), JSON.stringify({
      workspaceScope, url, startSec: 20, endSec: 90, durationSec: 70, reachedEof: false,
    }));
    return fp;
  };
  const ownerFp = await cache('owner', 'owner-preview');
  const otherFp = await cache('other', 'other-preview');
  await writeFile(join(clipsDir, 'upload.mp4'), 'local-preview');
  const stub = stubQueue();
  const service = new ClipEditorSourceService(...[{ clipsDir }, stub.queue, stub.events] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);
  const prisma = {
    session: { findUnique: async ({ where }: { where: { tokenHash: string } }) => {
      const id = ['owner', 'other'].find((id) => hashToken(id) === where.tokenHash);
      return id && { user: { id, role: 'member' }, expiresAt: new Date(Date.now() + 60_000) };
    } },
    clip: { findFirst: async ({ where }: { where: { id: string; job: { userId: string } } }) =>
      where.id === 'ready-clip' && where.job.userId === 'owner'
        ? { id: where.id, title: 'Ready clip', startSec: 0, endSec: 40, filePath: 'upload.mp4' } : null },
  };
  const media = new MediaResolverService(prisma as never, {
    findOwned: async (id: string, userId: string) => {
      if (id !== 'ready-upload' || userId !== 'owner') throw new NotFoundException();
      return { id, name: 'Upload', mimeType: 'video/mp4', filePath: 'upload.mp4', durationSec: 40 };
    },
  } as never);
  const [mediaToken, serviceToken, configToken] = Reflect.getMetadata('design:paramtypes', EditorPreviewController);
  class WorkspacePreviewTestModule {}
  Module({
    controllers: [EditorPreviewController],
    providers: [
      { provide: mediaToken, useValue: media },
      { provide: serviceToken, useValue: service },
      { provide: configToken, useValue: { clipsDir } },
    ],
  })(WorkspacePreviewTestModule);
  const app = await NestFactory.create(WorkspacePreviewTestModule, { logger: false, abortOnError: false });
  t.after(async () => {
    app.getHttpServer().closeAllConnections();
    await app.close();
  });
  app.setGlobalPrefix('api');
  app.useGlobalGuards(new AuthGuard(new Reflector(), prisma as never));
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const post = (body: object, user = 'owner') => fetch(`${base}/api/editor/preview-source`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(user ? { authorization: `Bearer ${user}` } : {}) },
    body: JSON.stringify(body),
  });
  const stream = (fp: string, user = 'owner') => fetch(base + workspaceSourceStreamPath(fp), {
    headers: { authorization: `Bearer ${user}`, range: 'bytes=0-4' },
  });

  const request = { primarySource, start: 25, end: 50 };
  assert.equal((await post(request, '')).status, 401);
  assert.equal((await post({ ...request, start: -1 })).status, 400);
  assert.equal((await post({ ...request, primarySource: { kind: 'url', url: 'https://example.org/video' } })).status, 400);
  assert.equal((await post({ ...request, secondaryClips: Array(11).fill({ id: 'extra', ...primarySource }) })).status, 400);
  assert.equal((await stream(ownerFp)).status, 404);
  const owner = await post(request);
  assert.equal(owner.status, 200, await owner.clone().text());
  const ready = await owner.json();
  assert.equal(ready.sourceUrl, workspaceSourceStreamPath(ownerFp));
  assert.equal(ready.sourceTimelineOffset, 20);
  assert.equal(ready.sourcePrep.status, 'ready');
  const other = await post(request, 'other');
  assert.equal(other.status, 200);
  assert.equal((await other.json()).sourceUrl, workspaceSourceStreamPath(otherFp));
  assert.equal((await stream(ownerFp, 'other')).status, 404);
  const range = await stream(ownerFp);
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('cache-control'), 'private, no-cache');
  assert.equal(range.headers.get('accept-ranges'), 'bytes');
  assert.match(range.headers.get('content-type') ?? '', /^video\/mp4/);
  assert.equal(await range.text(), 'owner');
  const expired = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await utimes(join(clipsDir, '.editor-source', 'cache', ownerFp, 'source.mp4'), expired, expired);
  assert.equal((await stream(ownerFp)).status, 404);

  const local = {
    ...request, primarySource: { kind: 'upload', mediaId: 'ready-upload', filePath: '/untrusted.mp4' },
    secondaryClips: [{ id: 'second', kind: 'clip', clipId: 'ready-clip', startSec: 2 }],
  };
  assert.equal((await post(local, 'other')).status, 404);
  assert.equal((await post({ ...local, primarySource }, 'other')).status, 404);
  const direct = await post(local);
  assert.equal(direct.status, 200, await direct.clone().text());
  assert.deepEqual(await direct.json(), {
    sourceUrl: '/api/media/ready-upload/file', sourceTimelineOffset: 0, sourcePrep: null,
    secondarySources: { second: { url: '/api/clips/ready-clip/stream', timelineOffset: 2, prep: null } },
  });
  assert.equal(stub.calls.length, 0);

  const bounded = await (await post({
    ...request, end: 3600, secondaryClips: [{ id: 'primary', ...primarySource, startSec: 10 }],
    secondaryRange: { clipId: 'primary', start: 20, end: 2000 }, retrySecondaryClipId: 'primary',
  })).json();
  assert.equal(bounded.sourcePrep.rangeKey, '25:925');
  assert.equal(bounded.secondarySources.primary.prep.rangeKey, '20:920');
});

test('clip and workspace previews discover owner-scoped files seeded outside the service after boot', async (t) => {
  const { rm } = await import('node:fs/promises');
  const { workspaceScopeId, workspaceSourceStreamPath } = loadSource<typeof import('./clip-editor-source.service')>(resolve('./clip-editor-source.service.ts'));
  const clipsDir = await mkdtemp(join(tmpdir(), 'external-editor-seed-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const stub = stubQueue();
  const service = new ClipEditorSourceService(...[{ clipsDir }, stub.queue, stub.events] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);
  const owner = 'owner';
  const scope = workspaceScopeId(owner);
  const seed = async (url: string, startSec: number, endSec: number) => {
    const fp = sourceFingerprint(url, startSec, endSec, undefined, scope);
    const dir = join(clipsDir, '.editor-source', 'cache', fp);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'source.mp4'), 'seeded preview');
    await writeFile(join(dir, 'meta.json'), JSON.stringify({
      url, workspaceScope: scope, startSec, endSec, durationSec: endSec - startSec, reachedEof: false,
    }));
    return fp;
  };

  await service.onModuleInit();
  const warm = 'https://www.youtube.com/watch?v=warmingcache';
  await seed(warm, 0, 10);
  assert.equal((await service.resolveForGet('clip', owner, warm, 2, 8)).sourcePrep?.status, 'ready');
  const url = 'https://www.youtube.com/watch?v=seededmedia';
  const fingerprint = await seed(url, 5, 20);
  const saved = await service.resolveForGet('clip', owner, url, 7, 13);
  assert.equal(saved.sourceUrl, editorSourceStreamPath('clip', fingerprint));
  const workspace = await service.resolveForGet(scope, owner, url, 8, 12, undefined, workspaceSourceStreamPath);
  assert.equal(workspace.sourceUrl, workspaceSourceStreamPath(fingerprint));
  assert.deepEqual(workspace.sourcePrep, { status: 'ready', rangeKey: '8:12', coveredStartSec: 5, coveredEndSec: 20 });
  assert.equal(stub.calls.length, 0);

  // Repeated steady-state cache hits skip full prune/hydration while cacheRoot mtime is unchanged.
  let hydrateCalls = 0;
  let pruneCalls = 0;
  const internal = service as unknown as {
    hydrateCacheEntry: (fp: string) => Promise<void>;
    pruneExpiredCache: () => Promise<void>;
  };
  const origHydrate = internal.hydrateCacheEntry.bind(service);
  const origPrune = internal.pruneExpiredCache.bind(service);
  internal.hydrateCacheEntry = async (fp: string) => { hydrateCalls++; return origHydrate(fp); };
  internal.pruneExpiredCache = async () => { pruneCalls++; return origPrune(); };

  assert.equal((await service.resolveForGet('clip', owner, url, 7, 13)).sourceUrl, editorSourceStreamPath('clip', fingerprint));
  assert.equal((await service.resolveForGet('clip', owner, url, 7, 13)).sourceUrl, editorSourceStreamPath('clip', fingerprint));
  assert.equal(pruneCalls, 0);
  assert.equal(hydrateCalls, 0);

  // A new external seed changes cacheRoot mtime and is picked up immediately without waiting for the prune interval.
  const laterUrl = 'https://www.youtube.com/watch?v=seededlater';
  const laterFp = await seed(laterUrl, 10, 30);
  const laterHit = await service.resolveForGet('clip', owner, laterUrl, 12, 20);
  assert.equal(laterHit.sourceUrl, editorSourceStreamPath('clip', laterFp));
  assert.equal(pruneCalls, 0);
  assert.equal(hydrateCalls, 1);
  assert.equal(stub.calls.length, 0);

  const other = 'other';
  await assert.rejects(service.stream(workspaceScopeId(other), fingerprint, other, undefined, {} as never), NotFoundException);
  assert.equal((await service.resolveForGet('other-clip', other, url, 8, 12)).sourceUrl, null);
});

test('sourceFingerprint matches shared cross-language SHA-256 parity fixture', () => {
  const url = 'https://youtube.test/v';
  assert.equal(sourceFingerprint(url, 1.125, 9.25), '1d37082d810228719558d00c70d15d26');
  assert.equal(
    sourceFingerprint(url, 1.125, 9.25, undefined, 'workspace:owner'),
    '6155acea5690c8b25423b7723349505c',
  );
  assert.equal(
    sourceFingerprint(url, 1.125, 9.25, 'b1', 'workspace:owner'),
    '65be1122a43b49e1cd507fa86b5e35cb',
  );
});

test('legacy unscoped disk entries fail closed across exact, covering, and stream paths', async (t) => {
  const { rm } = await import('node:fs/promises');
  const clipsDir = await mkdtemp(join(tmpdir(), 'legacy-unscoped-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const url = 'https://youtube.test/v';
  const unscopedExact = await writeScopedCacheEntry(clipsDir, {
    url,
    startSec: 1.125,
    endSec: 9.25,
    bytes: 'legacy-unscoped-exact',
  });
  assert.equal(unscopedExact, '1d37082d810228719558d00c70d15d26');
  const unscopedCovering = await writeScopedCacheEntry(clipsDir, {
    url,
    startSec: 0,
    endSec: 30,
    bytes: 'legacy-unscoped-covering',
  });
  const unscopedSecondary = await writeScopedCacheEntry(clipsDir, {
    url,
    startSec: 1.125,
    endSec: 9.25,
    secondaryClipId: 'b1',
    bytes: 'legacy-unscoped-secondary',
  });

  const queued: { url: string; startSec: number; endSec: number; outPath: string }[] = [];
  const queue = {
    add: async (_name: string, data: { url: string; startSec: number; endSec: number; outPath: string }) => {
      queued.push(data);
      return {
        waitUntilFinished: () => new Promise(() => undefined),
        getState: async () => 'active',
        remove: async () => undefined,
      };
    },
  };
  const service = new ClipEditorSourceService(...[
    { clipsDir }, queue, { close: async () => undefined },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  const primary = await service.resolveForGet('clip-1', 'owner', url, 1.125, 9.25);
  assert.equal(primary.sourceUrl, null);
  assert.equal(primary.sourcePrep?.status, 'preparing');

  const secondary = await service.resolveForGet('clip-1', 'owner', url, 1.125, 9.25, 'b1');
  assert.equal(secondary.sourceUrl, null);
  assert.equal(secondary.sourcePrep?.status, 'preparing');

  const workspace = await service.resolveForGet(
    workspaceScopeId('owner'), 'owner', url, 2, 8, undefined, workspaceSourceStreamPath,
  );
  assert.equal(workspace.sourceUrl, null);
  assert.equal(workspace.sourcePrep?.status, 'preparing');

  const states = (service as unknown as { states: Map<string, { status: string }> }).states;
  assert.equal(Array.from(states.values()).some((s) => s.status === 'ready'), false);

  for (const fp of [unscopedExact, unscopedCovering, unscopedSecondary]) {
    await assert.rejects(service.stream('clip-1', fp, 'owner', undefined, {} as never), NotFoundException);
    await assert.rejects(
      service.stream(workspaceScopeId('owner'), fp, 'owner', undefined, {} as never),
      NotFoundException,
    );
  }
});

test('missing, corrupt, wrong-owner, or wrong-url metadata fails closed on exact, covering, and >1800s capped paths', async (t) => {
  const { rm } = await import('node:fs/promises');
  const clipsDir = await mkdtemp(join(tmpdir(), 'invalid-meta-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const scope = workspaceScopeId('owner');
  const otherScope = workspaceScopeId('other');

  const missingMetaUrl = 'https://youtube.test/missing-meta';
  const missingFp = await writeScopedCacheEntry(clipsDir, {
    url: missingMetaUrl, startSec: 1, endSec: 9, workspaceScope: scope, omitMeta: true,
  });

  const corruptMetaUrl = 'https://youtube.test/corrupt-meta';
  await writeScopedCacheEntry(clipsDir, {
    url: corruptMetaUrl, startSec: 0, endSec: 25, workspaceScope: scope, rawMeta: '{not-valid-json',
  });

  const wrongOwnerUrl = 'https://youtube.test/wrong-owner';
  const ownerExactFp = sourceFingerprint(wrongOwnerUrl, 1, 9, undefined, scope);
  await writeScopedCacheEntry(clipsDir, {
    url: wrongOwnerUrl,
    startSec: 1,
    endSec: 9,
    workspaceScope: otherScope,
    fingerprintOverride: ownerExactFp,
  });
  const ownerCappedFp = sourceFingerprint(wrongOwnerUrl, 0, 1800, undefined, scope);
  await writeScopedCacheEntry(clipsDir, {
    url: wrongOwnerUrl,
    startSec: 0,
    endSec: 1800,
    workspaceScope: otherScope,
    fingerprintOverride: ownerCappedFp,
  });

  const targetUrl = 'https://youtube.test/expected-url';
  const wrongUrlExactFp = sourceFingerprint(targetUrl, 1, 9, undefined, scope);
  await writeScopedCacheEntry(clipsDir, {
    url: 'https://youtube.test/different-url',
    startSec: 1,
    endSec: 9,
    workspaceScope: scope,
    fingerprintOverride: wrongUrlExactFp,
  });
  const wrongUrlCappedFp = sourceFingerprint(targetUrl, 0, 1800, undefined, scope);
  await writeScopedCacheEntry(clipsDir, {
    url: 'https://youtube.test/different-url',
    startSec: 0,
    endSec: 1800,
    workspaceScope: scope,
    fingerprintOverride: wrongUrlCappedFp,
  });

  const unscopedCappedUrl = 'https://youtube.test/unscoped-capped';
  const unscopedCappedFp = sourceFingerprint(unscopedCappedUrl, 0, 1800, undefined, scope);
  await writeScopedCacheEntry(clipsDir, {
    url: unscopedCappedUrl,
    startSec: 0,
    endSec: 1800,
    fingerprintOverride: unscopedCappedFp,
  });

  const queue = {
    add: async () => ({
      waitUntilFinished: () => new Promise(() => undefined),
      getState: async () => 'active',
      remove: async () => undefined,
    }),
  };
  const service = new ClipEditorSourceService(...[
    { clipsDir }, queue, { close: async () => undefined },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  for (const [clipId, url, start, end] of [
    ['c1', missingMetaUrl, 1, 9],
    ['c2', corruptMetaUrl, 2, 8],
    ['c3', wrongOwnerUrl, 1, 9],
    ['c4', wrongOwnerUrl, 0, 2400],
    ['c5', targetUrl, 1, 9],
    ['c6', targetUrl, 0, 2400],
    ['c7', unscopedCappedUrl, 0, 2400],
  ] as const) {
    const res = await service.resolveForGet(clipId, 'owner', url, start, end);
    assert.equal(res.sourceUrl, null, `expected miss for ${clipId} (${url} ${start}:${end})`);
    assert.equal(res.sourcePrep?.status, 'preparing');
  }
  await assert.rejects(service.stream('c1', missingFp, 'owner', undefined, {} as never), NotFoundException);
});

test('cross-user requests for identical URL and range isolate flights, cookies, cache, and streams', async (t) => {
  const { rm } = await import('node:fs/promises');
  const clipsDir = await mkdtemp(join(tmpdir(), 'cross-user-isolation-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));

  const url = 'https://youtube.test/shared-private-video';
  let releaseJobs: () => void = () => undefined;
  const barrier = new Promise<void>((resolve) => { releaseJobs = resolve; });
  const payloads: { outPath: string; ytdlpCookiesEncrypted?: string }[] = [];
  const queue = {
    add: async (_name: string, data: { outPath: string; ytdlpCookiesEncrypted?: string }) => {
      payloads.push(data);
      return {
        waitUntilFinished: async () => {
          await barrier;
          const staged = join(clipsDir, data.outPath);
          await mkdir(join(staged, '..'), { recursive: true });
          const tag = data.ytdlpCookiesEncrypted === 'cookies-alice' ? 'alice-private-mp4' : 'bob-private-mp4';
          await writeFile(staged, tag);
          return { file: data.outPath, durationSec: 35, width: 1280, height: 720 };
        },
        getState: async () => 'completed',
        remove: async () => undefined,
      };
    },
  };
  const ytdlpCookies = {
    payload: async (userId: string) => ({ ytdlpCookiesEncrypted: `cookies-${userId}` }),
  };
  const service = new ClipEditorSourceService(...[
    { clipsDir }, queue, { close: async () => undefined }, ytdlpCookies,
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  const alicePrep = await service.resolveForGet('alice-clip', 'alice', url, 10, 20);
  const bobPrep = await service.resolveForGet('bob-clip', 'bob', url, 10, 20);
  assert.equal(alicePrep.sourcePrep?.status, 'preparing');
  assert.equal(bobPrep.sourcePrep?.status, 'preparing');

  for (let i = 0; i < 100 && payloads.length < 2; i++) {
    await new Promise((done) => setTimeout(done, 5));
  }
  assert.equal(payloads.length, 2);
  assert.deepEqual(
    payloads.map((p) => p.ytdlpCookiesEncrypted).sort(),
    ['cookies-alice', 'cookies-bob'],
  );

  releaseJobs();
  let aliceReady = await service.resolveForGet('alice-clip', 'alice', url, 10, 20);
  let bobReady = await service.resolveForGet('bob-clip', 'bob', url, 10, 20);
  for (let i = 0; i < 100 && (aliceReady.sourcePrep?.status !== 'ready' || bobReady.sourcePrep?.status !== 'ready'); i++) {
    await new Promise((done) => setTimeout(done, 10));
    aliceReady = await service.resolveForGet('alice-clip', 'alice', url, 10, 20);
    bobReady = await service.resolveForGet('bob-clip', 'bob', url, 10, 20);
  }
  assert.equal(aliceReady.sourcePrep?.status, 'ready');
  assert.equal(bobReady.sourcePrep?.status, 'ready');
  assert.notEqual(aliceReady.sourceUrl, bobReady.sourceUrl);

  const aliceFp = aliceReady.sourceUrl!.split('/').at(-1)!;
  const bobFp = bobReady.sourceUrl!.split('/').at(-1)!;
  assert.notEqual(aliceFp, bobFp);

  const readStreamBody = async (clipId: string, fp: string, userId: string): Promise<string> => {
    const chunks: Buffer[] = [];
    await new Promise<void>((resolveStream, rejectStream) => {
      const res = Object.assign(
        new Writable({
          write(chunk, _enc, cb) {
            chunks.push(Buffer.from(chunk));
            cb();
          },
        }),
        {
          setHeader: () => undefined,
          status: () => res,
          headersSent: false,
        },
      );
      res.on('finish', () => resolveStream());
      res.on('error', rejectStream);
      service.stream(clipId, fp, userId, undefined, res as never).catch(rejectStream);
    });
    return Buffer.concat(chunks).toString('utf8');
  };

  assert.equal(await readStreamBody('alice-clip', aliceFp, 'alice'), 'alice-private-mp4');
  assert.equal(await readStreamBody('bob-clip', bobFp, 'bob'), 'bob-private-mp4');
  await assert.rejects(service.stream('alice-clip', aliceFp, 'bob', undefined, {} as never), NotFoundException);
  await assert.rejects(service.stream('bob-clip', aliceFp, 'bob', undefined, {} as never), NotFoundException);
  await assert.rejects(service.stream('bob-clip', bobFp, 'alice', undefined, {} as never), NotFoundException);
});

test('same-owner GET and retry coalesce flights and hit Rust-shaped scoped primary and secondary seeds', async (t) => {
  const { rm } = await import('node:fs/promises');
  const clipsDir = await mkdtemp(join(tmpdir(), 'same-owner-sharing-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));

  const seedUrl = 'https://youtube.test/v';
  const scope = workspaceScopeId('owner');
  const primarySeedFp = await writeScopedCacheEntry(clipsDir, {
    url: seedUrl,
    startSec: 1.125,
    endSec: 9.25,
    workspaceScope: scope,
    bytes: 'rust-primary-seed',
  });
  const secondarySeedFp = await writeScopedCacheEntry(clipsDir, {
    url: seedUrl,
    startSec: 1.125,
    endSec: 9.25,
    secondaryClipId: 'b1',
    workspaceScope: scope,
    bytes: 'rust-secondary-seed',
  });
  assert.equal(primarySeedFp, '6155acea5690c8b25423b7723349505c');
  assert.equal(secondarySeedFp, '65be1122a43b49e1cd507fa86b5e35cb');

  let releaseFlight: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { releaseFlight = resolve; });
  const stub = stubQueue(async (data) => {
    await gate;
    const staged = join(clipsDir, data.outPath);
    await mkdir(join(staged, '..'), { recursive: true });
    await writeFile(staged, 'coalesced-bytes');
    return { file: data.outPath, durationSec: 40, width: 1280, height: 720 };
  });
  const service = new ClipEditorSourceService(...[
    { clipsDir }, stub.queue, stub.events,
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  const exactPrimary = await service.resolveForGet('clip-1', 'owner', seedUrl, 1.125, 9.25);
  assert.equal(exactPrimary.sourceUrl, editorSourceStreamPath('clip-1', primarySeedFp));
  const exactSecondary = await service.resolveForGet('clip-1', 'owner', seedUrl, 1.125, 9.25, 'b1');
  assert.equal(exactSecondary.sourceUrl, editorSourceStreamPath('clip-1', secondarySeedFp));
  const coveringWorkspace = await service.resolveForGet(
    scope, 'owner', seedUrl, 2, 8, undefined, workspaceSourceStreamPath,
  );
  assert.equal(coveringWorkspace.sourceUrl, workspaceSourceStreamPath(primarySeedFp));
  const coveringSecondary = await service.resolveForGet('clip-2', 'owner', seedUrl, 2, 8, 'b1');
  assert.equal(coveringSecondary.sourceUrl, editorSourceStreamPath('clip-2', primarySeedFp));
  assert.equal(stub.calls.length, 0);

  const liveUrl = 'https://youtube.test/live-coalesce';
  const g1 = await service.resolveForGet('clip-a', 'owner', liveUrl, 10, 25);
  const g2 = await service.resolveForGet('clip-b', 'owner', liveUrl, 12, 20);
  const r1 = await service.retryPrepare('clip-a', 'owner', liveUrl, 10, 25);
  const rWs = await service.retryPrepare(scope, 'owner', liveUrl, 11, 22, undefined, workspaceSourceStreamPath);
  assert.equal(g1.sourcePrep?.status, 'preparing');
  assert.equal(g2.sourcePrep?.status, 'preparing');
  assert.equal(r1.status, 'preparing');
  assert.equal(rWs.sourcePrep?.status, 'preparing');
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(stub.calls.length, 1);

  releaseFlight();
  let settled = await service.resolveForGet('clip-a', 'owner', liveUrl, 10, 25);
  for (let i = 0; i < 100 && settled.sourcePrep?.status !== 'ready'; i++) {
    await new Promise((done) => setTimeout(done, 10));
    settled = await service.resolveForGet('clip-a', 'owner', liveUrl, 10, 25);
  }
  assert.equal(settled.sourcePrep?.status, 'ready');
  assert.equal((await service.resolveForGet('clip-b', 'owner', liveUrl, 12, 20)).sourcePrep?.status, 'ready');
  assert.equal(
    (await service.resolveForGet(scope, 'owner', liveUrl, 11, 22, undefined, workspaceSourceStreamPath)).sourcePrep?.status,
    'ready',
  );
  assert.equal(stub.calls.length, 1);
});

test('ordinary primary allows >900s and >1800s capped hits while workspace and secondary allow 900s and reject >900s entries and flights', async (t) => {
  const { rm } = await import('node:fs/promises');
  const clipsDir = await mkdtemp(join(tmpdir(), 'span-bounds-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const scope = workspaceScopeId('owner');

  const wideUrl = 'https://youtube.test/wide-1200';
  const wideFp = await writeScopedCacheEntry(clipsDir, {
    url: wideUrl,
    startSec: 0,
    endSec: 1200,
    workspaceScope: scope,
    durationSec: 1200,
  });

  const cappedUrl = 'https://youtube.test/wide-2400';
  const cappedFp = await writeScopedCacheEntry(clipsDir, {
    url: cappedUrl,
    startSec: 0,
    endSec: 1800,
    workspaceScope: scope,
    durationSec: 1800,
  });

  // Container muxing and ms rounding can push a 900s slice slightly past 900.0.
  const toleranceUrl = 'https://youtube.test/tolerance-900';
  const toleranceFp = await writeScopedCacheEntry(clipsDir, {
    url: toleranceUrl,
    startSec: 65.15,
    endSec: 965.151,
    workspaceScope: scope,
    durationSec: 900.4,
  });

  const queued: { url: string; startSec: number; endSec: number }[] = [];
  const queue = {
    add: async (_name: string, data: { url: string; startSec: number; endSec: number }) => {
      queued.push(data);
      return {
        waitUntilFinished: () => new Promise(() => undefined),
        getState: async () => 'active',
        remove: async () => undefined,
      };
    },
  };
  const service = new ClipEditorSourceService(...[
    { clipsDir }, queue, { close: async () => undefined },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  const primaryWide = await service.resolveForGet('clip-1', 'owner', wideUrl, 10, 1050);
  assert.equal(primaryWide.sourceUrl, editorSourceStreamPath('clip-1', wideFp));
  assert.equal(primaryWide.sourcePrep?.status, 'ready');

  const primaryCapped = await service.resolveForGet('clip-1', 'owner', cappedUrl, 0, 2400);
  assert.equal(primaryCapped.sourceUrl, editorSourceStreamPath('clip-1', cappedFp));
  assert.equal(primaryCapped.sourcePrep?.status, 'ready');

  const wsTolerance = await service.resolveForGet(
    scope, 'owner', toleranceUrl, 65.15, 965.15, undefined, workspaceSourceStreamPath,
  );
  assert.equal(wsTolerance.sourceUrl, workspaceSourceStreamPath(toleranceFp));
  const secTolerance = await service.resolveForGet('clip-1', 'owner', toleranceUrl, 65.15, 965.15, 'b1');
  assert.equal(secTolerance.sourceUrl, editorSourceStreamPath('clip-1', toleranceFp));
  assert.equal(queued.length, 0);

  const wsRejectDisk = await service.resolveForGet(
    scope, 'owner', wideUrl, 10, 50, undefined, workspaceSourceStreamPath,
  );
  assert.equal(wsRejectDisk.sourceUrl, null);
  assert.equal(wsRejectDisk.sourcePrep?.status, 'preparing');

  const secRejectDisk = await service.resolveForGet('clip-1', 'owner', wideUrl, 60, 90, 'b1');
  assert.equal(secRejectDisk.sourceUrl, null);
  assert.equal(secRejectDisk.sourcePrep?.status, 'preparing');

  for (let i = 0; i < 50 && queued.length < 2; i++) await new Promise((done) => setTimeout(done, 5));
  assert.equal(queued.length, 2);
  for (const job of queued) assert.ok(job.endSec - job.startSec <= 900);

  const flightService = new ClipEditorSourceService(...[
    { clipsDir }, queue, { close: async () => undefined },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);
  queued.length = 0;
  const flightUrl = 'https://youtube.test/active-wide-flight';
  await flightService.resolveForGet('clip-wide', 'owner', flightUrl, 0, 1200);
  for (let i = 0; i < 50 && queued.length < 1; i++) await new Promise((done) => setTimeout(done, 5));
  assert.equal(queued.length, 1);
  assert.deepEqual([queued[0].startSec, queued[0].endSec], [0, 1200]);

  await flightService.resolveForGet('clip-wide-2', 'owner', flightUrl, 50, 1000);
  await new Promise((done) => setTimeout(done, 15));
  assert.equal(queued.length, 1, 'second ordinary primary coalesces onto >900s flight');

  await flightService.resolveForGet(scope, 'owner', flightUrl, 20, 60, undefined, workspaceSourceStreamPath);
  for (let i = 0; i < 50 && queued.length < 2; i++) await new Promise((done) => setTimeout(done, 5));
  assert.equal(queued.length, 2, 'workspace preview rejects >900s active flight');
  assert.deepEqual([queued[1].startSec, queued[1].endSec], [5, 75]);

  await flightService.resolveForGet('clip-wide', 'owner', flightUrl, 100, 150, 'b1');
  for (let i = 0; i < 50 && queued.length < 3; i++) await new Promise((done) => setTimeout(done, 5));
  assert.equal(queued.length, 3, 'secondary preview rejects >900s active flight');
  assert.deepEqual([queued[2].startSec, queued[2].endSec], [100, 150]);
});

test('cache scan and prune preserve .locks, .seed-*, and fresh .tmp-* while sweeping expired .tmp-* and capping hex entries', async (t) => {
  const { rm } = await import('node:fs/promises');
  const clipsDir = await mkdtemp(join(tmpdir(), 'dot-dir-prune-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const cacheRoot = join(clipsDir, '.editor-source', 'cache');
  await mkdir(cacheRoot, { recursive: true });

  const oldDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
  for (const dotDir of ['.locks', '.seed-inflight', '.tmp-expired']) {
    const dir = join(cacheRoot, dotDir);
    await mkdir(dir, { recursive: true });
    const inner = join(dir, dotDir === '.locks' ? 'ab.lock' : 'source.mp4');
    await writeFile(inner, 'internal');
    await utimes(inner, oldDate, oldDate);
    await utimes(dir, oldDate, oldDate);
  }
  const freshTmp = join(cacheRoot, '.tmp-fresh');
  await mkdir(freshTmp, { recursive: true });
  await writeFile(join(freshTmp, 'source.mp4'), 'active-staging');

  const baseTime = Date.now() - 10_000;
  const legacyFp = await writeScopedCacheEntry(clipsDir, {
    url: 'https://youtube.test/legacy-oldest',
    startSec: 0,
    endSec: 10,
  });
  const legacyTime = new Date(baseTime);
  await utimes(join(cacheRoot, legacyFp, 'source.mp4'), legacyTime, legacyTime);

  const retainedHex: string[] = [];
  const scope = workspaceScopeId('owner');
  for (let i = 1; i <= 64; i++) {
    const fp = await writeScopedCacheEntry(clipsDir, {
      url: `https://youtube.test/video-${i}`,
      startSec: 0,
      endSec: 10,
      workspaceScope: scope,
    });
    const mtime = new Date(baseTime + i * 100);
    await utimes(join(cacheRoot, fp, 'source.mp4'), mtime, mtime);
    retainedHex.push(fp);
  }

  const stub = stubQueue();
  const service = new ClipEditorSourceService(...[
    { clipsDir }, stub.queue, stub.events,
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  const hit = await service.resolveForGet('clip-1', 'owner', 'https://youtube.test/video-64', 2, 8);
  assert.equal(hit.sourcePrep?.status, 'ready');

  const remaining = await readdir(cacheRoot);
  for (const dotDir of ['.locks', '.seed-inflight', '.tmp-fresh']) {
    assert.ok(remaining.includes(dotDir), `${dotDir} must never be deleted by pruning`);
  }
  assert.ok(!remaining.includes('.tmp-expired'), 'expired .tmp-* orphan directory must be swept');
  assert.ok(!remaining.includes(legacyFp), 'oldest hex entry (legacy unscoped) must be evicted at 64-entry cap');
  const hexRemaining = remaining.filter((name) => /^[a-f0-9]{32}$/.test(name)).sort();
  assert.deepEqual(hexRemaining, retainedHex.sort());

  const cacheIndex = (service as unknown as { cacheIndex: Map<string, unknown> }).cacheIndex;
  for (const dotDir of ['.locks', '.seed-inflight', '.tmp-fresh', '.tmp-expired']) {
    assert.equal(cacheIndex.has(dotDir), false);
  }
});

test('atomic directory publish adopts pre-existing valid same-owner winner and fails closed on mismatched collision', async (t) => {
  const { rm } = await import('node:fs/promises');
  const clipsDir = await mkdtemp(join(tmpdir(), 'atomic-publish-race-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const scope = workspaceScopeId('owner');

  const raceUrl = 'https://youtube.test/valid-race';
  const [dlStart, dlEnd] = paddedDownloadRange(10, 20);
  const raceFp = sourceFingerprint(raceUrl, dlStart, dlEnd, undefined, scope);

  const conflictUrl = 'https://youtube.test/conflict-race';
  const conflictFp = sourceFingerprint(conflictUrl, dlStart, dlEnd, undefined, scope);

  const queue = {
    add: async (_name: string, data: { url: string; outPath: string }) => ({
      waitUntilFinished: async () => {
        if (data.url === raceUrl) {
          await writeScopedCacheEntry(clipsDir, {
            url: raceUrl,
            startSec: dlStart,
            endSec: dlEnd,
            workspaceScope: scope,
            bytes: 'rust-seed-winner-bytes',
          });
        } else {
          await writeScopedCacheEntry(clipsDir, {
            url: conflictUrl,
            startSec: dlStart,
            endSec: dlEnd,
            workspaceScope: workspaceScopeId('other'),
            fingerprintOverride: conflictFp,
            bytes: 'foreign-collision-bytes',
          });
        }
        const staged = join(clipsDir, data.outPath);
        await mkdir(join(staged, '..'), { recursive: true });
        await writeFile(staged, 'api-worker-staged-bytes');
        return { file: data.outPath, durationSec: dlEnd - dlStart, width: 1280, height: 720 };
      },
      getState: async () => 'completed',
      remove: async () => undefined,
    }),
  };

  const service = new ClipEditorSourceService(...[
    { clipsDir }, queue, { close: async () => undefined },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  await service.resolveForGet('clip-race', 'owner', raceUrl, 10, 20);
  let adopted = await service.resolveForGet('clip-race', 'owner', raceUrl, 10, 20);
  for (let i = 0; i < 100 && adopted.sourcePrep?.status === 'preparing'; i++) {
    await new Promise((done) => setTimeout(done, 10));
    adopted = await service.resolveForGet('clip-race', 'owner', raceUrl, 10, 20);
  }
  assert.equal(adopted.sourcePrep?.status, 'ready');
  assert.equal(adopted.sourceUrl, editorSourceStreamPath('clip-race', raceFp));
  assert.equal(
    await readFile(join(clipsDir, '.editor-source', 'cache', raceFp, 'source.mp4'), 'utf8'),
    'rust-seed-winner-bytes',
  );

  await service.resolveForGet('clip-conflict', 'owner', conflictUrl, 10, 20);
  let conflicted = await service.resolveForGet('clip-conflict', 'owner', conflictUrl, 10, 20);
  for (let i = 0; i < 100 && conflicted.sourcePrep?.status === 'preparing'; i++) {
    await new Promise((done) => setTimeout(done, 10));
    conflicted = await service.resolveForGet('clip-conflict', 'owner', conflictUrl, 10, 20);
  }
  assert.equal(conflicted.sourcePrep?.status, 'failed');
  assert.equal(conflicted.sourceUrl, null);
  assert.equal(
    await readFile(join(clipsDir, '.editor-source', 'cache', conflictFp, 'source.mp4'), 'utf8'),
    'foreign-collision-bytes',
  );

  const cacheEntries = await readdir(join(clipsDir, '.editor-source', 'cache'));
  assert.equal(cacheEntries.some((entry) => entry.startsWith('.tmp-')), false);
});

test('warm-index lookups and previously-ready streams revalidate on-disk meta.json and invalidate stale bindings', async (t) => {
  const { rm, unlink } = await import('node:fs/promises');
  const clipsDir = await mkdtemp(join(tmpdir(), 'warm-revalidate-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const scope = workspaceScopeId('owner');
  const otherScope = workspaceScopeId('other');

  const exactUrl = 'https://youtube.test/warm-exact';
  const exactFp = await writeScopedCacheEntry(clipsDir, {
    url: exactUrl, startSec: 1, endSec: 9, workspaceScope: scope, bytes: 'exact-bytes',
  });

  const coverUrl = 'https://youtube.test/warm-cover';
  const coverFp = await writeScopedCacheEntry(clipsDir, {
    url: coverUrl, startSec: 0, endSec: 30, workspaceScope: scope, bytes: 'cover-bytes',
  });

  const cappedUrl = 'https://youtube.test/warm-capped';
  const cappedFp = await writeScopedCacheEntry(clipsDir, {
    url: cappedUrl, startSec: 0, endSec: 1800, workspaceScope: scope, bytes: 'capped-bytes',
  });

  const streamDeleteUrl = 'https://youtube.test/stream-delete';
  const streamDeleteFp = await writeScopedCacheEntry(clipsDir, {
    url: streamDeleteUrl, startSec: 2, endSec: 8, workspaceScope: scope, bytes: 'stream-delete-bytes',
  });

  const streamTamperUrl = 'https://youtube.test/stream-tamper';
  const streamTamperFp = await writeScopedCacheEntry(clipsDir, {
    url: streamTamperUrl, startSec: 2, endSec: 8, workspaceScope: scope, bytes: 'stream-tamper-bytes',
  });

  const queued: { url: string }[] = [];
  const queue = {
    add: async (_name: string, data: { url: string }) => {
      queued.push(data);
      return {
        waitUntilFinished: () => new Promise(() => undefined),
        getState: async () => 'active',
        remove: async () => undefined,
      };
    },
  };
  const service = new ClipEditorSourceService(...[
    { clipsDir }, queue, { close: async () => undefined },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  assert.equal((await service.resolveForGet('c-exact', 'owner', exactUrl, 1, 9)).sourcePrep?.status, 'ready');
  assert.equal((await service.resolveForGet('c-cover', 'owner', coverUrl, 5, 15)).sourcePrep?.status, 'ready');
  assert.equal((await service.resolveForGet('c-capped', 'owner', cappedUrl, 0, 2400)).sourcePrep?.status, 'ready');
  assert.equal((await service.resolveForGet('c-sdel', 'owner', streamDeleteUrl, 2, 8)).sourcePrep?.status, 'ready');
  assert.equal((await service.resolveForGet('c-stamp', 'owner', streamTamperUrl, 2, 8)).sourcePrep?.status, 'ready');
  assert.equal(queued.length, 0);

  await unlink(join(clipsDir, '.editor-source', 'cache', exactFp, 'meta.json'));
  await writeFile(join(clipsDir, '.editor-source', 'cache', coverFp, 'meta.json'), JSON.stringify({
    workspaceScope: otherScope, url: coverUrl, startSec: 0, endSec: 30, keyStartSec: 0, keyEndSec: 30, durationSec: 30, reachedEof: false,
  }));
  await writeFile(join(clipsDir, '.editor-source', 'cache', cappedFp, 'meta.json'), JSON.stringify({
    workspaceScope: scope, url: 'https://youtube.test/replaced-url', startSec: 0, endSec: 1800, keyStartSec: 0, keyEndSec: 1800, durationSec: 1800, reachedEof: false,
  }));

  const missExact = await service.resolveForGet('c-exact-2', 'owner', exactUrl, 1, 9);
  assert.equal(missExact.sourceUrl, null);
  assert.equal(missExact.sourcePrep?.status, 'preparing');

  const missCover = await service.resolveForGet('c-cover-2', 'owner', coverUrl, 5, 15);
  assert.equal(missCover.sourceUrl, null);
  assert.equal(missCover.sourcePrep?.status, 'preparing');

  const states = (service as unknown as { states: Map<string, { status: string }> }).states;
  assert.equal(states.has(prepStateKey('c-cover', coverFp)), false);
  assert.equal(states.has(prepStateKey('c-exact', exactFp)), false);

  const otherMissCovering = await service.resolveForGet('other-cover', 'other', coverUrl, 5, 15);
  assert.equal(otherMissCovering.sourceUrl, null);
  assert.equal(otherMissCovering.sourcePrep?.status, 'preparing');
  const otherMissExact = await service.resolveForGet('other-exact', 'other', coverUrl, 0, 30);
  assert.equal(otherMissExact.sourceUrl, null);
  assert.equal(otherMissExact.sourcePrep?.status, 'preparing');
  const cacheIndex = (service as unknown as { cacheIndex: Map<string, unknown> }).cacheIndex;
  assert.equal(cacheIndex.has(coverFp), false);

  const missCapped = await service.resolveForGet('c-capped-2', 'owner', cappedUrl, 0, 2400);
  assert.equal(missCapped.sourceUrl, null);
  assert.equal(missCapped.sourcePrep?.status, 'preparing');
  assert.equal(states.has(prepStateKey('c-capped', cappedFp)), false);

  await unlink(join(clipsDir, '.editor-source', 'cache', streamDeleteFp, 'meta.json'));
  await writeFile(join(clipsDir, '.editor-source', 'cache', streamTamperFp, 'meta.json'), JSON.stringify({
    workspaceScope: otherScope, url: streamTamperUrl, startSec: 2, endSec: 8, keyStartSec: 2, keyEndSec: 8, durationSec: 6, reachedEof: false,
  }));

  await assert.rejects(
    service.stream('c-sdel', streamDeleteFp, 'owner', undefined, {} as never),
    NotFoundException,
  );
  await assert.rejects(
    service.stream('c-stamp', streamTamperFp, 'owner', undefined, {} as never),
    NotFoundException,
  );

  assert.equal(states.has(prepStateKey('c-sdel', streamDeleteFp)), false);
  assert.equal(states.has(prepStateKey('c-stamp', streamTamperFp)), false);

  const afterDelResolve = await service.resolveForGet('c-sdel', 'owner', streamDeleteUrl, 2, 8);
  assert.equal(afterDelResolve.sourceUrl, null);
  assert.equal(afterDelResolve.sourcePrep?.status, 'preparing');

  const afterTamperResolve = await service.resolveForGet('c-stamp', 'owner', streamTamperUrl, 2, 8);
  assert.equal(afterTamperResolve.sourceUrl, null);
  assert.equal(afterTamperResolve.sourcePrep?.status, 'preparing');
});

test('bounded prepares settle terminally as failed on oversized worker output or oversized rename-conflict winner without loop-downloading', async (t) => {
  const { rm } = await import('node:fs/promises');
  const clipsDir = await mkdtemp(join(tmpdir(), 'bounded-oversized-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const scope = workspaceScopeId('owner');

  const oversizedWorkerUrl = 'https://youtube.test/oversized-worker';
  const oversizedWinnerUrl = 'https://youtube.test/oversized-winner';
  const winnerFp = sourceFingerprint(oversizedWinnerUrl, 0, 900, 'b1', scope);

  const jobCounts = new Map<string, number>();
  const queue = {
    add: async (_name: string, data: { url: string; outPath: string }) => {
      jobCounts.set(data.url, (jobCounts.get(data.url) ?? 0) + 1);
      return {
        waitUntilFinished: async () => {
          const staged = join(clipsDir, data.outPath);
          await mkdir(join(staged, '..'), { recursive: true });
          if (data.url === oversizedWorkerUrl) {
            await writeFile(staged, 'oversized-worker-mp4');
            return { file: data.outPath, durationSec: 905, width: 1280, height: 720 };
          }
          await writeScopedCacheEntry(clipsDir, {
            url: oversizedWinnerUrl,
            startSec: 0,
            endSec: 900,
            secondaryClipId: 'b1',
            workspaceScope: scope,
            durationSec: 920,
            bytes: 'existing-oversized-winner-mp4',
            fingerprintOverride: winnerFp,
          });
          await writeFile(staged, 'compliant-staged-mp4');
          return { file: data.outPath, durationSec: 900, width: 1280, height: 720 };
        },
        getState: async () => 'completed',
        remove: async () => undefined,
      };
    },
  };

  const service = new ClipEditorSourceService(...[
    { clipsDir }, queue, { close: async () => undefined },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  await service.resolveForGet(scope, 'owner', oversizedWorkerUrl, 0, 900, undefined, workspaceSourceStreamPath);
  let wsPoll = await service.resolveForGet(scope, 'owner', oversizedWorkerUrl, 0, 900, undefined, workspaceSourceStreamPath);
  for (let i = 0; i < 100 && wsPoll.sourcePrep?.status === 'preparing'; i++) {
    await new Promise((done) => setTimeout(done, 10));
    wsPoll = await service.resolveForGet(scope, 'owner', oversizedWorkerUrl, 0, 900, undefined, workspaceSourceStreamPath);
  }
  assert.equal(wsPoll.sourcePrep?.status, 'failed');
  assert.equal(wsPoll.sourceUrl, null);
  const wsRepeatPoll = await service.resolveForGet(scope, 'owner', oversizedWorkerUrl, 0, 900, undefined, workspaceSourceStreamPath);
  assert.equal(wsRepeatPoll.sourcePrep?.status, 'failed');
  assert.equal(jobCounts.get(oversizedWorkerUrl), 1, 'subsequent polling must not re-enqueue oversized bounded prepare');
  const workerFp = sourceFingerprint(oversizedWorkerUrl, 0, 900, undefined, scope);
  await assert.rejects(stat(join(clipsDir, '.editor-source', 'cache', workerFp)), { code: 'ENOENT' });

  await service.resolveForGet('clip-sec', 'owner', oversizedWinnerUrl, 0, 900, 'b1');
  let secPoll = await service.resolveForGet('clip-sec', 'owner', oversizedWinnerUrl, 0, 900, 'b1');
  for (let i = 0; i < 100 && secPoll.sourcePrep?.status === 'preparing'; i++) {
    await new Promise((done) => setTimeout(done, 10));
    secPoll = await service.resolveForGet('clip-sec', 'owner', oversizedWinnerUrl, 0, 900, 'b1');
  }
  assert.equal(secPoll.sourcePrep?.status, 'failed');
  assert.equal(secPoll.sourceUrl, null);
  const secRepeatPoll = await service.resolveForGet('clip-sec', 'owner', oversizedWinnerUrl, 0, 900, 'b1');
  assert.equal(secRepeatPoll.sourcePrep?.status, 'failed');
  assert.equal(jobCounts.get(oversizedWinnerUrl), 1, 'subsequent polling must not loop-download on oversized winner');
  assert.equal(
    await readFile(join(clipsDir, '.editor-source', 'cache', winnerFp, 'source.mp4'), 'utf8'),
    'existing-oversized-winner-mp4',
  );
  const cacheEntries = await readdir(join(clipsDir, '.editor-source', 'cache'));
  assert.equal(cacheEntries.some((entry) => entry.startsWith('.tmp-')), false);
});

test('directory generation swap during validation, symlinks outside cache root, and pre-handoff client disconnect close handles and preserve media outside cache', async (t) => {
  const { rename, rm, symlink } = await import('node:fs/promises');
  const { EventEmitter } = await import('node:events');
  const clipsDir = await mkdtemp(join(tmpdir(), 'generation-symlink-disconnect-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const scope = workspaceScopeId('owner');

  const queue = {
    add: async () => ({
      waitUntilFinished: () => new Promise(() => undefined),
      getState: async () => 'active',
      remove: async () => undefined,
    }),
  };
  const service = new ClipEditorSourceService(...[
    { clipsDir }, queue, { close: async () => undefined },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  const preciousDir = join(clipsDir, 'media', 'owner');
  await mkdir(preciousDir, { recursive: true });
  const preciousFile = join(preciousDir, 'precious.mp4');
  await writeFile(preciousFile, 'precious-user-upload');
  const expiredDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
  await utimes(preciousFile, expiredDate, expiredDate);

  const symlinkUrl = 'https://youtube.test/symlink-escape';
  const symlinkFp = sourceFingerprint(symlinkUrl, 1, 9, undefined, scope);
  const symlinkCacheDir = join(clipsDir, '.editor-source', 'cache', symlinkFp);
  await mkdir(symlinkCacheDir, { recursive: true });
  await symlink(preciousFile, join(symlinkCacheDir, 'source.mp4'));
  await writeFile(join(symlinkCacheDir, 'meta.json'), JSON.stringify({
    workspaceScope: scope,
    url: symlinkUrl,
    startSec: 1,
    endSec: 9,
    keyStartSec: 1,
    keyEndSec: 9,
    durationSec: 8,
    reachedEof: false,
  }));

  const symlinkResolve = await service.resolveForGet('clip-sym', 'owner', symlinkUrl, 1, 9);
  assert.equal(symlinkResolve.sourceUrl, null);
  assert.equal(symlinkResolve.sourcePrep?.status, 'preparing');
  assert.equal(await readFile(preciousFile, 'utf8'), 'precious-user-upload');

  const dirSymlinkUrl = 'https://youtube.test/dir-symlink-escape';
  const dirSymlinkFp = sourceFingerprint(dirSymlinkUrl, 1, 9, undefined, scope);
  await symlink(preciousDir, join(clipsDir, '.editor-source', 'cache', dirSymlinkFp));
  const dirSymlinkResolve = await service.resolveForGet('clip-dir-sym', 'owner', dirSymlinkUrl, 1, 9);
  assert.equal(dirSymlinkResolve.sourceUrl, null);
  assert.equal(dirSymlinkResolve.sourcePrep?.status, 'preparing');
  assert.equal(await readFile(preciousFile, 'utf8'), 'precious-user-upload');

  const swapUrl = 'https://youtube.test/generation-swap';
  const swapFp = await writeScopedCacheEntry(clipsDir, {
    url: swapUrl, startSec: 2, endSec: 10, workspaceScope: scope, bytes: 'gen-1-bytes',
  });
  const swapReady = await service.resolveForGet('clip-swap', 'owner', swapUrl, 2, 10);
  assert.equal(swapReady.sourcePrep?.status, 'ready');

  const internal = service as unknown as {
    resolveCacheEntryDir: (fp: string) => Promise<{ cacheRoot: string; entryDir: string; dirStat: unknown } | null>;
    openValidatedCacheStream: (
      fp: string, ws: string, url: string, bounded: boolean,
    ) => Promise<{ handle: { close: () => Promise<void>; createReadStream: (opts?: object) => unknown }; size: number } | null>;
  };
  const origResolveDir = internal.resolveCacheEntryDir.bind(service);
  let resolveCalls = 0;
  internal.resolveCacheEntryDir = async (fp: string) => {
    resolveCalls++;
    if (fp === swapFp && resolveCalls === 2) {
      const cacheRoot = join(clipsDir, '.editor-source', 'cache');
      const target = join(cacheRoot, swapFp);
      const oldGen = join(cacheRoot, '.tmp-old-gen');
      const nextGen = join(cacheRoot, '.tmp-next-gen');
      await mkdir(nextGen, { recursive: true });
      await writeFile(join(nextGen, 'source.mp4'), 'gen-2-bytes');
      await writeFile(join(nextGen, 'meta.json'), JSON.stringify({
        workspaceScope: scope,
        url: swapUrl,
        startSec: 2,
        endSec: 10,
        keyStartSec: 2,
        keyEndSec: 10,
        durationSec: 8,
        reachedEof: false,
      }));
      await rename(target, oldGen);
      await rename(nextGen, target);
      await rm(oldGen, { recursive: true, force: true });
    }
    return origResolveDir(fp);
  };
  await assert.rejects(
    service.stream('clip-swap', swapFp, 'owner', undefined, new Writable({ write(_c, _e, cb) { cb(); } }) as never),
    NotFoundException,
  );
  internal.resolveCacheEntryDir = origResolveDir;

  const disconnectUrl = 'https://youtube.test/disconnect-before-handoff';
  const disconnectFp = await writeScopedCacheEntry(clipsDir, {
    url: disconnectUrl, startSec: 1, endSec: 7, workspaceScope: scope, bytes: 'disconnect-mp4-bytes',
  });
  const disconnectReady = await service.resolveForGet('clip-disc', 'owner', disconnectUrl, 1, 7);
  assert.equal(disconnectReady.sourcePrep?.status, 'ready');

  const origOpenStream = internal.openValidatedCacheStream.bind(service);
  let closeCount = 0;
  let createStreamCount = 0;
  const disconnectingRes = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    setHeader: () => undefined,
    status: () => disconnectingRes,
    end: () => undefined,
    destroy: () => { disconnectingRes.destroyed = true; },
  });
  internal.openValidatedCacheStream = async (fp, ws, url, bounded) => {
    const opened = await origOpenStream(fp, ws, url, bounded);
    if (!opened) return null;
    const origClose = opened.handle.close.bind(opened.handle);
    const origCreate = opened.handle.createReadStream.bind(opened.handle);
    opened.handle.close = async () => {
      closeCount++;
      return origClose();
    };
    opened.handle.createReadStream = (opts?: object) => {
      createStreamCount++;
      return origCreate(opts);
    };
    disconnectingRes.destroyed = true;
    disconnectingRes.emit('close');
    return opened;
  };

  await service.stream('clip-disc', disconnectFp, 'owner', undefined, disconnectingRes as never);
  assert.equal(closeCount, 1, 'opened FileHandle must be closed when client disconnects during validation');
  assert.equal(createStreamCount, 0, 'ReadStream must not be created after pre-handoff disconnect');

  const socketDisconnectedRes = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    socket: { destroyed: false },
    setHeader: () => undefined,
    status: () => socketDisconnectedRes,
    end: () => undefined,
    destroy: () => { socketDisconnectedRes.destroyed = true; },
  });
  internal.openValidatedCacheStream = async (fp, ws, url, bounded) => {
    const opened = await origOpenStream(fp, ws, url, bounded);
    if (!opened) return null;
    const origClose = opened.handle.close.bind(opened.handle);
    const origCreate = opened.handle.createReadStream.bind(opened.handle);
    opened.handle.close = async () => {
      closeCount++;
      return origClose();
    };
    opened.handle.createReadStream = (opts?: object) => {
      createStreamCount++;
      return origCreate(opts);
    };
    socketDisconnectedRes.socket.destroyed = true;
    return opened;
  };
  await service.stream('clip-disc', disconnectFp, 'owner', undefined, socketDisconnectedRes as never);
  assert.equal(closeCount, 2, 'opened FileHandle must close when res.socket is destroyed before handoff');
  assert.equal(createStreamCount, 0, 'ReadStream must not be created when res.socket is destroyed');
  internal.openValidatedCacheStream = origOpenStream;

  const { createServer, request } = await import('node:http');
  const server = createServer((req, res) => {
    req.resume();
    req.once('end', () => {
      setImmediate(() => {
        assert.equal(req.destroyed, true, 'consumed IncomingMessage body marks req.destroyed on Node 22+');
        Object.assign(res, {
          status(code: number) {
            res.statusCode = code;
            return res;
          },
        });
        void service.stream('clip-disc', disconnectFp, 'owner', req.headers.range, res as never);
      });
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const streamedHttp = await new Promise<{ statusCode: number; body: string }>((done, reject) => {
    const clientReq = request({
      host: '127.0.0.1',
      port: address.port,
      method: 'GET',
      path: '/preview',
      headers: { 'content-type': 'application/json', 'content-length': '0' },
    }, (clientRes) => {
      const chunks: Buffer[] = [];
      clientRes.on('data', (chunk: Buffer) => chunks.push(chunk));
      clientRes.on('end', () => done({
        statusCode: clientRes.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    clientReq.on('error', reject);
    clientReq.end();
  });
  assert.equal(streamedHttp.statusCode, 200);
  assert.equal(streamedHttp.body, 'disconnect-mp4-bytes');
});

test('pre-upgrade same-owner secondary and EOF-clamped primary entries regenerate atomically while foreign conflicts fail closed and staging root rejects symlinks', async (t) => {
  const { rm, symlink } = await import('node:fs/promises');
  const clipsDir = await mkdtemp(join(tmpdir(), 'pre-upgrade-regenerate-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const scope = workspaceScopeId('owner');
  const otherScope = workspaceScopeId('other');

  const secUrl = 'https://youtube.test/pre-upgrade-broll';
  const secFp = sourceFingerprint(secUrl, 1, 11, 'broll', scope);
  await writeScopedCacheEntry(clipsDir, {
    url: secUrl,
    startSec: 1,
    endSec: 11,
    secondaryClipId: 'broll',
    workspaceScope: scope,
    bytes: 'stale-preupgrade-secondary-mp4',
    fingerprintOverride: secFp,
    rawMeta: JSON.stringify({
      workspaceScope: scope,
      url: secUrl,
      startSec: 1,
      endSec: 11,
      durationSec: 10,
      reachedEof: false,
    }),
  });

  const primUrl = 'https://youtube.test/pre-upgrade-eof-primary';
  const [primDlStart, primDlEnd] = paddedDownloadRange(10, 30);
  const primFp = sourceFingerprint(primUrl, primDlStart, primDlEnd, undefined, scope);
  await writeScopedCacheEntry(clipsDir, {
    url: primUrl,
    startSec: primDlStart,
    endSec: 18,
    workspaceScope: scope,
    bytes: 'stale-preupgrade-primary-mp4',
    fingerprintOverride: primFp,
    rawMeta: JSON.stringify({
      workspaceScope: scope,
      url: primUrl,
      startSec: primDlStart,
      endSec: 18,
      durationSec: 18,
      reachedEof: true,
    }),
  });

  const foreignUrl = 'https://youtube.test/pre-upgrade-foreign-conflict';
  const foreignFp = sourceFingerprint(foreignUrl, 1, 11, 'broll', scope);
  await writeScopedCacheEntry(clipsDir, {
    url: foreignUrl,
    startSec: 1,
    endSec: 11,
    workspaceScope: otherScope,
    bytes: 'foreign-preupgrade-bytes',
    fingerprintOverride: foreignFp,
    rawMeta: JSON.stringify({
      workspaceScope: otherScope,
      url: foreignUrl,
      startSec: 1,
      endSec: 11,
      durationSec: 10,
      reachedEof: false,
    }),
  });

  const downloads = new Map<string, number>();
  const queue = {
    add: async (_name: string, data: { url: string; outPath: string }) => {
      downloads.set(data.url, (downloads.get(data.url) ?? 0) + 1);
      return {
        waitUntilFinished: async () => {
          const staged = join(clipsDir, data.outPath);
          await mkdir(join(staged, '..'), { recursive: true });
          if (data.url === secUrl) {
            await writeFile(staged, 'fresh-secondary-mp4');
            return { file: data.outPath, durationSec: 10, width: 1280, height: 720 };
          }
          if (data.url === primUrl) {
            await writeFile(staged, 'fresh-primary-mp4');
            return { file: data.outPath, durationSec: 22, width: 1280, height: 720, reachedEof: true };
          }
          await writeFile(staged, 'attacker-replacement-mp4');
          return { file: data.outPath, durationSec: 10, width: 1280, height: 720 };
        },
        getState: async () => 'completed',
        remove: async () => undefined,
      };
    },
  };
  const service = new ClipEditorSourceService(...[
    { clipsDir }, queue, { close: async () => undefined },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  const collectStreamBody = async (clipId: string, fp: string): Promise<string> => {
    const chunks: Buffer[] = [];
    await new Promise<void>((done, reject) => {
      const sink = Object.assign(new Writable({
        write(chunk, _enc, cb) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          cb();
        },
      }), {
        headersSent: false,
        setHeader: () => undefined,
        status: () => sink,
      });
      sink.once('finish', () => done());
      sink.once('error', reject);
      service.stream(clipId, fp, 'owner', undefined, sink as never).catch(reject);
    });
    return Buffer.concat(chunks).toString('utf8');
  };

  let secState = await service.resolveForGet('clip-pre-sec', 'owner', secUrl, 1, 11, 'broll');
  assert.equal(secState.sourcePrep?.status, 'preparing');
  for (let i = 0; i < 100 && secState.sourcePrep?.status === 'preparing'; i++) {
    await new Promise((done) => setTimeout(done, 10));
    secState = await service.resolveForGet('clip-pre-sec', 'owner', secUrl, 1, 11, 'broll');
  }
  assert.equal(secState.sourcePrep?.status, 'ready');
  assert.equal(downloads.get(secUrl), 1);
  assert.equal(await collectStreamBody('clip-pre-sec', secFp), 'fresh-secondary-mp4');
  const upgradedSecMeta = JSON.parse(
    await readFile(join(clipsDir, '.editor-source', 'cache', secFp, 'meta.json'), 'utf8'),
  ) as { secondaryClipId?: string; keyStartSec?: number; keyEndSec?: number };
  assert.equal(upgradedSecMeta.secondaryClipId, 'broll');
  assert.equal(upgradedSecMeta.keyStartSec, 1);
  assert.equal(upgradedSecMeta.keyEndSec, 11);

  let primState = await service.resolveForGet('clip-pre-prim', 'owner', primUrl, 10, 30);
  assert.equal(primState.sourcePrep?.status, 'preparing');
  for (let i = 0; i < 100 && primState.sourcePrep?.status === 'preparing'; i++) {
    await new Promise((done) => setTimeout(done, 10));
    primState = await service.resolveForGet('clip-pre-prim', 'owner', primUrl, 10, 30);
  }
  assert.equal(primState.sourcePrep?.status, 'ready');
  assert.equal(downloads.get(primUrl), 1);
  assert.equal(await collectStreamBody('clip-pre-prim', primFp), 'fresh-primary-mp4');

  let foreignState = await service.resolveForGet('clip-pre-foreign', 'owner', foreignUrl, 1, 11, 'broll');
  for (let i = 0; i < 100 && foreignState.sourcePrep?.status === 'preparing'; i++) {
    await new Promise((done) => setTimeout(done, 10));
    foreignState = await service.resolveForGet('clip-pre-foreign', 'owner', foreignUrl, 1, 11, 'broll');
  }
  assert.equal(foreignState.sourcePrep?.status, 'failed');
  assert.equal(
    await readFile(join(clipsDir, '.editor-source', 'cache', foreignFp, 'source.mp4'), 'utf8'),
    'foreign-preupgrade-bytes',
  );

  const { lstat, readlink } = await import('node:fs/promises');
  const cacheRoot = join(clipsDir, '.editor-source', 'cache');

  const missingMediaUrl = 'https://youtube.test/corrupt-missing-media';
  const missingMediaFp = sourceFingerprint(missingMediaUrl, 1, 11, 'broll', scope);
  const missingMediaDir = join(cacheRoot, missingMediaFp);
  await mkdir(missingMediaDir, { recursive: true });
  await writeFile(join(missingMediaDir, 'meta.json'), JSON.stringify({
    workspaceScope: scope, url: missingMediaUrl, startSec: 1, endSec: 11, durationSec: 10, reachedEof: false,
  }));

  const emptyMediaUrl = 'https://youtube.test/corrupt-empty-media';
  const emptyMediaFp = sourceFingerprint(emptyMediaUrl, 1, 11, 'broll', scope);
  const emptyMediaDir = join(cacheRoot, emptyMediaFp);
  await mkdir(emptyMediaDir, { recursive: true });
  await writeFile(join(emptyMediaDir, 'source.mp4'), '');
  await writeFile(join(emptyMediaDir, 'meta.json'), JSON.stringify({
    workspaceScope: scope, url: emptyMediaUrl, startSec: 1, endSec: 11, durationSec: 10, reachedEof: false,
  }));

  const dirMediaUrl = 'https://youtube.test/corrupt-dir-media';
  const dirMediaFp = sourceFingerprint(dirMediaUrl, 1, 11, 'broll', scope);
  const dirMediaDir = join(cacheRoot, dirMediaFp);
  await mkdir(join(dirMediaDir, 'source.mp4'), { recursive: true });
  await writeFile(join(dirMediaDir, 'meta.json'), JSON.stringify({
    workspaceScope: scope, url: dirMediaUrl, startSec: 1, endSec: 11, durationSec: 10, reachedEof: false,
  }));

  const contradictoryKeyUrl = 'https://youtube.test/corrupt-contradictory-key';
  const contradictoryKeyFp = sourceFingerprint(contradictoryKeyUrl, 1, 11, 'broll', scope);
  const contradictoryKeyDir = join(cacheRoot, contradictoryKeyFp);
  await mkdir(contradictoryKeyDir, { recursive: true });
  await writeFile(join(contradictoryKeyDir, 'source.mp4'), 'contradictory-key-bytes');
  await writeFile(join(contradictoryKeyDir, 'meta.json'), JSON.stringify({
    workspaceScope: scope,
    url: contradictoryKeyUrl,
    startSec: 1,
    endSec: 11,
    keyStartSec: 1,
    keyEndSec: 30,
    durationSec: 10,
    reachedEof: false,
  }));

  const emptyTargetUrl = 'https://youtube.test/corrupt-empty-target-dir';
  const emptyTargetFp = sourceFingerprint(emptyTargetUrl, 1, 11, 'broll', scope);
  const emptyTargetDir = join(cacheRoot, emptyTargetFp);
  await mkdir(emptyTargetDir, { recursive: true });

  const symlinkTargetUrl = 'https://youtube.test/corrupt-target-symlink';
  const symlinkTargetFp = sourceFingerprint(symlinkTargetUrl, 1, 11, 'broll', scope);
  const symlinkTargetPath = join(cacheRoot, symlinkTargetFp);
  const danglingTarget = join(clipsDir, 'media', 'nonexistent-outside-target');
  await symlink(danglingTarget, symlinkTargetPath);

  const warnings: string[] = [];
  const svcLogger = (service as unknown as { logger: { warn: (msg: string) => void } }).logger;
  const origWarn = svcLogger.warn.bind(svcLogger);
  svcLogger.warn = (msg: string) => {
    warnings.push(String(msg));
    origWarn(msg);
  };

  for (const [label, url, fp, targetPath] of [
    ['missing-media', missingMediaUrl, missingMediaFp, missingMediaDir],
    ['empty-media', emptyMediaUrl, emptyMediaFp, emptyMediaDir],
    ['dir-media', dirMediaUrl, dirMediaFp, dirMediaDir],
    ['contradictory-key', contradictoryKeyUrl, contradictoryKeyFp, contradictoryKeyDir],
    ['empty-target-dir', emptyTargetUrl, emptyTargetFp, emptyTargetDir],
    ['target-symlink', symlinkTargetUrl, symlinkTargetFp, symlinkTargetPath],
  ] as const) {
    const beforeStat = await lstat(targetPath);
    let settled = await service.resolveForGet(`clip-${label}`, 'owner', url, 1, 11, 'broll');
    for (let i = 0; i < 100 && settled.sourcePrep?.status === 'preparing'; i++) {
      await new Promise((done) => setTimeout(done, 10));
      settled = await service.resolveForGet(`clip-${label}`, 'owner', url, 1, 11, 'broll');
    }
    assert.equal(settled.sourcePrep?.status, 'failed', `${label} must fail closed`);
    const afterStat = await lstat(targetPath);
    assert.equal(afterStat.ino, beforeStat.ino, `${label} must preserve existing target inode`);
    assert.equal(
      warnings.some((msg) => msg.includes(fp) && msg.includes('editor_source_publish_conflict')),
      true,
      `${label} must classify conflict as editor_source_publish_conflict`,
    );
  }
  svcLogger.warn = origWarn;
  assert.equal(await readFile(join(contradictoryKeyDir, 'source.mp4'), 'utf8'), 'contradictory-key-bytes');
  assert.deepEqual(await readdir(emptyTargetDir), []);
  assert.equal((await lstat(symlinkTargetPath)).isSymbolicLink(), true);
  assert.equal(await readlink(symlinkTargetPath), danglingTarget);

  const staleEvict = join(cacheRoot, '.evict-expired');
  const freshEvict = join(cacheRoot, '.evict-fresh');
  await mkdir(staleEvict, { recursive: true });
  await mkdir(freshEvict, { recursive: true });
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(staleEvict, twoHoursAgo, twoHoursAgo);

  const outsideDir = join(clipsDir, 'media', 'keep-user-folder', 'old-sub');
  await mkdir(outsideDir, { recursive: true });
  const outsideFile = join(outsideDir, 'keep.mp4');
  await writeFile(outsideFile, 'keep-outside-bytes');
  const fourHoursAgo = new Date(Date.now() - 4 * 60 * 60 * 1000);
  await utimes(outsideDir, fourHoursAgo, fourHoursAgo);
  await rm(join(clipsDir, '.editor-source', 'staging'), { recursive: true, force: true });
  await symlink(join(clipsDir, 'media', 'keep-user-folder'), join(clipsDir, '.editor-source', 'staging'));

  const internal = service as unknown as { pruneExpiredCache: () => Promise<void> };
  await internal.pruneExpiredCache();

  const remainingCacheEntries = await readdir(cacheRoot);
  assert.equal(remainingCacheEntries.includes('.evict-expired'), false);
  assert.equal(remainingCacheEntries.includes('.evict-fresh'), true);
  assert.equal(remainingCacheEntries.some((entry) => entry.startsWith('.tmp-')), false);
  assert.equal(await readFile(outsideFile, 'utf8'), 'keep-outside-bytes');
});

test('scaled wait budgets, authoritative EOF rejection, worker error classification, and legacy partial eviction', async (t) => {
  const { rm } = await import('node:fs/promises');
  const clipsDir = await mkdtemp(join(tmpdir(), 'authoritative-eof-and-errors-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const scope = workspaceScopeId('owner');

  assert.equal(editorSourceWorkerWaitMs(10, 40), (180 * 2 + 330) * 1000);
  assert.equal(editorSourceWorkerWaitMs(65.15, 965.15), (690 * 2 + 330) * 1000);
  assert.ok(editorSourceWorkerWaitMs(65.15, 965.15) >= 25 * 60 * 1000);
  assert.equal(classifyEditorSourceFailure('editor_source_error:kind=truncated stage=fallback requested=900.000 actual=251.867 source=8818.233 elapsed=150.00s'), 'truncated');
  assert.equal(classifyEditorSourceFailure('editor_source_error:kind=timeout stage=fallback'), 'timeout');
  assert.equal(classifyEditorSourceFailure('editor_source_error:kind=live_unsupported stage=direct'), 'live_unsupported');
  assert.equal(classifyEditorSourceFailure('editor_source_timeout'), 'timeout');

  const cancelledKeys: string[] = [];
  const truncatedUrl = 'https://youtube.test/truncated-251-of-900';
  const timeoutUrl = 'https://youtube.test/wait-timeout';
  const liveRejectUrl = 'https://youtube.test/worker-live-reject';
  const legacyPartialUrl = 'https://youtube.test/legacy-partial-evict';
  const legacyFp = sourceFingerprint(legacyPartialUrl, 65.15, 965.15, undefined, scope);

  await writeScopedCacheEntry(clipsDir, {
    url: legacyPartialUrl,
    startSec: 65.15,
    endSec: 317.017,
    workspaceScope: scope,
    fingerprintOverride: legacyFp,
    bytes: 'legacy-truncated-251s',
    rawMeta: JSON.stringify({
      workspaceScope: scope,
      url: legacyPartialUrl,
      startSec: 65.15,
      endSec: 317.017,
      keyStartSec: 65.15,
      keyEndSec: 965.15,
      durationSec: 251.867,
      reachedEof: true,
    }),
  });

  let releaseLegacyRefresh: () => void = () => undefined;
  const legacyGate = new Promise<void>((resolve) => { releaseLegacyRefresh = resolve; });

  const queue = {
    client: Promise.resolve({
      set: async (key: string) => { cancelledKeys.push(key); },
    }),
    add: async (_name: string, data: { url: string; outPath: string }, { jobId }: { jobId: string }) => ({
      id: jobId,
      waitUntilFinished: async () => {
        if (data.url === timeoutUrl) {
          throw new Error(`Job wait ${jobId} timed out before finishing, no finish notification arrived`);
        }
        if (data.url === liveRejectUrl) {
          throw new Error('editor_source_error:kind=live_unsupported stage=direct requested=30.000 actual=none source=none elapsed=1.20s');
        }
        const staged = join(clipsDir, data.outPath);
        await mkdir(join(staged, '..'), { recursive: true });
        if (data.url === truncatedUrl) {
          await writeFile(staged, 'partial-251s-mp4');
          return { file: data.outPath, durationSec: 251.867, width: 1280, height: 720, reachedEof: false };
        }
        await legacyGate;
        await writeFile(staged, 'fresh-full-900s-mp4');
        return { file: data.outPath, durationSec: 900, width: 1280, height: 720, reachedEof: false };
      },
      getState: async () => 'failed',
      remove: async () => undefined,
    }),
  };

  const service = new ClipEditorSourceService(...[
    { clipsDir }, queue, { close: async () => undefined },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  const narrowHit = await service.resolveForGet(
    scope, 'owner', legacyPartialUrl, 70, 150, undefined, workspaceSourceStreamPath,
  );
  assert.equal(narrowHit.sourceUrl, workspaceSourceStreamPath(legacyFp));
  assert.deepEqual(narrowHit.sourcePrep, {
    status: 'ready',
    rangeKey: '70:150',
    coveredStartSec: 65.15,
    coveredEndSec: 317.017,
  });

  const exactMiss = await service.resolveForGet(
    scope, 'owner', legacyPartialUrl, 65.15, 965.15, undefined, workspaceSourceStreamPath,
  );
  assert.equal(exactMiss.sourceUrl, null);
  assert.equal(exactMiss.sourcePrep?.status, 'preparing');
  releaseLegacyRefresh();

  let refreshed = await service.resolveForGet(
    scope, 'owner', legacyPartialUrl, 65.15, 965.15, undefined, workspaceSourceStreamPath,
  );
  for (let i = 0; i < 100 && refreshed.sourcePrep?.status === 'preparing'; i++) {
    await new Promise((done) => setTimeout(done, 10));
    refreshed = await service.resolveForGet(
      scope, 'owner', legacyPartialUrl, 65.15, 965.15, undefined, workspaceSourceStreamPath,
    );
  }
  assert.equal(refreshed.sourcePrep?.status, 'ready');
  assert.equal(refreshed.sourcePrep?.coveredEndSec, 965.15);
  assert.equal(refreshed.sourcePrep?.reachedEof, undefined);
  assert.equal(await readFile(join(clipsDir, '.editor-source', 'cache', legacyFp, 'source.mp4'), 'utf8'), 'fresh-full-900s-mp4');

  await service.resolveForGet(scope, 'owner', truncatedUrl, 65.15, 965.15, undefined, workspaceSourceStreamPath);
  let truncPoll = await service.resolveForGet(scope, 'owner', truncatedUrl, 65.15, 965.15, undefined, workspaceSourceStreamPath);
  for (let i = 0; i < 100 && truncPoll.sourcePrep?.status === 'preparing'; i++) {
    await new Promise((done) => setTimeout(done, 10));
    truncPoll = await service.resolveForGet(scope, 'owner', truncatedUrl, 65.15, 965.15, undefined, workspaceSourceStreamPath);
  }
  assert.equal(truncPoll.sourcePrep?.status, 'failed');
  assert.equal(truncPoll.sourcePrep?.errorCode, 'truncated');
  assert.equal(truncPoll.sourcePrep?.error, editorSourceErrorMessage('truncated'));
  const truncFp = sourceFingerprint(truncatedUrl, 65.15, 965.15, undefined, scope);
  await assert.rejects(stat(join(clipsDir, '.editor-source', 'cache', truncFp)), { code: 'ENOENT' });

  await service.resolveForGet(scope, 'owner', timeoutUrl, 10, 40, undefined, workspaceSourceStreamPath);
  await service.resolveForGet(scope, 'owner', liveRejectUrl, 10, 40, undefined, workspaceSourceStreamPath);
  let timeoutPoll = await service.resolveForGet(scope, 'owner', timeoutUrl, 10, 40, undefined, workspaceSourceStreamPath);
  let livePoll = await service.resolveForGet(scope, 'owner', liveRejectUrl, 10, 40, undefined, workspaceSourceStreamPath);
  for (let i = 0; i < 100 && (timeoutPoll.sourcePrep?.status === 'preparing' || livePoll.sourcePrep?.status === 'preparing'); i++) {
    await new Promise((done) => setTimeout(done, 10));
    timeoutPoll = await service.resolveForGet(scope, 'owner', timeoutUrl, 10, 40, undefined, workspaceSourceStreamPath);
    livePoll = await service.resolveForGet(scope, 'owner', liveRejectUrl, 10, 40, undefined, workspaceSourceStreamPath);
  }
  assert.equal(timeoutPoll.sourcePrep?.status, 'failed');
  assert.equal(timeoutPoll.sourcePrep?.errorCode, 'timeout');
  assert.equal(livePoll.sourcePrep?.status, 'failed');
  assert.equal(livePoll.sourcePrep?.errorCode, 'live_unsupported');
  assert.equal(cancelledKeys.length, 1, 'only waitUntilFinished timeout should set cancel flag, not worker rejection');
});

test('multi-part 6-segment >30m clip (311..3110s, 204s total) budgets selected footage, publishes proxySegments without flat offset, and stays isolated from single-window lookups', async (t) => {
  const { rm } = await import('node:fs/promises');
  const clipsDir = await mkdtemp(join(tmpdir(), 'multipart-source-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));

  const sixParts = [
    { startSec: 311, endSec: 343 },
    { startSec: 720, endSec: 752 },
    { startSec: 1210, endSec: 1242 },
    { startSec: 1750, endSec: 1782 },
    { startSec: 2480, endSec: 2514 }, // Part 5 at 41:20
    { startSec: 3068, endSec: 3110 }, // Part 6 at 51:08
  ];
  const expectedProxyMap = buildEditorProxySegmentMap(sixParts);
  const url = 'https://youtube.test/v';
  const scope = workspaceScopeId('owner');
  const expectedFp = segmentsFingerprint(url, sixParts, undefined, scope);

  // Budgeting uses 204s total selected footage instead of outer 2799s span (clamped to 1800s)
  const multiWaitMs = editorSourceWorkerWaitMs(311, 3110, sixParts);
  const clampedOuterWaitMs = editorSourceWorkerWaitMs(311, 3110);
  assert.ok(multiWaitMs < clampedOuterWaitMs / 2, `expected ${multiWaitMs} << ${clampedOuterWaitMs}`);

  const queuedJobs: Array<Record<string, unknown>> = [];
  const queue = {
    client: Promise.resolve({ set: async () => undefined }),
    add: async (_name: string, data: Record<string, unknown>, { jobId }: { jobId: string }) => {
      queuedJobs.push(data);
      const staged = join(clipsDir, String(data.outPath));
      await mkdir(join(staged, '..'), { recursive: true });
      await writeFile(staged, 'stitched-204s-mp4');
      return {
        id: jobId,
        data,
        getState: async () => 'completed',
        remove: async () => undefined,
        waitUntilFinished: async () => ({
          file: data.outPath,
          durationSec: 204,
          width: 1280,
          height: 720,
          reachedEof: false,
          proxySegments: expectedProxyMap,
        }),
      };
    },
  };
  const service = new ClipEditorSourceService(
    ...[{ clipsDir }, queue, { close: async () => undefined }] as unknown as ConstructorParameters<
      typeof ClipEditorSourceService
    >,
  );

  const initial = await service.resolveSegmentsForGet('clip-6p', 'owner', url, sixParts);
  assert.equal(initial.sourcePrep?.status, 'preparing');
  assert.equal(initial.sourceTimelineOffset, undefined);

  let ready = initial;
  for (let i = 0; i < 100 && ready.sourcePrep?.status === 'preparing'; i++) {
    await new Promise((done) => setTimeout(done, 10));
    ready = await service.resolveSegmentsForGet('clip-6p', 'owner', url, sixParts);
  }

  assert.equal(queuedJobs.length, 1);
  assert.equal(queuedJobs[0].editorSourceCacheScope, scope);
  assert.deepEqual(queuedJobs[0].segments, sixParts);

  assert.equal(ready.sourceUrl, editorSourceStreamPath('clip-6p', expectedFp));
  assert.equal(ready.sourceTimelineOffset, undefined, 'stitched proxy must never expose flat sourceTimelineOffset');
  assert.deepEqual(ready.sourceSegmentMap, expectedProxyMap);
  assert.deepEqual(ready.sourcePrep, {
    status: 'ready',
    rangeKey: formatEditorSegmentsRangeKey(sixParts),
    coveredSegments: expectedProxyMap,
  });

  // Inward trim/delete reuses the warm stitched proxy without re-queueing
  const inwardCuts = [
    { startSec: 315, endSec: 340 },
    { startSec: 2485, endSec: 2510 },
    { startSec: 3070, endSec: 3105 },
  ];
  const inwardHit = await service.resolveSegmentsForGet('clip-6p', 'owner', url, inwardCuts);
  assert.equal(inwardHit.sourceUrl, editorSourceStreamPath('clip-6p', expectedFp));
  assert.equal(inwardHit.sourceTimelineOffset, undefined);
  assert.deepEqual(inwardHit.sourceSegmentMap, expectedProxyMap);
  assert.equal(queuedJobs.length, 1);

  const coveringForComp = await service.findCoveringCachedSourceForCuts('owner', url, inwardCuts);
  assert.ok(coveringForComp);
  assert.equal(coveringForComp.startSec, 0);
  assert.equal(coveringForComp.durationSec, 204);
  assert.deepEqual(coveringForComp.proxySegments, expectedProxyMap);

  // Single-window lookups & caption-prep findVerifiedCachedSources strictly ignore stitched proxy entries
  const verifiedSingleWindow = await service.findVerifiedCachedSources('owner', url);
  assert.deepEqual(verifiedSingleWindow, []);
  const singleCovering = await service.findCoveringCachedSource('owner', url, 311, 343);
  assert.equal(singleCovering, null);
});

test('replacing B-roll URL while preserving logical clip ID never reuses stale cache or filmstrip binding', async (t) => {
  const { rm } = await import('node:fs/promises');
  const { ClipEditorFilmstripService } = loadSource<typeof import('./clip-editor-filmstrip.service')>(
    resolve('./clip-editor-filmstrip.service.ts'),
  );
  const clipsDir = await mkdtemp(join(tmpdir(), 'broll-replace-cache-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const scope = workspaceScopeId('owner');
  const urlA = 'https://youtube.test/broll-a';
  const urlB = 'https://youtube.test/broll-b';

  const fpA = await writeScopedCacheEntry(clipsDir, {
    url: urlA,
    startSec: 0,
    endSec: 30,
    secondaryClipId: 'b1',
    workspaceScope: scope,
    bytes: 'broll-a-bytes',
  });

  const service = new ClipEditorSourceService(...[
    { clipsDir },
    {
      add: async () => ({
        waitUntilFinished: () => new Promise(() => undefined),
        getState: async () => 'active',
        remove: async () => undefined,
      }),
    },
    { close: async () => undefined },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  // urlA hits cache for b1; replacing b1 with urlB must miss cache and never return urlA.
  const hitA = await service.findCoveringCachedSource('owner', urlA, 0, 20, 'b1');
  assert.equal(hitA?.fingerprint, fpA);
  const missB = await service.findCoveringCachedSource('owner', urlB, 0, 20, 'b1');
  assert.equal(missB, null);

  // Filmstrip binding for b1 with urlA must NOT be retained when b1 is replaced by urlB and urlB is preparing.
  const filmstrip = new ClipEditorFilmstripService(
    { clipsDir } as never,
    {} as never,
    {} as never,
    service,
  );
  const first = await filmstrip.resolveForEditorGet({
    clipId: 'clip-1',
    jobId: 'job-1',
    userId: 'owner',
    workspaceId: null,
    source: { url: '', primarySource: null },
    settings: {
      start: 0,
      end: 20,
      splitScreen: {
        enabled: true,
        ratio: '50_50',
        swap: false,
        primaryFit: 'cover',
        secondaryFit: 'cover',
        secondaryVolume: 0,
        matchMode: 'auto',
        clips: [{ id: 'b1', kind: 'url', url: urlA, label: 'A' }],
      },
    } as never,
    prepRange: { start: 0, end: 20 },
    sourcePrepStatus: null,
    secondarySources: { b1: { url: `/api/clips/clip-1/editor/source/${fpA}`, timelineOffset: 0, prep: { status: 'ready', rangeKey: '0:20' } } },
    secondaryPrepRangeFor: () => ({ start: 0, end: 20 }),
  });
  assert.ok(first?.secondary?.b1?.sourceKey);

  const replacedPreparing = await filmstrip.resolveForEditorGet({
    clipId: 'clip-1',
    jobId: 'job-1',
    userId: 'owner',
    workspaceId: null,
    source: { url: '', primarySource: null },
    settings: {
      start: 0,
      end: 20,
      splitScreen: {
        enabled: true,
        ratio: '50_50',
        swap: false,
        primaryFit: 'cover',
        secondaryFit: 'cover',
        secondaryVolume: 0,
        matchMode: 'auto',
        clips: [{ id: 'b1', kind: 'url', url: urlB, label: 'B' }],
      },
    } as never,
    prepRange: { start: 0, end: 20 },
    sourcePrepStatus: null,
    secondarySources: { b1: { url: null, timelineOffset: 0, prep: { status: 'preparing', rangeKey: '0:20' } } },
    secondaryPrepRangeFor: () => ({ start: 0, end: 20 }),
  });
  assert.equal(replacedPreparing?.secondary?.b1, undefined);
});
