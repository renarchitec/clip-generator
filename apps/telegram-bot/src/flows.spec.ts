import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPublishArgs, captionFor, describeGuardedAction, formatPublishSummary, youtubeTitle } from './flows.ts';
import type { Account, Clip } from './mcp.ts';

const clip: Clip = {
  id: 'clip1',
  title: 'Judul <umum>',
  durationSec: 30,
  caption: 'Caption umum',
  hashtags: ['umum', '#dua'],
  platformCaptions: {
    youtube: { title: 'Judul YouTube', caption: 'Caption YT', hashtags: ['shorts'] },
    tiktok: { caption: 'Caption TT', hashtags: [] },
  },
};

const account = (id: string, platform: Account['platform']): Account => ({
  id, platform, displayName: id, avatarUrl: null, connectedAt: '', expiresAt: null, needsReconnect: false,
});
const accounts = [account('yt', 'youtube'), account('tt', 'tiktok'), account('ig', 'instagram')];

test('captionFor prefers platform variant, falls back to general caption', () => {
  assert.equal(captionFor(clip, 'youtube'), 'Caption YT\n\n#shorts');
  assert.equal(captionFor(clip, 'tiktok'), 'Caption TT');
  assert.equal(captionFor(clip, 'instagram'), 'Caption umum\n\n#umum #dua');
});

test('youtubeTitle strips angle brackets and caps at 100 chars', () => {
  assert.equal(youtubeTitle(clip), 'Judul YouTube');
  assert.equal(youtubeTitle({ ...clip, platformCaptions: null }), 'Judul umum');
  assert.equal(Array.from(youtubeTitle({ ...clip, platformCaptions: null, title: 'x'.repeat(150) })).length, 100);
});

test('buildPublishArgs uses safe defaults: YouTube private, TikTok inbox', () => {
  const args = buildPublishArgs(clip, accounts, { clipId: 'clip1', selected: ['yt', 'tt', 'ig', 'missing'], privacy: 'private' });
  assert.deepEqual(args, {
    clipId: 'clip1',
    targets: [
      { accountId: 'yt', caption: 'Caption YT\n\n#shorts', title: 'Judul YouTube', privacy: 'private' },
      { accountId: 'tt', caption: 'Caption TT', mode: 'inbox' },
      { accountId: 'ig', caption: 'Caption umum\n\n#umum #dua' },
    ],
  });
});

test('buildPublishArgs adds scheduledAt and chosen privacy', () => {
  const args = buildPublishArgs(clip, accounts, {
    clipId: 'clip1', selected: ['yt'], privacy: 'unlisted', scheduledAt: '2026-12-03T12:00:00.000Z',
  });
  assert.equal(args.scheduledAt, '2026-12-03T12:00:00.000Z');
  assert.equal((args.targets as { privacy: string }[])[0].privacy, 'unlisted');
});

test('formatPublishSummary shows WIB time, privacy and TikTok mode', () => {
  const text = formatPublishSummary(clip, accounts, {
    clipId: 'clip1', selected: ['yt', 'tt'], privacy: 'private', scheduledAt: '2026-12-03T12:00:00.000Z',
  });
  assert.match(text, /19\.00 WIB/);
  assert.match(text, /Privasi: Private/);
  assert.match(text, /draf inbox TikTok/);
});

test('describeGuardedAction covers every guarded tool', () => {
  assert.match(describeGuardedAction('publish_clip', { clipId: 'c', targets: [{ accountId: 'a', privacy: 'public', caption: 'hi' }] }), /Publish klip c ke 1 akun[\s\S]*privasi public/);
  assert.match(describeGuardedAction('schedule_job_publish', { jobId: 'j', accountIds: ['a'], intervalHours: 2 }), /semua klip dari job j ke 1 akun/);
  assert.equal(describeGuardedAction('cancel_job', { jobId: 'j' }), 'Batalkan job j.');
  assert.equal(describeGuardedAction('cancel_publication', { publicationId: 'p' }), 'Batalkan publikasi p.');
  assert.equal(describeGuardedAction('retry_publication', { publicationId: 'p' }), 'Ulangi publikasi p.');
});
