import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { loadSource } from '../testing/load-source.ts';

const root = join(process.cwd(), '../..');

test('manual jobs reject a secondary end at or below the minimum source span before queueing', async () => {
  const resolve = createRequire(import.meta.url).resolve;
  const { JobsService } = loadSource<typeof import('./jobs.service')>(resolve('./jobs.service.ts'));
  const { CreateJobDto } = loadSource<typeof import('./dto/create-job.dto')>(resolve('./dto/create-job.dto.ts'));
  const service = new JobsService(...[
    { user: { findUnique: async () => null } },
  ] as unknown as ConstructorParameters<typeof JobsService>);
  const dto = Object.assign(new CreateJobDto(), {
    mode: 'manual',
    ranges: [{
      start: 0, end: 4,
      splitTimeline: [{ atStart: 0, atEnd: 2, clipId: 'b', sourceStartSec: 2, sourceEndSec: 2.05 }],
    }],
  });
  await assert.rejects(service.create(dto, 'owner'), { status: 400, message: /sourceEndSec/ });
});

test('shared exports ManualRange with optional title and reason', async () => {
  const shared = await readFile(join(root, 'packages/shared/src/index.ts'), 'utf8');
  assert.match(shared, /title\?:\s*string;/);
  assert.match(shared, /reason\?:\s*string;/);
});

test('ManualRangeDto validates optional string max title 70 and reason 200', async () => {
  const dto = await readFile(join(root, 'apps/api/src/jobs/dto/create-job.dto.ts'), 'utf8');
  assert.match(dto, /@MaxLength\(70\)\s*\n\s*title\?: string;/);
  assert.match(dto, /@MaxLength\(200\)\s*\n\s*reason\?: string;/);
});

test('jobs.service normalizeRanges preserves sanitized title, reason, and hook text', async () => {
  const service = await readFile(join(root, 'apps/api/src/jobs/jobs.service.ts'), 'utf8');
  assert.match(service, /sanitizeMomentText\(range\.title,\s*70\)/);
  assert.match(service, /sanitizeMomentText\(range\.reason,\s*200\)/);
  assert.match(service, /sanitizeMomentText\(range\.hookText,\s*80\)/);
  assert.match(service, /if \(title\) normalized\.title = title;/);
  assert.match(service, /if \(reason\) normalized\.reason = reason;/);
  assert.match(service, /if \(hookText\) normalized\.hookText = hookText;/);
});

test('worker models parses and serializes title and reason on ManualRange', async () => {
  const models = await readFile(join(root, 'worker/clipper/models.py'), 'utf8');
  assert.match(models, /title:\s*Optional\[str\]\s*=\s*None/);
  assert.match(models, /reason:\s*Optional\[str\]\s*=\s*None/);
  assert.match(models, /payload\["title"\] = self\.title/);
  assert.match(models, /payload\["reason"\] = self\.reason/);
  assert.match(models, /title=_to_text\(data\.get\("title"\),\s*MAX_RANGE_TITLE_CHARS\)/);
  assert.match(models, /reason=_to_text\(data\.get\("reason"\),\s*MAX_RANGE_REASON_CHARS\)/);
});

test('worker pipeline preserves title and reason with timestamp fallback', async () => {
  const pipeline = await readFile(join(root, 'worker/clipper/pipeline.py'), 'utf8');
  assert.match(pipeline, /title = \(item\.title or ""\)\.strip\(\)/);
  assert.match(pipeline, /reason = \(item\.reason or ""\)\.strip\(\)/);
  assert.match(pipeline, /title\[:70\] or llm\.title_from_cues\(cues, item\.start, item\.end\)/);
  assert.match(pipeline, /reason\[:200\] or "manual"/);
});

test('web review panel sends candidate title, reason, and edited hook text', async () => {
  const panel = await readFile(join(root, 'apps/web/src/components/review-panel.tsx'), 'utf8');
  const form = await readFile(join(root, 'apps/web/src/routes/index.tsx'), 'utf8');
  assert.match(panel, /title:\s*candidate\.title/);
  assert.match(panel, /reason:\s*candidate\.reason/);
  assert.match(panel, /clip-hook-candidate-/);
  assert.match(panel, /clip-hook-cue-/);
  assert.match(panel, /ungroupedCueRanges\.map\(\(range\)\s*=>\s*buildCueRange\(range\)\)/);
  assert.match(form, /range-hook-/);
  assert.match(form, /hookText\?\.trim\(\) \? \{ hookText: hookText\.trim\(\) \}/);
});

