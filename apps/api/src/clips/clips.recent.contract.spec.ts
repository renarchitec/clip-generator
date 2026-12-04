import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import test from 'node:test';
import { mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BadRequestException, ForbiddenException, PayloadTooLargeException } from '@nestjs/common';
import { CLIP_IMPORT_MAX_BYTES } from '@clipper/shared';
import { loadSource } from '../testing/load-source.ts';

const root = join(process.cwd(), '../..');
const resolve = createRequire(import.meta.url).resolve;
const { ClipsService } = loadSource<typeof import('./clips.service')>(resolve('./clips.service.ts'));
const { ClipsController } = loadSource<typeof import('./clips.controller')>(resolve('./clips.controller.ts'));
const { DemoService } = loadSource<typeof import('../demo/demo.service')>(resolve('../demo/demo.service.ts'));

test('desktop import rejects invalid uploads and demo users and removes temporary files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'clip-import-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = new ClipsService({} as never, { clipsDir: dir } as never);
  const controller = new ClipsController(service, {} as never, {} as never, {} as never, Object.create(DemoService.prototype));
  const user = { id: 'owner', role: 'member' } as const;
  const path = join(dir, 'upload');
  const file = { path, originalname: 'video.mp4', size: 1 };
  assert.match(await readFile(resolve('./clips.controller.ts'), 'utf8'), /@Post\('import'\)[\s\S]*@Get\(':id\/editor'\)/);
  await assert.rejects(controller.importClip(undefined, {}, user), BadRequestException);

  await writeFile(path, 'invalid video');
  await assert.rejects(controller.importClip(file, {}, user), BadRequestException);
  await assert.rejects(stat(path), { code: 'ENOENT' });

  await writeFile(path, '');
  await truncate(path, CLIP_IMPORT_MAX_BYTES + 1);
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
  let bucket: { id: string } | undefined;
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
        return bucket = { id: 'desktop-job' };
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
    id: first.clipId, jobId: 'desktop-job', title: 'Clip title', filePath, startSec: 0, endSec: 1,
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

test('ClipsService.recent: scoped ke user + job done, urut terbaru, limit 1..24', async () => {
  const serviceCode = await readFile(join(root, 'apps/api/src/clips/clips.service.ts'), 'utf8');
  const controllerCode = await readFile(join(root, 'apps/api/src/clips/clips.controller.ts'), 'utf8');

  // hanya clip hidup dari job done milik user
  assert.match(serviceCode, /where:\s*\{\s*deletedAt:\s*null,\s*job:\s*\{\s*userId,\s*status:\s*JobStatus\.done\s*\}\s*\}/);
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
    job: { id: 'job-1', url: 'https://youtube.com/watch?v=abc', aspectRatio: '9:16', hookBanner: true, hookMotionEntrance: 'slide', hookMotionExit: 'none' },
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
  });
  assert.equal(page2.page, 2);
  assert.equal(page2.limit, 24);
  assert.equal(page2.total, 55);
  assert.equal(page2.totalPages, 3);
  assert.equal(page2.items.length, 1);
  assert.equal(calls.findManyArgs?.skip, 24);
  assert.equal(calls.findManyArgs?.take, 24);
  assert.deepEqual(calls.countWhere, {
    deletedAt: null,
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

test('ClipsService.list: hookBanner/hookMotion dibawa ke item; override editor menang', async () => {
  const row = (editorSettings: unknown) => ({
    id: 'c-1', title: 'T', startSec: 0, endSec: 15, caption: null, hashtags: [], platformCaptions: null,
    viralScore: 1, hookText: 'Hi', editorSettings, createdAt: new Date('2026-01-01T00:00:00.000Z'),
    job: { id: 'job-1', url: 'u', aspectRatio: '9:16', hookBanner: true, hookMotionEntrance: 'slide', hookMotionExit: 'none' },
    publications: [],
  });
  const list = async (r: unknown) =>
    (await new ClipsService(
      { clip: { count: async () => 1, findMany: async () => [r] } } as never,
      { clipsDir: '/tmp/clips' } as never,
    ).list('u', { page: 1, limit: 24 })).items[0] as Record<string, unknown>;

  const inherited = await list(row(null));
  assert.equal(inherited.hookBanner, true);
  assert.deepEqual(inherited.hookMotion, { entrance: 'slide', exit: 'none' });
  assert.deepEqual(inherited.job, { id: 'job-1', url: 'u', aspectRatio: '9:16' });

  const overridden = await list(row({ settings: { hookBanner: false, hookMotion: { entrance: 'none', exit: 'fade' } } }));
  assert.equal(overridden.hookBanner, false);
  assert.deepEqual(overridden.hookMotion, { entrance: 'none', exit: 'fade' });
});
