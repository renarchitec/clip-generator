/**
 * Kontrak sanitasi caption/hashtag hasil LLM sebelum disimpan oleh listener.
 * Jalankan dari apps/api: node --experimental-strip-types src/queue/clip-social.spec.ts
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { captionLacksSource, parseCaptionResult, sanitizeClipSocialMetadata, sanitizePlatformCaptions } from './clip-social.ts';

test('timestamp titles alone supply no caption context for single and combined ranges', () => {
  for (const title of ['Clip 108:16–110:16', 'Clip 00:10 - 00:30', 'Clip 00:10+45:00', '  Clip  00:10 + 45:00  ']) {
    assert.equal(captionLacksSource(title, null, null), true);
    assert.equal(captionLacksSource(title, 'Recorded speech', null), false);
    assert.equal(captionLacksSource(title, null, 'A set of highlights'), false);
  }
  assert.equal(captionLacksSource('Clip 00:10+45:00 highlights', null, null), false);
});

test('platform captions keep only valid supported variants and enforce limits', () => {
  assert.deepEqual(sanitizePlatformCaptions({
    youtube: { title: ` <${'x'.repeat(105)}> `, caption: ' long ', hashtags: ['#Shorts', 'Shorts'] },
    tiktok: { caption: ` ${'a'.repeat(2300)} `, hashtags: ['#For You'] },
    instagram: { caption: ' reel ', hashtags: [false, '#réel'] },
    other: { caption: 'ignored' },
  }), {
    youtube: { title: 'x'.repeat(100), caption: 'long', hashtags: ['Shorts'] },
    tiktok: { caption: 'a'.repeat(2200), hashtags: ['ForYou'] },
    instagram: { caption: 'reel', hashtags: ['réel'] },
  });
  assert.equal(sanitizePlatformCaptions({ instagram: { caption: ' ' }, tiktok: [], youtube: null }), null);
  assert.equal(sanitizePlatformCaptions(['invalid']), null);
});

test('regeneration replaces both generic and platform hashtags without creating empty variants', () => {
  assert.deepEqual(parseCaptionResult({
    caption: ' generic ', hashtags: ['AI'],
    platformCaptions: { youtube: { caption: ' specific ', hashtags: ['AI'] }, instagram: {} },
  }, ['Custom']), {
    caption: 'generic', hashtags: ['Custom'],
    platformCaptions: { youtube: { caption: 'specific', hashtags: ['Custom'] } },
  });
});

test('caption engagement fields survive JSON sanitization', () => {
  assert.deepEqual(sanitizePlatformCaptions({
    youtube: {
      caption: 'Video editing',
      ctaLine: ' Save this\nfor practice. ',
      pinnedComment: 'é'.repeat(161),
      ctaGoal: 'share_save',
      tags: ['#video editing', 'Video Editing', '<beat cuts>', {}, ''],
    },
    instagram: { caption: 'Edited reel', ctaGoal: 'other', tags: ['ignored'] },
  }), {
    youtube: {
      caption: 'Video editing',
      hashtags: [],
      ctaLine: 'Save this for practice.',
      pinnedComment: 'é'.repeat(160),
      ctaGoal: 'share_save',
      tags: ['video editing', 'beat cuts'],
    },
    instagram: { caption: 'Edited reel', hashtags: [] },
  });
});

test('caption di-trim, dibatasi 2200 karakter, dan kosong menjadi null', () => {
  assert.deepEqual(
    sanitizeClipSocialMetadata({ caption: '  Caption menarik\n' }),
    { caption: 'Caption menarik', hashtags: [] },
  );
  assert.equal(
    sanitizeClipSocialMetadata({ caption: `  ${'a'.repeat(2300)}  ` }).caption
      ?.length,
    2200,
  );
  assert.equal(sanitizeClipSocialMetadata({ caption: ' \n ' }).caption, null);
  assert.equal(sanitizeClipSocialMetadata({ caption: 123 }).caption, null);
});

test('hashtag dibersihkan, Unicode dipertahankan, dedupe, maksimal 15', () => {
  const result = sanitizeClipSocialMetadata({
    hashtags: [
      '#Podcast',
      'Podcast!',
      '# dua katak',
      '#边栏',
      '#一百',
      'angka_123',
      '###',
      42,
      null,
    ],
  });
  assert.deepEqual(result.hashtags, [
    'Podcast',
    'duakatak',
    '边栏',
    '一百',
    'angka_123',
  ]);

  const many = sanitizeClipSocialMetadata({
    hashtags: Array.from({ length: 20 }, (_, index) => `#topik${index}`),
  });
  assert.equal(many.hashtags.length, 15);
  assert.equal(many.hashtags[14], 'topik14');
});

test('input non-array aman dan QueueListener memakai sanitizer saat menyimpan clip', async () => {
  assert.deepEqual(sanitizeClipSocialMetadata({ hashtags: '#bukan-array' }), {
    caption: null,
    hashtags: [],
  });

  const listener = await readFile(
    join(process.cwd(), 'src/queue/queue.listener.ts'),
    'utf8',
  );
  // Clip dibuat lewat progress dan lewat hasil akhir; keduanya disanitasi.
  assert.match(listener, /\.\.\.sanitizeClipSocialMetadata\(clip\)/);
  assert.match(listener, /tx\.clip\.create\(/);
  const onCompleted = listener.slice(
    listener.indexOf('private async onCompleted'),
    listener.indexOf('private async saveProgressClip'),
  );
  assert.match(onCompleted, /caption: clip\.caption,/);
  assert.match(onCompleted, /hashtags: clip\.hashtags,/);
  assert.match(onCompleted, /transcript: clip\.transcript,/);
  assert.match(onCompleted, /sanitizeClipTranscript\(clip\.transcript\)/);
  const saveProgressClip = listener.slice(listener.indexOf('private async saveProgressClip'));
  assert.match(saveProgressClip, /sanitizeClipSocialMetadata\(clip\)/);
  assert.match(saveProgressClip, /sanitizeClipTranscript\(clip\.transcript\)/);

  const jobs = await readFile(
    join(process.cwd(), 'src/jobs/jobs.service.ts'),
    'utf8',
  );
  const clips = await readFile(
    join(process.cwd(), 'src/clips/clips.service.ts'),
    'utf8',
  );
  assert.match(jobs, /caption: clip\.caption/);
  assert.match(jobs, /hashtags: clip\.hashtags/);
  assert.match(clips, /caption: true/);
  assert.match(clips, /hashtags: true/);
});
