import { loadSource } from '../testing/load-source.ts';
/**
 * Kontrak watermark pada job: DTO, kepemilikan, snapshot di DB, payload worker,
 * retry, dan field watermark pada respons/SSE.
 * Jalankan dari apps/api: node --experimental-strip-types src/jobs/jobs.watermark.contract.spec.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BadRequestException, ValidationPipe } from '@nestjs/common';

const root = join(process.cwd(), '../..');
const read = (path: string) => readFile(join(root, path), 'utf8');
const layer = { watermarkId: 'logo', x: 0.25, y: 0.75, scale: 0.2, opacity: 0.6 };
const text = { content: 'Hello', font: 'Anton', size: 0.06, color: '#fff', bg: '#000000aa', stroke: null, strokeWidth: 0.004, align: 'center' };

test('ValidationPipe accepts legacy settings, layered settings with chroma key, [] and null', async () => {
  const path = 'apps/api/src/jobs/dto/create-job.dto.ts';
  const file = join(root, path);
  const { CreateJobDto } = loadSource<typeof import('./dto/create-job.dto')>(file);

  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  const transform = (watermark: unknown) => pipe.transform({
    url: 'https://example.com/video', mode: 'auto', watermark, ignored: true,
  }, { type: 'body', metatype: CreateJobDto });
  const keyed = { ...layer, watermarkId: 'video', chromaKey: { enabled: true, color: '#00ff00', similarity: 0.1, blend: 0.2 } };
  const unicode = { ...layer, text: { ...text, content: '🌟'.repeat(500) } };
  for (const watermark of [layer, [layer, keyed, unicode], Array(10).fill({ ...layer, text }), [], null, undefined]) {
    const dto = await transform(watermark);
    assert.ok(dto instanceof CreateJobDto);
    assert.deepEqual(dto.watermark, watermark);
    assert.equal('ignored' in dto, false);
  }
  await assert.rejects(transform(Array(11).fill(layer)), (error: unknown) => {
    assert.ok(error instanceof BadRequestException);
    assert.match(JSON.stringify(error.getResponse()), /maksimal 10/i);
    return true;
  });
  for (const invalid of [null, ...[
    { content: 'a'.repeat(501) }, { content: 42 }, { font: 'Arial' }, { size: 1.01 },
    { color: '#1234' }, { bg: 'black' }, { stroke: '#000\n' },
    { strokeWidth: -0.1 }, { align: 'justify' }, { extra: true },
  ].map(patch => ({ ...text, ...patch }))]) {
    await assert.rejects(transform([{ ...layer, text: invalid }]), BadRequestException);
  }
});

test('jobs POST, PATCH, regenerate and GET carry editable text without queueing it', async () => {
  const { JobsService } = loadSource<typeof import('./jobs.service')>(join(root, 'apps/api/src/jobs/jobs.service.ts'));
  const { JobsController } = loadSource<typeof import('./jobs.controller')>(join(root, 'apps/api/src/jobs/jobs.controller.ts'));
  const { UpdateJobDto } = loadSource<typeof import('./dto/update-job.dto')>(join(root, 'apps/api/src/jobs/dto/update-job.dto.ts'));
  const { CreateJobDto } = loadSource<typeof import('./dto/create-job.dto')>(join(root, 'apps/api/src/jobs/dto/create-job.dto.ts'));
  const { WatermarksService } = loadSource<typeof import('../watermarks/watermarks.service')>(join(root, 'apps/api/src/watermarks/watermarks.service.ts'));
  const user = { id: 'owner' } as Parameters<InstanceType<typeof JobsController>['retry']>[1];
  const file = { filePath: 'watermarks/owner/logo.png', mimeType: 'image/png' };
  type Job = Record<string, unknown>;
  const jobs = new Map<string, Job>();
  const prisma = {
    user: { findUnique: async () => null },
    watermark: { findFirst: async ({ where }: { where: { id: string; userId: string } }) =>
      where.id === layer.watermarkId && where.userId === user.id ? file : null },
    job: {
      create: async ({ data }: { data: Job }) => {
        const id = String(jobs.size + 1);
        const job = { ...data, id, runSeq: 1, status: 'queued', clips: [] };
        jobs.set(id, job);
        return job;
      },
      findUnique: async ({ where }: { where: { id: string; userId: string } }) =>
        where.userId === user.id ? jobs.get(where.id) : null,
      update: async ({ where, data }: { where: { id: string }; data: Job }) => {
        const job = { ...jobs.get(where.id), ...data };
        jobs.set(where.id, job);
        return job;
      },
    },
  };
  const config = { clipsDir: '/clips' };
  const watermarks = new WatermarksService(prisma as never, config as never);
  const payloads: { watermarks: Record<string, unknown>[] }[] = [];
  const service = new JobsService(...[
    prisma, { publish: () => undefined }, config, watermarks, { resolveSettings: async () => null }, {},
    { add: async (_name: string, data: typeof payloads[number]) => payloads.push(data) },
    {
      resolvePrimarySource: async (_user: string, url: string) => ({ url, primarySource: null }),
      resolveSplitScreen: async () => null,
      resolveThreePanelRanges: async (_user: string, ranges: unknown) => ranges,
    },
  ] as unknown as ConstructorParameters<typeof JobsService>);
  const controller = new JobsController(...[service, {}] as unknown as ConstructorParameters<typeof JobsController>);
  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  const transform = <T>(metatype: new () => T, watermark: unknown): Promise<T> => pipe.transform({
    url: 'https://example.com/video', mode: 'auto', clipCount: 1, targetDurationSec: 30, watermark,
  }, { type: 'body', metatype });

  const layers = Array.from({ length: 10 }, () => ({ ...layer, text }));
  const created = await controller.create(await transform(CreateJobDto, layers), user);
  assert.deepEqual((await controller.findOne(created.id, user)).watermark, layers.map(item => ({ ...item, ...file })));
  const edits = [{ ...layers[0], text: { ...text, content: 'Updated' } }, ...layers.slice(1)];
  await assert.rejects(transform(UpdateJobDto, [{ ...edits[0], text: { ...text, size: -1 } }]), BadRequestException);
  const updated = await controller.update(created.id, await transform(UpdateJobDto, edits), user);
  const snapshots = edits.map(item => ({ ...item, ...file }));
  assert.deepEqual(updated.watermark, snapshots);
  assert.deepEqual((await controller.findOne(created.id, user)).watermark, snapshots);
  jobs.get(created.id)!.status = 'failed';
  const regenerated = await controller.retry(created.id, user);
  assert.notEqual(regenerated.id, created.id);
  assert.deepEqual((await controller.findOne(regenerated.id, user)).watermark, snapshots);
  assert.equal(payloads.length, 3);
  for (const payload of payloads) {
    assert.equal(payload.watermarks.length, 10);
    assert.ok(payload.watermarks.every(item => !('text' in item) && item.filePath === file.filePath));
  }
});

test('create: validasi kepemilikan lewat WatermarksService dan simpan snapshot di DB', async () => {
  const service = await read('apps/api/src/jobs/jobs.service.ts');
  assert.match(service, /this\.watermarks\.resolveSettings\(dto\.watermark, userId\)/);
  assert.match(service, /persistedWatermark = serializeWatermarkValue\(storedWatermarks\)/);
  assert.match(service, /watermark: persistedWatermark[\s\S]*?Prisma\.DbNull/);
  const module = await read('apps/api/src/jobs/jobs.module.ts');
  assert.match(module, /WatermarksModule/);
});

test('payload worker mengirim posisi, mimeType, dan chromaKey (tanpa watermarkId)', async () => {
  const service = await read('apps/api/src/jobs/jobs.service.ts');
  const payload = service.slice(service.indexOf('const toPayload'), service.indexOf("await this.queue.add('clip'"));
  for (const key of ['filePath', 'x', 'y', 'scale', 'opacity', 'mimeType', 'chromaKey']) {
    assert.ok(new RegExp(`${key}: wm\\.${key}`).test(payload), `key ${key} tidak dikirim`);
  }
  assert.doesNotMatch(payload, /watermarkId/);
  assert.match(payload, /storedWatermarks\.map\(toPayload\)/);
  assert.match(payload, /watermark = watermarks\[0\] \?\? null/);
  assert.match(payload, /watermark,\s+watermarks,/);
  // Worker Python membaca key yang sama persis.
  const worker = await read('worker/clipper/models.py');
  assert.match(worker, /"filePath": self\.file_path/);
  assert.match(worker, /"watermark": self\.watermark\.to_dict\(\)/);
});

test('job response & SSE menyertakan watermark; retry membawa watermark lama', async () => {
  const service = await read('apps/api/src/jobs/jobs.service.ts');
  assert.match(service, /watermark: \(job\.watermark as StoredWatermarkValue \| null\) \?\? null,/);
  const listener = await read('apps/api/src/queue/queue.listener.ts');
  assert.match(listener, /watermark: \(job\.watermark as StoredWatermarkValue \| null\) \?\? null,/);
  const snapshot = await read('apps/api/src/queue/job-events.service.ts');
  assert.match(snapshot, /watermark\?: StoredWatermarkValue \| null;/);
  const retry = service.slice(service.indexOf('async retry('), service.indexOf('async snapshot('));
  const settings = retry.slice(retry.indexOf('dto.watermark'), retry.indexOf('dto.outro'));
  assert.match(retry, /normalizeStoredWatermarks\(old\.watermark\)/);
  assert.match(settings, /serializeWatermarkValue\(oldWatermarks\.map/);
  assert.match(settings, /watermarkId, x, y, scale, opacity, chromaKey/);
  assert.match(settings, /chromaKey !== undefined \? \{ chromaKey \}/);
  assert.doesNotMatch(settings, /filePath|mimeType/);
  assert.match(retry, /return this\.create\(dto, userId, role, old\);/);
});

test('spec watermark terdaftar di script test api', async () => {
  const pkg = JSON.parse(await read('apps/api/package.json'));
  assert.ok(pkg.scripts.test.includes('jobs.watermark.contract.spec.ts'));
  assert.ok(pkg.scripts.test.includes('watermarks.contract.spec.ts'));
});
