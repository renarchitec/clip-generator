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
  assert.match(panel, /cueRanges\.map\(\(range\)\s*=>\s*buildCueRange\(range\)\)/);
  assert.match(form, /range-hook-/);
  assert.match(form, /hookText\?\.trim\(\) \? \{ hookText: hookText\.trim\(\) \}/);
});