test('splitParts validation enforces partitions, bounds, layout, mutual exclusion, and rejects client filePath', async () => {
  const resolve = createRequire(import.meta.url).resolve;
  const { splitPartsSchema, validateAndNormalizeSplitParts } = loadSource<typeof import('../clips/clip-editor-settings')>(
    resolve('../clips/clip-editor-settings.ts'),
  );
  const { JobsService } = loadSource<typeof import('./jobs.service')>(resolve('./jobs.service.ts'));
  const { CreateJobDto } = loadSource<typeof import('./dto/create-job.dto')>(resolve('./dto/create-job.dto.ts'));

  const cuts = [
    { startSec: 10, endSec: 12 },
    { startSec: 30, endSec: 33 },
    { startSec: 50, endSec: 52 },
  ];
  const twoPanelSplit = {
    enabled: true,
    clips: [
      { id: 'b1', kind: 'url' as const, url: 'https://example.com/1.mp4', label: 'B1' },
      { id: 'b2', kind: 'upload' as const, mediaType: 'image' as const, mediaId: 'm2', label: 'Img' },
    ],
  };

  // Valid interleaved + empty two-panel splitParts
  const validParts = [
    {
      kind: 'broll' as const,
      primaryCutIndices: [0, 2],
      splitTimeline: [{ clipId: 'b1', atStart: 0, atEnd: 4, sourceStartSec: 0 }],
      syncOffsetSec: 0.5,
      loopSecondary: true,
    },
    { kind: 'empty' as const, primaryCutIndices: [1] },
  ];
  assert.equal(splitPartsSchema.safeParse(validParts).success, true);
  const normalized = validateAndNormalizeSplitParts(validParts, cuts, twoPanelSplit);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].kind, 'broll');
  assert.deepEqual(normalized[0].primaryCutIndices, [0, 2]);
  assert.equal(normalized[1].kind, 'empty');

  // 31 parts rejected
  const thirtyOne = Array.from({ length: 31 }, (_, i) => ({ kind: 'empty' as const, primaryCutIndices: [i] }));
  assert.equal(splitPartsSchema.safeParse(thirtyOne).success, false);

  // Duplicate index rejected
  assert.throws(
    () => validateAndNormalizeSplitParts(
      [
        { kind: 'empty', primaryCutIndices: [0, 1] },
        { kind: 'empty', primaryCutIndices: [1, 2] },
      ],
      cuts,
      twoPanelSplit,
    ),
    /duplicated/,
  );

  // Missing index rejected
  assert.throws(
    () => validateAndNormalizeSplitParts([{ kind: 'empty', primaryCutIndices: [0, 2] }], cuts, twoPanelSplit),
    /partition all primary cuts/,
  );

  // Unknown clipId rejected
  assert.throws(
    () => validateAndNormalizeSplitParts(
      [{ kind: 'broll', primaryCutIndices: [0, 1, 2], splitTimeline: [{ clipId: 'missing', atStart: 0, atEnd: 2 }] }],
      cuts,
      twoPanelSplit,
    ),
    /unknown secondary clipId/,
  );

  // Layout mismatch rejected (banners on 2-panel, empty on 3-panel)
  assert.throws(
    () => validateAndNormalizeSplitParts([{ kind: 'banners', primaryCutIndices: [0, 1, 2] }], cuts, twoPanelSplit),
    /three-panel/,
  );
  assert.throws(
    () => validateAndNormalizeSplitParts(
      [{ kind: 'empty', primaryCutIndices: [0, 1, 2] }],
      cuts,
      { enabled: true, layout: 'three_panel', clips: [] },
    ),
    /only banners/,
  );

  // Client-supplied filePath inside banners panelImages rejected by strict schema
  assert.equal(
    splitPartsSchema.safeParse([{
      kind: 'banners',
      primaryCutIndices: [0],
      panelImages: {
        top: { kind: 'upload', mediaType: 'image', mediaId: 'm1', filePath: '/etc/passwd' },
      },
    }]).success,
    false,
  );

  // Null splitParts and mutual exclusion rejected on job create
  const service = new JobsService(...[
    { user: { findUnique: async () => null } },
  ] as unknown as ConstructorParameters<typeof JobsService>);
  const nullDto = Object.assign(new CreateJobDto(), {
    mode: 'manual',
    ranges: [{ start: 0, end: 4, splitParts: null }],
  });
  await assert.rejects(service.create(nullDto, 'owner'), { status: 400, message: /splitParts/ });

  const conflictDto = Object.assign(new CreateJobDto(), {
    mode: 'manual',
    ranges: [{
      start: 0, end: 4,
      splitTimeline: [{ atStart: 0, atEnd: 2, clipId: 'b1' }],
      splitParts: [{ kind: 'empty', primaryCutIndices: [0] }],
    }],
  });
  await assert.rejects(service.create(conflictDto, 'owner'), { status: 400, message: /splitParts/ });
});
