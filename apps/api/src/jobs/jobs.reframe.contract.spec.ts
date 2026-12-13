import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = join(process.cwd(), '../..');

test('schema.prisma defaults reframe to center_crop and the migration sets that default', async () => {
  const schema = await readFile(join(root, 'apps/api/prisma/schema.prisma'), 'utf8');
  assert.match(schema, /reframe\s+String\s+@default\("center_crop"\)/);

  const migration = await readFile(
    join(root, 'apps/api/prisma/migrations/20261126000000_default_reframe_center_crop/migration.sql'),
    'utf8',
  );
  assert.equal(migration.trim(), 'ALTER TABLE "jobs" ALTER COLUMN "reframe" SET DEFAULT \'center_crop\';');
});

test('shared exports center_crop as the default and includes Free crop and the legacy reframe modes', async () => {
  const shared = await readFile(join(root, 'packages/shared/src/index.ts'), 'utf8');
  assert.match(shared, /export const REFRAME_MODES = \['center_crop', 'face_tracking', 'black_bars', 'blurred_fill', 'free_crop'\]/);
  assert.match(shared, /export const DEFAULT_REFRAME:\s*ReframeMode\s*=\s*'center_crop'/);
  assert.match(shared, /reframe:\s*ReframeMode;/);
});

test('CreateJobDto has optional reframe defaulting to DEFAULT_REFRAME', async () => {
  const dto = await readFile(join(root, 'apps/api/src/jobs/dto/create-job.dto.ts'), 'utf8');
  assert.match(dto, /@IsOptional\(\)\s+@IsIn\(REFRAME_MODES\)/);
  assert.match(dto, /reframe:\s*ReframeMode\s*=\s*DEFAULT_REFRAME/);
});

test('JobSnapshot includes reframe', async () => {
  const snapshot = await readFile(join(root, 'apps/api/src/queue/job-events.service.ts'), 'utf8');
  assert.match(snapshot, /reframe:\s*string;/);
});

test('shared layered freeCrop normalization, bounds, canonical keys, and even-pixel snapping math', async () => {
  const shared = await import('@clipper/shared');
  const layerA = {
    outHeight: 1, outWidth: 1, outY: 0, outX: 0,
    height: 0.8, width: 1, y: 0.1, x: 0,
  };
  const norm1 = shared.normalizeFreeCrop({ layers: [layerA] });
  assert.ok(shared.isLayeredFreeCrop(norm1));
  assert.deepEqual(Object.keys(norm1.layers[0]), ['x', 'y', 'width', 'height', 'outX', 'outY', 'outWidth', 'outHeight']);

  // 4 layers valid + epsilon clamping
  const fourLayers = {
    layers: [
      { x: 0, y: 0, width: 0.5, height: 0.5, outX: 0, outY: 0, outWidth: 0.5, outHeight: 0.5 },
      { x: 0.5, y: 0, width: 0.5000004, height: 0.5, outX: 0.5, outY: 0, outWidth: 0.5, outHeight: 0.5 },
      { x: 0, y: 0.5, width: 0.5, height: 0.5, outX: 0, outY: 0.5, outWidth: 0.5, outHeight: 0.5 },
      { x: 0.5, y: 0.5, width: 0.5, height: 0.5, outX: 0.5, outY: 0.5, outWidth: 0.5, outHeight: 0.5 },
    ],
  };
  const norm4 = shared.normalizeFreeCrop(fourLayers);
  assert.ok(shared.isLayeredFreeCrop(norm4));
  assert.equal(norm4.layers.length, 4);
  assert.equal(norm4.layers[1].x + norm4.layers[1].width, 1);

  // Legacy still works
  const legacy = shared.normalizeFreeCrop({ scale: 2, centerY: 0.4, centerX: 0.6 });
  assert.ok(shared.isLegacyFreeCrop(legacy));
  assert.deepEqual(Object.keys(legacy), ['centerX', 'centerY', 'scale']);

  // Malformed layered rejected (0, 5, out-of-bounds, sum > 1 + eps, mixed with legacy)
  assert.equal(shared.normalizeFreeCrop({ layers: [] }), null);
  assert.equal(shared.normalizeFreeCrop({ layers: [...fourLayers.layers, fourLayers.layers[0]] }), null);
  assert.equal(shared.normalizeFreeCrop({ layers: [{ x: 0.6, y: 0, width: 0.5, height: 0.5, outX: 0, outY: 0, outWidth: 1, outHeight: 1 }] }), null);
  assert.equal(shared.normalizeFreeCrop({ layers: [{ x: 0, y: 0, width: 0, height: 0.5, outX: 0, outY: 0, outWidth: 1, outHeight: 1 }] }), null);
  assert.equal(shared.normalizeFreeCrop({ layers: [{ x: Number.NaN, y: 0, width: 0.5, height: 0.5, outX: 0, outY: 0, outWidth: 1, outHeight: 1 }] }), null);
  assert.equal(shared.normalizeFreeCrop({ layers: [], centerX: 0.5, centerY: 0.5, scale: 1 }), null);

  // Even-pixel snapping math: adjacent slots share exact edge, contain centers cleanly
  const left = shared.computeFreeCropLayerPlacement(
    { x: 0, y: 0, width: 1, height: 1, outX: 0, outY: 0, outWidth: 0.33, outHeight: 1 },
    1920, 1080, 1080, 1920,
  );
  const right = shared.computeFreeCropLayerPlacement(
    { x: 0, y: 0, width: 1, height: 1, outX: 0.33, outY: 0, outWidth: 0.67, outHeight: 1 },
    1920, 1080, 1080, 1920,
  );
  assert.equal(left.slot.x + left.slot.width, right.slot.x);
  assert.equal(right.slot.x + right.slot.width, 1080);
  assert.equal(left.draw.width % 2, 0);
  assert.equal(left.draw.height % 2, 0);
  assert.equal(left.draw.x % 2, 0);
  assert.equal(left.draw.y % 2, 0);
});

test('CreateJobDto and JobsService validate layered freeCrop and reject malformed layers', async () => {
  const dto = await readFile(join(root, 'apps/api/src/jobs/dto/create-job.dto.ts'), 'utf8');
  assert.match(dto, /export function IsFreeCrop/);
  assert.match(dto, /@IsFreeCrop\(\)\s+freeCrop\?:\s*FreeCrop \| null;/);
  assert.match(dto, /isLayeredFreeCropInput\(value\)/);

  const service = await readFile(join(root, 'apps/api/src/jobs/jobs.service.ts'), 'utf8');
  assert.match(service, /isLayeredFreeCropInput\(dto\.freeCrop\)/);
  assert.match(service, /freeCrop layers must contain 1-4 valid normalized rectangles/);
});
