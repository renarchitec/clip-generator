import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadSource } from '../testing/load-source.ts';

const root = join(process.cwd(), '../..');
const resolve = createRequire(import.meta.url).resolve;
const { ClipsService } = loadSource<typeof import('./clips.service')>(resolve('./clips.service.ts'));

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
