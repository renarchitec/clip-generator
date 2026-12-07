import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BadRequestException, ForbiddenException, Module, NotFoundException, PayloadTooLargeException, ValidationPipe } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { MulterModule } from '@nestjs/platform-express';
import { Prisma } from '@prisma/client';
import { CLIP_BULK_MAX, CLIP_IMPORT_CHUNK_BYTES, CLIP_IMPORT_MAX_BYTES, CLIP_IMPORT_SINGLE_MAX_BYTES } from '@clipper/shared';
import { loadSource } from '../testing/load-source.ts';

const root = join(process.cwd(), '../..');
const resolve = createRequire(import.meta.url).resolve;
const { ClipsService } = loadSource<typeof import('./clips.service')>(resolve('./clips.service.ts'));
const { ClipsController } = loadSource<typeof import('./clips.controller')>(resolve('./clips.controller.ts'));
const { BulkDeleteClipsDto, BulkMoveClipsWorkspaceDto } = loadSource<typeof import('./dto/bulk-clips.dto')>(resolve('./dto/bulk-clips.dto.ts'));
const { DemoService } = loadSource<typeof import('../demo/demo.service')>(resolve('../demo/demo.service.ts'));

test('desktop import rejects invalid uploads and demo users and removes temporary files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'clip-import-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = new ClipsService({} as never, { clipsDir: dir } as never);
  const controller = new ClipsController(service, {} as never, {} as never, {} as never, Object.create(DemoService.prototype), {} as never);
  const user = { id: 'owner', role: 'member' } as const;
  const path = join(dir, 'upload');
  const file = { path, originalname: 'video.mp4', size: 1 };
  assert.match(await readFile(resolve('./clips.controller.ts'), 'utf8'), /@Post\('import'\)[\s\S]*@Get\(':id\/editor'\)/);
  await assert.rejects(controller.importClip(undefined, {}, user), BadRequestException);

  await writeFile(path, 'invalid video');
  await assert.rejects(controller.importClip(file, {}, user), BadRequestException);
  await assert.rejects(stat(path), { code: 'ENOENT' });

  await writeFile(path, '');
  await truncate(path, CLIP_IMPORT_SINGLE_MAX_BYTES + 1);
  await assert.rejects(controller.importClip(file, {}, user), PayloadTooLargeException);
  await assert.rejects(stat(path), { code: 'ENOENT' });

  await writeFile(path, 'demo upload');
  await assert.rejects(controller.importClip(file, {}, { ...user, role: 'demo' }), ForbiddenException);
  await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('desktop import probes duration, reuses the aspect ratio job and rolls back the file on a database error', async (t) => {
  for (const tool of ['ffmpeg', 'ffprobe']) {
    try { execFileSync(tool, ['-version'], { stdio: 'ignore' }); } catch { t.skip(`${tool} missing`); return; }
  }
  const dir = await mkdtemp(join(tmpdir(), 'clip-import-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=64x64:rate=15:duration=1', '-c:v', 'mpeg4', source]);
  const video = await readFile(source);
  const clips: unknown[] = [];
  let bucket: { id: string; workspaceId: string } | undefined;
  let fail = false;
  const tx = {
    $queryRaw: async () => [],
    job: {
      findFirst: async ({ where }: { where: unknown }) => {
        assert.deepEqual(where, { userId: 'owner', url: 'Desktop upload', aspectRatio: '1:1', mode: 'manual', status: 'done' });
        return bucket;
      },
      create: async () => {
        assert.equal(bucket, undefined);
        return bucket = { id: 'desktop-job', workspaceId: 'desktop-workspace' };
      },
    },
    clip: { create: async ({ data }: { data: unknown }) => {
      if (fail) throw new Error('Database failure');
      clips.push(data);
    } },
  };
  const service = new ClipsService({ $transaction: (operation: (input: typeof tx) => unknown) => operation(tx) } as never,
    { clipsDir: dir } as never);
  const path = join(dir, 'upload');
  const file = { path, originalname: '../../../remote.mp4', size: video.length };
  const metadata = {
    title: '  Clip\u0000 title  ', aspectRatio: '1:1', caption: ' Caption ', hashtags: '["#goal", "goal"]',
    platformCaptions: '{"youtube":{"title":" YouTube title ","caption":" Copy ","hashtags":["#goal"]}}',
  };
  await writeFile(path, video);
  const first = await service.importClip(file, metadata, 'owner');
  const filePath = `imports/owner/${first.clipId}.mp4`;
  assert.deepEqual(first, { clipId: first.clipId, jobId: 'desktop-job', durationSec: 1 });
  assert.deepEqual(clips[0], {
    id: first.clipId, jobId: 'desktop-job', workspaceId: 'desktop-workspace', title: 'Clip title', filePath, startSec: 0, endSec: 1,
    caption: 'Caption', hashtags: ['goal'], platformCaptions: { youtube: { title: 'YouTube title', caption: 'Copy', hashtags: ['goal'] } },
  });
  assert.equal((await stat(join(dir, filePath))).mode & 0o777, 0o644);

  await writeFile(path, video);
  const second = await service.importClip(file, metadata, 'owner');
  assert.equal(second.jobId, first.jobId);
  assert.notEqual(second.clipId, first.clipId);

  fail = true;
  await writeFile(path, video);
  await assert.rejects(service.importClip(file, metadata, 'owner'), /Database failure/);
  assert.deepEqual((await readdir(join(dir, 'imports/owner'))).sort(), [`${first.clipId}.mp4`, `${second.clipId}.mp4`].sort());
});

test('chunked desktop import over HTTP authenticates, replaces retried parts, and cleans up sessions', async (t) => {
  for (const tool of ['ffmpeg', 'ffprobe']) {
    try { execFileSync(tool, ['-version'], { stdio: 'ignore' }); } catch { t.skip(`${tool} missing`); return; }
  }
  const dir = await mkdtemp(join(tmpdir(), 'clip-chunks-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=64x64:rate=15:duration=1', '-c:v', 'mpeg4', source]);
  const padding = Buffer.alloc(CLIP_IMPORT_CHUNK_BYTES);
  padding.writeUInt32BE(padding.length);
  padding.write('free', 4);
  const video = Buffer.concat([await readFile(source), padding]);

  const { AuthGuard } = loadSource<typeof import('../auth/auth.guard')>(resolve('../auth/auth.guard.ts'));
  const { hashToken } = loadSource<typeof import('../auth/crypto')>(resolve('../auth/crypto.ts'));
  const { diskUploadStorage } = loadSource<typeof import('../media/media.module')>(resolve('../media/media.module.ts'));
  const owners = ['owner', 'other', 'demo'];
  const clips: { title: string; hashtags: string[]; filePath: string }[] = [];
  const tx = {
    $queryRaw: async () => [],
    job: { findFirst: async () => null, create: async () => ({ id: 'desktop-job' }) },
    clip: { create: async ({ data }: { data: typeof clips[number] }) => { clips.push(data); } },
  };
  const prisma = {
    $transaction: (operation: (input: typeof tx) => unknown) => operation(tx),
    session: { findUnique: async ({ where }: { where: { tokenHash: string } }) => {
      const id = owners.find((owner) => hashToken(owner) === where.tokenHash);
      return id && { expiresAt: new Date(Date.now() + 60_000), user: { id, role: id === 'demo' ? 'demo' : 'member' } };
    } },
  };
  const [, captions, editor, editorSource, , merges] = Reflect.getMetadata('design:paramtypes', ClipsController);
  class ImportSmokeModule {}
  Module({
    imports: [MulterModule.register({
      storage: diskUploadStorage(dir), limits: { fileSize: CLIP_IMPORT_SINGLE_MAX_BYTES + 1, files: 1, fields: 10 },
    })],
    controllers: [ClipsController],
    providers: [
      { provide: ClipsService, useValue: new ClipsService(prisma as never, { clipsDir: dir } as never) },
      { provide: captions, useValue: {} },
      { provide: editor, useValue: {} },
      { provide: editorSource, useValue: {} },
      { provide: DemoService, useValue: { assertPublishOrSocialAllowed: DemoService.prototype.assertPublishOrSocialAllowed } },
      { provide: merges, useValue: {} },
    ],
  })(ImportSmokeModule);
  const server = await NestFactory.create(ImportSmokeModule, { logger: false, abortOnError: false });
  t.after(async () => {
    server.getHttpServer().closeAllConnections();
    await server.close();
  });
  server.setGlobalPrefix('api');
  server.useGlobalGuards(new AuthGuard(new Reflector(), prisma as never));
  await server.listen(0, '127.0.0.1');
  const base = `${await server.getUrl()}/api/clips/import`;

  const post = (path: string, user: string, body?: FormData | object) => fetch(base + path, {
    method: 'POST',
    headers: {
      ...(user && { authorization: `Bearer ${user}` }),
      ...(body && !(body instanceof FormData) && { 'content-type': 'application/json' }),
    },
    body: body instanceof FormData ? body : body && JSON.stringify(body),
  });
  const metadata = { totalSize: video.length, chunkCount: 2, title: '  Clip\u0000 title ', hashtags: ['#goal', 'goal'] };
  const init = async () => {
    const response = await post('/init', 'owner', metadata);
    assert.equal(response.status, 201, await response.clone().text());
    const { uploadId, chunkSize } = await response.json();
    assert.equal(chunkSize, CLIP_IMPORT_CHUNK_BYTES);
    return uploadId as string;
  };
  const upload = (id: string, index: string | number, bytes: Buffer, owner = 'owner') => {
    const data = new FormData();
    data.append('file', new Blob([new Uint8Array(bytes)]), 'chunk.part');
    return post(`/${id}/chunks/${index}`, owner, data);
  };
  const sessionDir = (id: string) => join(dir, '.tmp-uploads/chunks/owner', id);
  assert.equal((await post('/init', '', metadata)).status, 401);
  assert.equal((await post('/init', 'demo', metadata)).status, 403);
  assert.equal((await post('/init', 'owner', { ...metadata, chunkCount: 3 })).status, 400);
  assert.equal((await post('/init', 'owner', { ...metadata, totalSize: CLIP_IMPORT_MAX_BYTES + 1 })).status, 413);

  const expired = await init();
  const old = new Date(Date.now() - 61 * 60 * 1000);
  await utimes(join(sessionDir(expired), 'meta.json'), old, old);
  const id = await init();
  await assert.rejects(stat(sessionDir(expired)), { code: 'ENOENT' });
  assert.equal((await stat(sessionDir(id))).mode & 0o777, 0o700);
  assert.equal((await post(`/${id}/complete`, 'other')).status, 404);
  assert.equal((await post('/%2e%2e%2fowner/complete', 'owner')).status, 400);
  const tail = video.subarray(CLIP_IMPORT_CHUNK_BYTES);
  assert.equal((await upload(id, 1, tail, 'other')).status, 404);
  assert.equal((await upload(id, 1, tail, 'demo')).status, 403);
  assert.equal((await post(`/${id}/complete`, 'demo')).status, 403);
  assert.equal((await upload(id, '1e0', tail)).status, 400);
  assert.equal((await upload(id, 0, tail)).status, 400);
  const oversized = await upload(id, 0, Buffer.alloc(CLIP_IMPORT_CHUNK_BYTES + 2));
  assert.equal(oversized.status, 413, await oversized.text());

  const first = video.subarray(0, CLIP_IMPORT_CHUNK_BYTES);
  const uploaded = await upload(id, 0, Buffer.alloc(first.length));
  assert.equal(uploaded.status, 200, await uploaded.clone().text());
  assert.deepEqual(await uploaded.json(), { uploadId: id, index: 0, receivedBytes: first.length });
  assert.equal((await upload(id, 0, first)).status, 200);
  assert.equal((await upload(id, 1, tail)).status, 200);
  const completions = await Promise.all([post(`/${id}/complete`, 'owner'), post(`/${id}/complete`, 'owner')]);
  const [completed, duplicate] = completions.sort((a, b) => a.status - b.status);
  assert.equal(completed.status, 201, await completed.clone().text());
  assert.ok([404, 409].includes(duplicate.status));
  const { clipId, ...result } = await completed.json();
  assert.deepEqual(result, { jobId: 'desktop-job', durationSec: 1 });
  const [clip] = clips;
  assert.equal(clip.title, 'Clip title');
  assert.deepEqual(clip.hashtags, ['goal']);
  assert.equal(clip.filePath, `imports/owner/${clipId}.mp4`);
  assert.equal(clips.length, 1);
  assert.deepEqual(await readFile(join(dir, clip.filePath)), video);
  await assert.rejects(stat(sessionDir(id)), { code: 'ENOENT' });
  assert.equal((await post(`/${id}/complete`, 'owner')).status, 404);

  const incomplete = await init();
  assert.equal((await upload(incomplete, 1, tail)).status, 200);
  assert.equal((await post(`/${incomplete}/complete`, 'owner')).status, 400);
  await assert.rejects(stat(sessionDir(incomplete)), { code: 'ENOENT' });
  assert.deepEqual(await readdir(join(dir, '.tmp-uploads')), ['chunks']);
});

test('ClipsService.recent: scoped ke user + job done, urut terbaru, limit 1..24', async () => {
  const serviceCode = await readFile(join(root, 'apps/api/src/clips/clips.service.ts'), 'utf8');
  const controllerCode = await readFile(join(root, 'apps/api/src/clips/clips.controller.ts'), 'utf8');

  // hanya clip hidup dari job done milik user
  assert.match(serviceCode, /where:\s*\{\s*deletedAt:\s*null,\s*\.\.\.workspaceFilter\(workspaceId\),\s*job:\s*\{\s*userId,\s*status:\s*JobStatus\.done\s*\}\s*\}/);
  assert.match(serviceCode, /orderBy:\s*\{\s*createdAt:\s*'desc'\s*\}/);

  // limit di-clamp 1..24, default 8
  assert.match(serviceCode, /Math\.min\(Math\.max\(Math\.trunc\(limit\) \|\| 8, 1\), 24\)/);

  // rute list & recent terdaftar sebelum rute :id
  assert.match(controllerCode, /@Get\(\)[\s\S]*@Get\('recent'\)[\s\S]*@Get\(':id\/stream'\)/);
  assert.match(controllerCode, /@CurrentUser\(\) user: \{ id: string \}/);
});

test('ClipsService.list: paginasi, clamp halaman & limit, pencarian judul/URL', async () => {
  const calls: { countWhere?: unknown; findManyArgs?: Record<string, unknown> } = {};
  const sampleRow = (id: string, title: string) => ({
    id,
    workspaceId: 'clip-workspace',
    title,
    startSec: 0,
    endSec: 15,
    caption: null,
    hashtags: [],
    platformCaptions: null,
    viralScore: 80,
    hookText: null,
    editorSettings: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    job: { id: 'job-1', workspaceId: 'job-workspace', url: 'https://youtube.com/watch?v=abc', aspectRatio: '9:16', hookBanner: true, hookMotionEntrance: 'slide', hookMotionExit: 'none' },
    publications: [],
  });

  const makeService = (total: number, rows: ReturnType<typeof sampleRow>[]) =>
    new ClipsService(
      {
        clip: {
          count: async ({ where }: { where: unknown }) => {
            calls.countWhere = where;
            return total;
          },
          findMany: async (args: Record<string, unknown>) => {
            calls.findManyArgs = args;
            return rows;
          },
        },
      } as never,
      { clipsDir: '/tmp/clips' } as never,
    );

  // Halaman 2 dari 55 item (limit 24 -> totalPages 3)
  const page2 = await makeService(55, [sampleRow('c-25', 'Clutch play')]).list('user-1', {
    page: 2,
    limit: 24,
    search: '  clutch  ',
    workspaceId: 'clip-workspace',
  });
  assert.equal(page2.page, 2);
  assert.equal(page2.limit, 24);
  assert.equal(page2.total, 55);
  assert.equal(page2.totalPages, 3);
  assert.equal(page2.items.length, 1);
  assert.equal(page2.items[0].workspaceId, 'clip-workspace');
  assert.equal(page2.items[0].job.workspaceId, 'job-workspace');
  assert.equal(calls.findManyArgs?.skip, 24);
  assert.equal(calls.findManyArgs?.take, 24);
  assert.deepEqual(calls.countWhere, {
    deletedAt: null,
    workspaceId: 'clip-workspace',
    job: { userId: 'user-1', status: 'done' },
    OR: [
      { title: { contains: 'clutch', mode: 'insensitive' } },
      { job: { url: { contains: 'clutch', mode: 'insensitive' } } },
    ],
  });

  // Halaman melewati totalPages di-clamp ke halaman terakhir; limit > 48 di-clamp ke 48
  const clamped = await makeService(50, [sampleRow('c-50', 'Last')]).list('user-1', {
    page: 99,
    limit: 200,
  });
  assert.equal(clamped.limit, 48);
  assert.equal(clamped.totalPages, 2);
  assert.equal(clamped.page, 2);
  assert.equal(calls.findManyArgs?.skip, 48);

  // Total 0 tidak perlu memanggil findMany
  calls.findManyArgs = undefined;
  const empty = await makeService(0, []).list('user-1', { page: 5, limit: 24 });
  assert.deepEqual(empty, { items: [], total: 0, page: 1, limit: 24, totalPages: 1 });
  assert.equal(calls.findManyArgs, undefined);
});

test('ClipsController.list ranks the entire filtered set before pagination and serializes latest metrics', async () => {
  const publication = (accountId: string, views: number, comments: number | null) => ({
    socialAccountId: accountId, platform: 'instagram', status: 'published', externalUrl: null,
    viewCount: views, commentCount: comments, shareCount: 0, saveCount: null, reachCount: 27,
  });
  const candidates = [
    { id: 'missing', publications: [publication('a', 1000, null), publication('a', 10, 99)] },
    { id: 'zero', publications: [publication('b', 1000, 0)] },
    { id: 'high', publications: [publication('c', 1000, 10)] },
    { id: 'tied', publications: [publication('d', 100, 1)] },
  ];
  const tx = { clip: { findMany: async (args: Prisma.ClipFindManyArgs) => {
    if (args.where?.deletedAt === null) {
      assert.deepEqual(args.where, {
        deletedAt: null, workspaceId: 'ws', job: { userId: 'owner', status: 'done' },
        OR: [{ title: { contains: 'story', mode: 'insensitive' } }, { job: { url: { contains: 'story', mode: 'insensitive' } } }],
      });
      assert.deepEqual(args.orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
      assert.equal(args.take, undefined);
      assert.equal(args.skip, undefined);
      return candidates;
    }
    const where = args.where?.id as { in: string[] };
    return candidates.filter(({ id }) => where.in.includes(id)).reverse().map((row) => ({
      ...row, createdAt: new Date(), job: { id: 'job' },
    }));
  } } };
  const service = new ClipsService({ $transaction: (run: (client: typeof tx) => unknown) => run(tx) } as never, {} as never);
  const controller = new ClipsController(service, {} as never, {} as never, {} as never, {} as never, {} as never);
  const first = await controller.list('1', '2', 'story', { id: 'owner' }, 'ws', 'comment-rate');
  const second = await controller.list('2', '2', 'story', { id: 'owner' }, 'ws', 'comment-rate');
  assert.deepEqual(first.items.map(({ id }) => id), ['high', 'tied']);
  assert.deepEqual(second.items.map(({ id }) => id), ['zero', 'missing']);
  const [{ commentCount, shareCount, saveCount, reachCount }] = second.items[0].publications;
  assert.deepEqual([commentCount, shareCount, saveCount, reachCount], [0, 0, null, 27]);
  assert.equal(first.total, 4);
  assert.equal(second.totalPages, 2);
});

test('ClipsService.list: hookBanner/hookMotion dibawa ke item; override editor menang', async () => {
  const row = (editorSettings: unknown) => ({
    id: 'c-1', workspaceId: null, title: 'T', startSec: 0, endSec: 15, caption: null, hashtags: [], platformCaptions: null,
    viralScore: 1, hookText: 'Hi', editorSettings, createdAt: new Date('2026-01-01T00:00:00.000Z'),
    job: { id: 'job-1', workspaceId: 'workspace-1', url: 'u', aspectRatio: '9:16', hookBanner: true, hookMotionEntrance: 'slide', hookMotionExit: 'none' },
    publications: [],
  });
  const list = async (r: unknown) =>
    (await new ClipsService(
      { clip: { count: async () => 1, findMany: async () => [r] } } as never,
      { clipsDir: '/tmp/clips' } as never,
    ).list('u', { page: 1, limit: 24 })).items[0] as Record<string, unknown>;

  const inherited = await list(row(null));
  assert.equal(inherited.hookBanner, true);
  assert.equal(inherited.workspaceId, null);
  assert.deepEqual(inherited.hookMotion, { entrance: 'slide', exit: 'none' });
  assert.deepEqual(inherited.job, { id: 'job-1', workspaceId: 'workspace-1', url: 'u', aspectRatio: '9:16' });

  const overridden = await list(row({ settings: { hookBanner: false, hookMotion: { entrance: 'none', exit: 'fade' } } }));
  assert.equal(overridden.hookBanner, false);
  assert.deepEqual(overridden.hookMotion, { entrance: 'none', exit: 'fade' });
});

test('Bulk clip routes precede dynamic routes and require valid clip IDs and an explicit destination', async () => {
  const controller = await readFile(resolve('./clips.controller.ts'), 'utf8');
  assert.match(controller, /@Get\('recent'\)[\s\S]*@Patch\('bulk-workspace'\)[\s\S]*@Post\('bulk-delete'\)\s*@HttpCode\(200\)[\s\S]*@Get\(':id\/editor'\)/);

  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  const move = (body: unknown) => pipe.transform(body, { type: 'body', metatype: BulkMoveClipsWorkspaceDto });
  const remove = (body: unknown) => pipe.transform(body, { type: 'body', metatype: BulkDeleteClipsDto });
  assert.equal((await move({ clipIds: ['one'], workspaceId: null })).workspaceId, null);
  assert.equal((await move({ clipIds: ['one'], workspaceId: 'workspace' })).workspaceId, 'workspace');
  await assert.rejects(move({ clipIds: ['one'] }), BadRequestException);
  for (const workspaceId of [1, '', [], {}]) {
    await assert.rejects(move({ clipIds: ['one'], workspaceId }), BadRequestException);
  }
  for (const clipIds of [undefined, [], [''], [1], 'one', Array(CLIP_BULK_MAX + 1).fill('one')]) {
    await assert.rejects(move({ clipIds, workspaceId: null }), BadRequestException);
    await assert.rejects(remove({ clipIds }), BadRequestException);
  }
  assert.equal((await remove({ clipIds: Array(CLIP_BULK_MAX).fill('one') })).clipIds.length, CLIP_BULK_MAX);
});

test('Bulk workspace changes are scoped to owned active clips and preserve request order', async () => {
  const clipIds = [' two ', 'foreign', 'deleted', 'one', 'two'];
  let workspaceDeleted = false;
  const service = new ClipsService({
    workspace: { findUnique: async ({ where }: { where: { id: string; userId: string } }) => {
      assert.equal(where.userId, 'owner');
      return where.id === 'workspace' ? { id: where.id } : null;
    } },
    clip: {
      findMany: async ({ where }: { where: unknown }) => {
        assert.deepEqual(where, { id: { in: ['two', 'foreign', 'deleted', 'one'] }, deletedAt: null, job: { userId: 'owner' } });
        return [{ id: 'one' }, { id: 'two' }];
      },
      updateMany: async ({ where, data }: { where: unknown; data: { workspaceId: string | null } }) => {
        assert.deepEqual(where, { id: { in: ['two', 'one'] }, deletedAt: null, job: { userId: 'owner' } });
        assert.ok(data.workspaceId === 'workspace' || data.workspaceId === null);
        if (workspaceDeleted) throw new Prisma.PrismaClientKnownRequestError('Workspace removed', {
          code: 'P2003', clientVersion: 'test', meta: { field_name: 'clips_workspaceId_fkey (index)' },
        });
        return { count: 2 };
      },
    },
  } as never, {} as never);
  for (const workspaceId of ['workspace', null]) {
    assert.deepEqual(await service.bulkMoveWorkspace('owner', { clipIds, workspaceId }), {
      updatedCount: 2, clipIds: ['two', 'one'], workspaceId,
    });
  }
  await assert.rejects(service.bulkMoveWorkspace('owner', { clipIds: [' '], workspaceId: null }), BadRequestException);
  await assert.rejects(service.bulkMoveWorkspace('owner', { clipIds, workspaceId: 'foreign' }), NotFoundException);
  workspaceDeleted = true;
  await assert.rejects(service.bulkMoveWorkspace('owner', { clipIds, workspaceId: 'workspace' }), NotFoundException);
});

test('Bulk deletion removes owned rows and files even if one video is missing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'clip-bulk-delete-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'covers/two'), { recursive: true });
  for (const path of ['two.mp4', 'two.mp4.hook.png', 'missing.mp4.hook.png', 'covers/two/cover.png', 'foreign.mp4']) {
    await writeFile(join(dir, path), 'fixture');
  }
  const service = new ClipsService({ clip: {
    findMany: async ({ where, select }: { where: unknown; select: unknown }) => {
      assert.deepEqual(where, { id: { in: ['two', 'foreign', 'missing'] }, job: { userId: 'owner' } });
      assert.deepEqual(select, { id: true, filePath: true });
      return [{ id: 'missing', filePath: 'missing.mp4' }, { id: 'two', filePath: 'two.mp4' }];
    },
    deleteMany: async ({ where }: { where: unknown }) => {
      assert.deepEqual(where, { id: { in: ['two', 'missing'] }, job: { userId: 'owner' } });
      await assert.rejects(stat(join(dir, 'two.mp4')), { code: 'ENOENT' });
      return { count: 2 };
    },
  } } as never, { clipsDir: dir } as never);
  await assert.rejects(service.bulkDelete('owner', { clipIds: [' '] }), BadRequestException);
  assert.deepEqual(await service.bulkDelete('owner', { clipIds: ['two', 'foreign', 'missing', 'two'] }), {
    deletedCount: 2, clipIds: ['two', 'missing'],
  });
  assert.deepEqual((await readdir(dir)).sort(), ['covers', 'foreign.mp4']);
  assert.deepEqual(await readdir(join(dir, 'covers')), []);
});
