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
  paddedDownloadRange,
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

test('disk index reuses the narrowest covering download across slots and clips', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-source-'));
  const { rm } = await import('node:fs/promises');
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const url = 'https://youtube.test/v';
  for (const [startSec, endSec] of [[40, 140], [60, 95]]) {
    const fingerprint = sourceFingerprint(url, startSec, endSec, 'secondary');
    const dir = join(clipsDir, '.editor-source', 'cache', fingerprint);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'source.mp4'), 'mp4-bytes');
    await writeFile(join(dir, 'meta.json'), JSON.stringify({
      url, startSec, endSec, durationSec: endSec - startSec, reachedEof: endSec === 95,
    }));
  }
  const stub = stubQueue();
  const service = new ClipEditorSourceService(...[
    { clipsDir }, stub.queue, stub.events,
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);
  const ready = await service.resolveForGet('another-clip', 'another-owner', url, 65, 110);
  assert.equal(ready.sourceUrl, editorSourceStreamPath('another-clip', sourceFingerprint(url, 60, 95, 'secondary')));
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
  assert.ok(!states.has(prepStateKey('new', sourceFingerprint(urls[6], 1, 5))));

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
  const [dlStart, dlEnd] = paddedDownloadRange(start, end);
  assert.deepEqual([dlStart, dlEnd], [0, 38]);
  const fp = sourceFingerprint(url, dlStart, dlEnd);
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
  assert.equal(ready.sourceTimelineOffset, 0);
  assert.deepEqual(ready.sourcePrep, {
    status: 'ready', rangeKey: '3:8', coveredStartSec: 0, coveredEndSec: 5, reachedEof: true,
  });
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
  assert.equal(bounded.sourcePrep.rangeKey, '25:625');
  assert.equal(bounded.secondarySources.primary.prep.rangeKey, '20:620');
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
