/**
 * Kontrak pustaka watermark: migrasi/schema, endpoint owner-scoped, unggahan
 * (magic bytes + batas per tipe + 20/item), default settings, dan helper media.
 * Jalankan dari apps/api: node --experimental-strip-types src/watermarks/watermarks.contract.spec.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { runInThisContext } from 'node:vm';
import 'reflect-metadata';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import ts from 'typescript';
import { DEMO_LIMITS, type UserRole } from '@clipper/shared';
import * as watermarkHelpers from './watermark-helpers.ts';
const {
  normalizeStoredWatermarks,
  parseWatermarkList,
  parseWatermarkSettings,
  readImageSize,
  readWatermarkMediaInfo,
  serializeWatermarkValue,
  sniffImageMime,
  sniffWatermarkMime,
  WATERMARK_IMAGE_MAX_BYTES,
  WATERMARK_MAX_BYTES,
  WATERMARK_MAX_PER_JOB,
  WATERMARK_VIDEO_MAX_BYTES,
  WATERMARK_VIDEO_MAX_DURATION_SEC,
  WATERMARK_VIDEO_MIN_DURATION_SEC,
  watermarkKind,
} = watermarkHelpers;

const root = join(process.cwd(), '../..');
const read = (path: string) => readFile(join(root, path), 'utf8');

test('schema dan migrasi watermark sesuai kontrak', async () => {
  const schema = await read('apps/api/prisma/schema.prisma');
  assert.match(schema, /model Watermark \{[^}]*durationSec\s+Float\?[^}]*@@map\("watermarks"\)/);
  const videoMigration = await read('apps/api/prisma/migrations/20260201000000_video_watermarks/migration.sql');
  assert.equal(videoMigration.trim(), 'ALTER TABLE "watermarks" ADD COLUMN "durationSec" DOUBLE PRECISION;');
  const kindMigration = await read('apps/api/prisma/migrations/20261221000000_watermark_kind/migration.sql');
  assert.equal(kindMigration.trim(), 'ALTER TABLE "watermarks" ADD COLUMN "kind" TEXT NOT NULL DEFAULT \'image\';');
  assert.match(schema, /userId\s+String[\s\S]*?onDelete: Cascade/);
  assert.match(schema, /@@index\(\[userId\]\)/);
  assert.match(schema, /watermarkDefault\s+Json\?/);
  assert.match(schema, /watermark\s+Json\?/);

  const migration = await read('apps/api/prisma/migrations/20260126000000_watermarks/migration.sql');
  for (const expected of [
    'CREATE TABLE "watermarks"',
    'ALTER TABLE "users" ADD COLUMN "watermarkDefault" JSONB;',
    'ALTER TABLE "jobs" ADD COLUMN "watermark" JSONB;',
    'CREATE INDEX "watermarks_userId_idx"',
    'ON DELETE CASCADE',
  ]) {
    assert.ok(migration.includes(expected), `migrasi belum memuat ${expected}`);
  }
});

test('endpoint watermarks terdaftar, owner-scoped, dan default tidak tertangkap :id', async () => {
  const controller = await read('apps/api/src/watermarks/watermarks.controller.ts');
  assert.match(controller, /@Controller\('watermarks'\)/);
  assert.match(controller, /@Post\(\)/);
  assert.match(controller, /FileInterceptor\('file'/);
  assert.match(controller, /@Get\('default'\)/);
  assert.match(controller, /@Put\('default'\)/);
  assert.match(controller, /@Get\(':id\/file'\)/);
  assert.match(controller, /@Delete\(':id'\)/);
  assert.match(controller, /@CurrentUser\(\) user: \{ id: string \}/);

  const service = await read('apps/api/src/watermarks/watermarks.service.ts');
  assert.match(service, /findFirst\(\{ where: \{ id, userId \} \}\)/);
  assert.match(service, /orderBy: \{ createdAt: 'desc' \}/);
  assert.match(service, /Cache-Control/);
  assert.match(service, /private/);
  assert.match(service, /watermark\.count\(\{ where: \{ userId, kind: assetKind \} \}\)/);
});

test('hapus watermark mengosongkan default bila sama, tapi tidak menyentuh job', async () => {
  const service = await read('apps/api/src/watermarks/watermarks.service.ts');
  const body = service.slice(service.indexOf('async remove('), service.indexOf('async getDefault('));
  assert.match(body, /watermarkDefault/);
  assert.match(body, /watermarkId === watermark\.id/);
  assert.match(body, /Prisma\.DbNull/);
  assert.match(body, /unlink/);
  assert.doesNotMatch(body, /job\.update|job\.delete/);
});

const logo = { watermarkId: 'logo', x: 0.25, y: 1, scale: 0.3, opacity: 0.8 };
const video = {
  ...logo, watermarkId: 'video', x: 0.75,
  chromaKey: { enabled: true, color: '#00FF00', similarity: 0.1, blend: 0.2 },
};

test('parseWatermarkList accepts single settings and 0–10 layers, reporting limit or element path', () => {
  assert.deepEqual(parseWatermarkList(logo), { ok: true, value: [logo] });
  for (let count = 0; count <= WATERMARK_MAX_PER_JOB; count++) {
    const value = Array.from({ length: count }, (_, index) => ({ ...logo, watermarkId: `${index}` }));
    assert.deepEqual(parseWatermarkList(value), { ok: true, value });
  }
  const overLimit = parseWatermarkList(Array(11).fill(logo));
  assert.equal(overLimit.ok, false);
  if (!overLimit.ok) assert.match(overLimit.message, /maksimal 10/i);
  const invalid = parseWatermarkList([logo, { ...video, chromaKey: { ...video.chromaKey, color: 'green' } }]);
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.match(invalid.message, /watermark\[1\]\.chromaKey\.color/);
});

test('serialization preserves legacy objects; stored layer normalization filters and caps in order', () => {
  assert.equal(serializeWatermarkValue([]), null);
  assert.equal(serializeWatermarkValue([logo]), logo);
  const settings = [logo, video];
  assert.equal(serializeWatermarkValue(settings), settings);

  const stored = { ...logo, filePath: 'watermarks/logo.png' };
  assert.deepEqual(normalizeStoredWatermarks(stored), [stored]);
  for (const invalid of [null, undefined, '', 5, logo, { ...stored, watermarkId: 5 }]) {
    assert.deepEqual(normalizeStoredWatermarks(invalid), []);
  }
  const layers = Array.from({ length: 11 }, (_, index) => ({ ...stored, watermarkId: `${index}` }));
  assert.deepEqual(normalizeStoredWatermarks([null, logo, ...layers]), layers.slice(0, 10));
});

type WatermarksServiceConstructor = new (
  prisma: object,
  config: { clipsDir: string },
  demo?: { watermarkLimitForRole(role: UserRole | undefined, defaultLimit: number): number },
) => {
  remove(id: string, userId: string): Promise<void>;
  getDefault(userId: string): Promise<unknown>;
  setDefault(value: unknown, userId: string): Promise<unknown>;
  resolveSettings(value: unknown, userId: string): Promise<unknown>;
  retainForRender(settings: unknown): () => void;
  upload(file: { originalname: string; buffer: Buffer; size: number }, name: string, userId: string, role?: UserRole, kind?: string): Promise<{ id: string; kind: string }>;
  list(userId: string): Promise<{ id: string; kind: string }[]>;
};

async function loadWatermarksService(): Promise<WatermarksServiceConstructor> {
  const file = join(root, 'apps/api/src/watermarks/watermarks.service.ts');
  // Node's strip-types runner cannot load decorators; transpile without loading Nest DI dependencies.
  const { outputText } = ts.transpileModule(await readFile(file, 'utf8'), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, experimentalDecorators: true, esModuleInterop: true,
    },
  });
  const exports: Record<string, unknown> = {};
  const require = createRequire(file);
  const load = runInThisContext(`(function (exports, require) { ${outputText}\n})`, { filename: file });
  load(exports, (id: string) => id === './watermark-helpers' ? watermarkHelpers : require(id));
  return exports.WatermarksService as WatermarksServiceConstructor;
}

test('text PNG uploads have a separate cap and stay out of the library', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'dartclip-watermark-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const WatermarksService = await loadWatermarksService();
  type Bucket = { userId: string; kind: string };
  const rows = Array.from({ length: 20 }, (_, i) => ({
    id: `image-${i}`, userId: 'owner', kind: 'image', mimeType: 'image/png', filePath: `watermarks/owner/image-${i}.png`,
    createdAt: new Date(),
  }));
  const matching = ({ userId, kind }: Bucket) => rows.filter(row => row.userId === userId && row.kind === kind);
  const watermark = {
    count: async ({ where }: { where: Bucket }) => matching(where).length,
    findMany: async ({ where }: { where: Bucket }) => matching(where),
    create: async ({ data }: { data: Omit<typeof rows[number], 'createdAt'> }) => {
      const row = { ...data, createdAt: new Date() };
      rows.push(row);
      return row;
    },
    findFirst: async ({ where }: { where: { id: string; userId: string } }) =>
      rows.find(row => row.id === where.id && row.userId === where.userId),
  };
  const references = new Set<string>();
  const tx = {
    watermark,
    $queryRaw: async (parts: TemplateStringsArray, ...values: unknown[]) => {
      const sql = parts.join('?');
      if (!sql.includes('DELETE FROM watermarks')) return [];
      for (const source of ['jobs', 'clips', 'workspace_templates', 'workspaces', 'watermarkDefault']) {
        assert.ok(sql.includes(source), `Protect references from ${source}`);
      }
      assert.match(sql, /w\."createdAt" <= \(CURRENT_TIMESTAMP AT TIME ZONE 'UTC'\) - INTERVAL '24 hours'/);
      assert.match(sql, /ORDER BY w\."createdAt", w\.id/);
      const [userId, activeJson, limit] = values.slice(-3) as [string, string, number];
      const active: string[] = JSON.parse(activeJson);
      const cutoff = Date.now() - 24 * 60 * 60 * 1_000;
      const reclaimed = matching({ userId, kind: 'text' })
        .filter(row => row.createdAt.getTime() <= cutoff && !references.has(row.id) && !active.includes(row.id))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
        .slice(0, limit);
      for (const row of reclaimed) rows.splice(rows.indexOf(row), 1);
      return reclaimed;
    },
  };
  const service = new WatermarksService({
    watermark, $transaction: async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
  }, { clipsDir }, { watermarkLimitForRole: (role, defaultLimit) => role === 'demo' ? DEMO_LIMITS.maxWatermarks : defaultLimit });
  const buffer = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex');
  const file = { originalname: 'text.png', size: buffer.length, buffer };
  const upload = (kind?: string) => service.upload(file, 'Layer', 'owner', undefined, kind);
  await assert.rejects(upload(), /Maksimal 20/);
  await assert.rejects(upload('video'), BadRequestException);
  await assert.rejects(service.upload({ ...file, size: WATERMARK_IMAGE_MAX_BYTES + 1 }, 'Layer', 'owner', undefined, 'text'), /2 MB/);
  const text = await upload('text');
  assert.equal(text.kind, 'text');
  assert.equal(matching({ userId: 'owner', kind: 'text' }).length, 1);
  assert.deepEqual((await service.list('owner')).map(row => row.kind), Array(20).fill('image'));
  const layer = { ...logo, watermarkId: text.id };
  await assert.rejects(service.resolveSettings(layer, 'other-user'), NotFoundException);
  assert.deepEqual(await service.resolveSettings(layer, 'owner'), [{
    ...layer, filePath: `watermarks/owner/${text.id}.png`, mimeType: 'image/png',
  }]);
  const orphan = await upload('text');
  const inFlight = await upload('text');
  const ageAsset = (id: string) => { rows.find(row => row.id === id)!.createdAt = new Date(0); };
  ageAsset(inFlight.id);
  const release = service.retainForRender({ ...layer, watermarkId: inFlight.id });
  for (let i = 3; i < 200; i++) {
    const id = `text-${i}`;
    rows.push({ id, userId: 'owner', kind: 'text', mimeType: 'image/png', filePath: `watermarks/owner/${id}.png`, createdAt: new Date(0) });
    references.add(id);
  }
  await assert.rejects(upload('text'), /Maksimal 200/);
  ageAsset(orphan.id);
  const replacement = await upload('text');
  assert.notEqual(replacement.id, orphan.id);
  await readFile(join(clipsDir, `watermarks/owner/${text.id}.png`));
  await readFile(join(clipsDir, `watermarks/owner/${inFlight.id}.png`));
  await assert.rejects(readFile(join(clipsDir, `watermarks/owner/${orphan.id}.png`)), { code: 'ENOENT' });
  assert.equal(matching({ userId: 'owner', kind: 'text' }).length, 200);
  release();
  await assert.rejects(service.resolveSettings({ ...layer, watermarkId: orphan.id }, 'owner'), NotFoundException);
  const uploadDemo = () => service.upload(file, 'Demo layer', 'demo-user', 'demo', 'text');
  const firstDemo = await uploadDemo();
  for (let i = 1; i < 20; i++) {
    await uploadDemo();
  }
  await assert.rejects(uploadDemo(), /Mode demo maksimal menyimpan 20 aset teks/);
  ageAsset(firstDemo.id);
  await uploadDemo();
  assert.equal(matching({ userId: 'demo-user', kind: 'text' }).length, 20);
  assert.equal((await service.upload(file, 'Demo image', 'demo-user', 'demo')).kind, 'image');
});

test('remove deletes only matching default layers and uses DbNull when none remain', async () => {
  const WatermarksService = await loadWatermarksService();
  const secondVideo = { ...video, x: 0.5 };
  let watermarkDefault: unknown = [logo, video, { ...logo, x: 0 }, secondVideo];
  const deleted: string[] = [];
  const tx = {
    watermark: { delete: async ({ where }: { where: { id: string } }) => { deleted.push(where.id); } },
    user: {
      findUnique: async () => ({ watermarkDefault }),
      update: async ({ data }: { data: { watermarkDefault: unknown } }) => { watermarkDefault = data.watermarkDefault; },
    },
  };
  const service = new WatermarksService({
    watermark: { findFirst: async ({ where }: { where: { id: string; userId: string } }) => {
      assert.equal(where.userId, 'owner');
      // An out-of-root path prevents filesystem access in this test.
      return { id: where.id, filePath: '../ignored.png' };
    } },
    $transaction: async (callback: (client: typeof tx) => Promise<void>) => callback(tx),
  }, { clipsDir: '/clips' });
  await service.remove('logo', 'owner');
  assert.deepEqual(watermarkDefault, [video, secondVideo]);
  watermarkDefault = [logo, video];
  await service.remove('logo', 'owner');
  assert.deepEqual(watermarkDefault, video);
  await service.remove('video', 'owner');
  assert.equal(watermarkDefault, Prisma.DbNull);
  assert.deepEqual(deleted, ['logo', 'logo', 'video']);
});

test('resolveSettings preserves order, checks each unique ID once and rejects unowned layers', async () => {
  const WatermarksService = await loadWatermarksService();
  const lookups: string[] = [];
  const logoMedia = { filePath: 'watermarks/logo.png', mimeType: 'image/png' };
  const videoMedia = { filePath: 'watermarks/video.mp4', mimeType: 'video/mp4' };
  const service = new WatermarksService({
    watermark: { findFirst: async ({ where }: { where: { id: string; userId: string } }) => {
      assert.equal(where.userId, 'owner');
      lookups.push(where.id);
      return where.id === 'logo' ? logoMedia : where.id === 'video' ? videoMedia : null;
    } },
  }, { clipsDir: '/clips' });
  for (const value of [undefined, null, []]) assert.deepEqual(await service.resolveSettings(value, 'owner'), []);
  assert.deepEqual(lookups, []);
  const duplicate = { ...logo, x: 0.5 };
  assert.deepEqual(await service.resolveSettings([logo, video, duplicate], 'owner'), [
    { ...logo, ...logoMedia }, { ...video, ...videoMedia }, { ...duplicate, ...logoMedia },
  ]);
  assert.deepEqual(lookups, ['logo', 'video']);
  await assert.rejects(service.resolveSettings([logo, { ...video, watermarkId: 'missing' }], 'owner'), NotFoundException);
  await assert.rejects(service.resolveSettings([logo, { ...video, watermarkId: undefined }], 'owner'), BadRequestException);
});

test('defaults read legacy objects, save arrays and refuse to save unowned layers', async () => {
  const WatermarksService = await loadWatermarksService();
  let watermarkDefault: unknown = logo;
  const lookups: string[] = [];
  const service = new WatermarksService({
    watermark: { findFirst: async ({ where }: { where: { id: string; userId: string } }) => {
      assert.equal(where.userId, 'owner');
      lookups.push(where.id);
      return where.id === 'missing' ? null : { filePath: where.id, mimeType: 'image/png' };
    } },
    user: {
      findUnique: async () => ({ watermarkDefault }),
      update: async ({ data }: { data: { watermarkDefault: unknown } }) => { watermarkDefault = data.watermarkDefault; },
    },
  }, { clipsDir: '/clips' });
  assert.deepEqual(await service.getDefault('owner'), { default: logo, defaults: [logo] });
  const layers = [logo, video, { ...logo, x: 0.5 }];
  const response = { default: layers, defaults: layers };
  assert.deepEqual(await service.setDefault(layers, 'owner'), response);
  assert.deepEqual(lookups, ['logo', 'video']);
  assert.deepEqual(await service.getDefault('owner'), response);
  await assert.rejects(service.setDefault([logo, { ...video, watermarkId: 'missing' }], 'owner'), NotFoundException);
  assert.deepEqual(watermarkDefault, layers);
  for (const value of [[], null]) {
    assert.deepEqual(await service.setDefault(value, 'owner'), { default: null, defaults: [] });
    assert.equal(watermarkDefault, Prisma.DbNull);
  }
});

test('magic bytes menolak file bukan png/jpeg/webp', () => {
  assert.equal(sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])), 'image/png');
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffImageMime(Buffer.from('RIFF0000WEBPVP8 ')), 'image/webp');
  assert.equal(sniffImageMime(Buffer.from('hello world image?')), null);
  assert.equal(sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47])), null);
});

test('dimensi dibaca dari header PNG, JPEG, dan WebP', () => {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  png.write('IHDR', 12);
  png.writeUInt32BE(640, 16);
  png.writeUInt32BE(480, 20);
  assert.deepEqual(readImageSize(png, 'image/png'), { width: 640, height: 480 });
  assert.equal(sniffWatermarkMime(png), 'image/png');
  assert.deepEqual(readWatermarkMediaInfo(png, 'image/png'), { width: 640, height: 480, durationSec: null });

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 1, 0xc2, 2, 0x58]);
  assert.deepEqual(readImageSize(jpeg, 'image/jpeg'), { width: 600, height: 450 });

  const webp = Buffer.alloc(30);
  webp.write('RIFF', 0);
  webp.write('WEBP', 8);
  webp.write('VP8 ', 12);
  webp[23] = 0x9d; webp[24] = 0x01; webp[25] = 0x2a;
  webp.writeUInt16LE(320, 26);
  webp.writeUInt16LE(180, 28);
  assert.deepEqual(readImageSize(webp, 'image/webp'), { width: 320, height: 180 });
  assert.equal(readImageSize(Buffer.alloc(8), 'image/png'), null);
});

test('zod menerima settings valid dan menolak nilai di luar rentang', () => {
  const valid = { watermarkId: 'abc', x: 0.25, y: 1, scale: 0.03, opacity: 0.1 };
  assert.deepEqual(parseWatermarkSettings(valid), { ok: true, value: valid });
  for (const bad of [
    { ...valid, x: 1.5 },
    { ...valid, y: -0.1 },
    { ...valid, scale: 0.02 },
    { ...valid, scale: 1.1 },
    { ...valid, opacity: 0 },
    { ...valid, opacity: 1.2 },
    { ...valid, watermarkId: '' },
    { ...valid, extra: true },
  ]) {
    assert.equal(parseWatermarkSettings(bad).ok, false);
  }
});

test('chroma key is optional, nullable, normalized and strictly validated', () => {
  const valid = { watermarkId: 'abc', x: 0.25, y: 1, scale: 0.03, opacity: 0.1 };
  const key = { enabled: true, color: '#00ff1a', similarity: 0.01, blend: 0 };
  assert.deepEqual(parseWatermarkSettings({ ...valid, chromaKey: null }), { ok: true, value: { ...valid, chromaKey: null } });
  assert.deepEqual(parseWatermarkSettings({ ...valid, chromaKey: key }), {
    ok: true, value: { ...valid, chromaKey: { ...key, color: '#00FF1A' } },
  });
  assert.equal(parseWatermarkSettings({ ...valid, chromaKey: { ...key, enabled: false, similarity: 0.5, blend: 0.5 } }).ok, true);
  for (const bad of [
    { enabled: 'true' }, { color: '#0f0' }, { similarity: 0 }, { similarity: 0.51 },
    { similarity: Infinity }, { blend: -0.001 }, { blend: 0.51 }, { extra: true },
  ]) {
    assert.equal(parseWatermarkSettings({ ...valid, chromaKey: { ...key, ...bad } }).ok, false);
  }
});

function box(type: string, ...payload: Buffer[]): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.reduce((sum, part) => sum + part.length, 0));
  header.write(type, 4);
  return Buffer.concat([header, ...payload]);
}

function movieHeader(version: 0 | 1, durationMs: number): Buffer {
  const mvhd = Buffer.alloc(version === 0 ? 20 : 32);
  mvhd[0] = version;
  mvhd.writeUInt32BE(1000, version === 0 ? 12 : 20);
  if (version === 0) mvhd.writeUInt32BE(durationMs, 16);
  else mvhd.writeBigUInt64BE(BigInt(durationMs), 24);
  const tkhd = Buffer.alloc(version === 0 ? 84 : 96);
  tkhd[0] = version;
  tkhd.writeUInt32BE(320 * 65536, version === 0 ? 76 : 88);
  tkhd.writeUInt32BE(180 * 65536, version === 0 ? 80 : 92);
  return box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd)));
}

test('sniff MP4 and MOV (including extended ftyp and legacy MOV), parse v0/v1 headers', () => {
  const ftyp = box('ftyp', Buffer.from('isom0000'));
  const mp4 = Buffer.concat([ftyp, movieHeader(0, 1250)]);
  const extendedFtyp = Buffer.from('000000016674797000000000000000187174202000000000', 'hex');
  const mov = Buffer.concat([extendedFtyp, movieHeader(1, 30000)]);
  const legacyMov = Buffer.concat([box('wide'), box('mdat'), movieHeader(0, 200)]);
  for (const [buf, mime, durationSec] of [
    [mp4, 'video/mp4', 1.25], [mov, 'video/quicktime', 30], [legacyMov, 'video/quicktime', 0.2],
  ] as const) {
    assert.equal(sniffWatermarkMime(buf), mime);
    assert.deepEqual(readWatermarkMediaInfo(buf, mime), { width: 320, height: 180, durationSec });
    assert.equal(readWatermarkMediaInfo(buf.subarray(0, -1), mime), null);
  }
  assert.equal(sniffWatermarkMime(box('ftyp', Buffer.from('qt  0000'))), 'video/quicktime');
  assert.equal(sniffWatermarkMime(box('ftyp', Buffer.from('isom'))), null);
  assert.equal(sniffWatermarkMime(box('moov', box('mvhd', Buffer.alloc(20)))), null);
  assert.equal(readWatermarkMediaInfo(Buffer.concat([ftyp, movieHeader(0, 0)]), 'video/mp4'), null);
});

function ebml(id: string, ...children: Buffer[]): Buffer {
  const payload = Buffer.concat(children);
  assert.ok(payload.length < 0x7f);
  return Buffer.concat([Buffer.from(id, 'hex'), Buffer.from([0x80 | payload.length]), payload]);
}

test('WebM verifies DocType and reads duration/dimensions in known and unknown-size Segments', () => {
  const header = ebml('1a45dfa3', ebml('4282', Buffer.from('webm')));
  const tracks = ebml('1654ae6b', ebml('ae', ebml('e0', ebml('b0', Buffer.from([1, 64])), ebml('ba', Buffer.from([180])))));
  const duration32 = Buffer.alloc(4);
  duration32.writeFloatBE(1250);
  const duration64 = Buffer.alloc(8);
  duration64.writeDoubleBE(625);
  const scale = ebml('2ad7b1', Buffer.from([0x1e, 0x84, 0x80])); // 2,000,000
  const unknownSegment = Buffer.from('1853806701ffffffffffffff', 'hex');
  const unknownCluster = Buffer.concat([Buffer.from('1f43b675ff', 'hex'), ebml('e7', Buffer.from([0]))]);
  const expected = { width: 320, height: 180, durationSec: 1.25 };
  const sized = Buffer.concat([header, ebml('18538067', ebml('1549a966', ebml('4489', duration32)), tracks)]);
  const streaming = Buffer.concat([header, unknownSegment, unknownCluster, tracks, ebml('1549a966', ebml('4489', duration64), scale)]);
  for (const file of [sized, streaming]) {
    assert.equal(sniffWatermarkMime(file), 'video/webm');
    assert.deepEqual(readWatermarkMediaInfo(file, 'video/webm'), expected);
  }
  const noDuration = Buffer.concat([header, unknownSegment, tracks]);
  assert.deepEqual(readWatermarkMediaInfo(noDuration, 'video/webm'), { ...expected, durationSec: null });
  assert.equal(readWatermarkMediaInfo(noDuration.subarray(0, -1), 'video/webm'), null);
  assert.equal(sniffWatermarkMime(ebml('1a45dfa3', ebml('4282', Buffer.from('matroska')))), null);
  assert.equal(sniffWatermarkMime(ebml('1a45dfa3', ebml('ec', ebml('4282', Buffer.from('webm'))))), null);
});

test('upload applies per-kind byte limits and video duration limits and responds with media metadata', async () => {
  const controller = await read('apps/api/src/watermarks/watermarks.controller.ts');
  assert.match(controller, /limits: \{ fileSize: WATERMARK_VIDEO_MAX_BYTES \+ 1/);
  assert.match(controller, /@UploadedFile\(\) file/);
  const service = await read('apps/api/src/watermarks/watermarks.service.ts');
  assert.match(service, /sniffWatermarkMime\(file\.buffer\)/);
  assert.match(service, /kind === 'video' \? WATERMARK_VIDEO_MAX_BYTES : WATERMARK_IMAGE_MAX_BYTES/);
  assert.match(service, /file\.size > maxBytes/);
  assert.match(service, /info\.durationSec !== null &&\s*\(info\.durationSec < WATERMARK_VIDEO_MIN_DURATION_SEC \|\| info\.durationSec > WATERMARK_VIDEO_MAX_DURATION_SEC\)/);
  assert.match(service, /durationSec: info\.durationSec/);
  assert.match(service, /kind: watermark\.kind === 'text' \? 'text' : watermarkKind\(watermark\.mimeType\)/);
  assert.match(service, /durationSec: watermark\.durationSec \?\? null/);
  assert.equal(WATERMARK_IMAGE_MAX_BYTES, WATERMARK_MAX_BYTES);
  assert.equal(WATERMARK_IMAGE_MAX_BYTES, 2 * 1024 * 1024);
  assert.equal(WATERMARK_VIDEO_MAX_BYTES, 25 * 1024 * 1024);
  assert.equal(WATERMARK_VIDEO_MIN_DURATION_SEC, 0.2);
  assert.equal(WATERMARK_VIDEO_MAX_DURATION_SEC, 30);
  assert.equal(watermarkKind('image/png'), 'image');
  for (const mime of ['video/mp4', 'video/webm', 'video/quicktime']) assert.equal(watermarkKind(mime), 'video');
});

test('stream delegates Range/206 handling to Express sendFile without setting a full-file Content-Length', async () => {
  const service = await read('apps/api/src/watermarks/watermarks.service.ts');
  const stream = service.slice(service.indexOf('async stream('), service.indexOf('async remove('));
  assert.match(stream, /findOwned\(id, userId\)/);
  assert.match(stream, /res\.setHeader\('Content-Type', watermark\.mimeType\)/);
  assert.match(stream, /res\.setHeader\('Accept-Ranges', 'bytes'\)/);
  assert.match(stream, /res\.sendFile\(absolutePath, \{ acceptRanges: true, dotfiles: 'allow' \}/);
  assert.doesNotMatch(stream, /Content-Length|createReadStream/);
});

test('modul watermark terdaftar di AppModule', async () => {
  const app = await read('apps/api/src/app.module.ts');
  assert.match(app, /WatermarksModule/);
});
