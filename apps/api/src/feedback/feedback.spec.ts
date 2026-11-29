import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FEEDBACK_COMMENT_MAX,
  FEEDBACK_DAILY_LIMIT,
} from '../../../../packages/shared/src/index.ts';
import {
  normalizeFeedbackCategory,
  normalizeFeedbackSource,
  sanitizeFeedbackComment,
  sanitizeFeedbackPagePath,
  summarizeFeedbackRatings,
} from './feedback-helpers.ts';

const root = join(process.cwd(), '../..');

test('normalizeFeedbackCategory falls back to general for unknown values', () => {
  assert.equal(normalizeFeedbackCategory('clip_quality'), 'clip_quality');
  assert.equal(normalizeFeedbackCategory('bug'), 'bug');
  assert.equal(normalizeFeedbackCategory('unknown_cat'), 'general');
  assert.equal(normalizeFeedbackCategory(null), 'general');
  assert.equal(normalizeFeedbackCategory(undefined), 'general');
});

test('normalizeFeedbackSource falls back to menu for unknown values', () => {
  assert.equal(normalizeFeedbackSource('post_generate'), 'post_generate');
  assert.equal(normalizeFeedbackSource('job_details'), 'job_details');
  assert.equal(normalizeFeedbackSource('invalid'), 'menu');
  assert.equal(normalizeFeedbackSource(null), 'menu');
});

test('sanitizeFeedbackComment trims whitespace, rejects empty, and caps length', () => {
  assert.equal(sanitizeFeedbackComment('   '), null);
  assert.equal(sanitizeFeedbackComment(null), null);
  assert.equal(sanitizeFeedbackComment('  mantap hasilnya  '), 'mantap hasilnya');
  const oversized = 'a'.repeat(FEEDBACK_COMMENT_MAX + 50);
  assert.equal(sanitizeFeedbackComment(oversized)?.length, FEEDBACK_COMMENT_MAX);
});

test('sanitizeFeedbackPagePath keeps only leading-slash paths capped at 120 chars', () => {
  assert.equal(sanitizeFeedbackPagePath('/'), '/');
  assert.equal(sanitizeFeedbackPagePath('/jobs/abc-123'), '/jobs/abc-123');
  assert.equal(sanitizeFeedbackPagePath('https://evil.test/x'), null);
  assert.equal(sanitizeFeedbackPagePath('jobs/abc'), null);
  assert.equal(sanitizeFeedbackPagePath('/' + 'x'.repeat(200))?.length, 120);
});

test('summarizeFeedbackRatings computes total, rounded average, and 1..5 distribution', () => {
  const empty = summarizeFeedbackRatings([]);
  assert.equal(empty.total, 0);
  assert.equal(empty.averageRating, null);
  assert.deepEqual(empty.distribution, { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 });

  const summary = summarizeFeedbackRatings([
    { rating: 5, count: 3 },
    { rating: 4, count: 1 },
    { rating: 2, count: 1 },
    { rating: 99, count: 4 },
  ]);
  assert.equal(summary.total, 5);
  assert.equal(summary.averageRating, 4.2);
  assert.deepEqual(summary.distribution, { 1: 0, 2: 1, 3: 0, 4: 1, 5: 3 });
});

test('Feedback backend contract: module wired, daily limit, job ownership, admin routes', async () => {
  const [appModule, service, controller, adminController, adminService] =
    await Promise.all([
      readFile(join(root, 'apps/api/src/app.module.ts'), 'utf8'),
      readFile(join(root, 'apps/api/src/feedback/feedback.service.ts'), 'utf8'),
      readFile(
        join(root, 'apps/api/src/feedback/feedback.controller.ts'),
        'utf8',
      ),
      readFile(join(root, 'apps/api/src/admin/admin.controller.ts'), 'utf8'),
      readFile(join(root, 'apps/api/src/admin/admin.service.ts'), 'utf8'),
    ]);

  assert.match(appModule, /FeedbackModule/);
  assert.match(service, /FEEDBACK_DAILY_LIMIT/);
  assert.equal(FEEDBACK_DAILY_LIMIT, 10);
  assert.match(service, /where:\s*\{\s*id:\s*dto\.jobId,\s*userId\s*\}/);
  assert.match(service, /recordEvent\(userId,\s*'feedback_submitted'/);
  assert.match(controller, /@Controller\('feedback'\)/);
  assert.match(controller, /@Post\(\)/);
  assert.match(controller, /@Get\('me'\)/);
  assert.match(adminController, /@Get\('feedback'\)/);
  assert.match(adminController, /@Get\('feedback\/export\.csv'\)/);
  assert.match(adminService, /async listFeedback\(/);
  assert.match(adminService, /async exportFeedbackCsv\(/);
});
