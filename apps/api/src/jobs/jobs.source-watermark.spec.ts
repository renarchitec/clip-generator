import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { validateSync } from 'class-validator';
import {
  DEFAULT_SOURCE_WATERMARK,
  formatSourceWatermarkText,
  normalizeSourceWatermark,
} from '@clipper/shared';

import { loadSource } from '../testing/load-source.ts';

const resolve = createRequire(import.meta.url).resolve;
const { CreateJobDto } = loadSource<typeof import('./dto/create-job.dto')>(
  resolve('./dto/create-job.dto.ts'),
);
const {
  clearSourceInfoCache,
  fetchSourceChannelInfo,
  formatCleanChannelUrl,
  parseSourceInfoFromUrl,
  resolveSourceWatermarkForJob,
} = loadSource<typeof import('./source-info')>(resolve('./source-info.ts'));
const { JobsService } = loadSource<typeof import('./jobs.service')>(
  resolve('./jobs.service.ts'),
);
const { QueueListener } = loadSource<typeof import('../queue/queue.listener')>(
  resolve('../queue/queue.listener.ts'),
);
const { sanitizeTemplateSettings } = loadSource<
  typeof import('../templates/template-helpers')
>(resolve('../templates/template-helpers.ts'));
const { MediaResolverService } = loadSource<
  typeof import('../media/media-resolver.service')
>(resolve('../media/media-resolver.service.ts'));

const mediaResolver = new MediaResolverService(
  ...([{}, {}] as unknown as ConstructorParameters<typeof MediaResolverService>),
);

test('shared normalizeSourceWatermark and formatSourceWatermarkText handle defaults and clamping', () => {
  assert.equal(normalizeSourceWatermark(null), null);
  const cfg = normalizeSourceWatermark({
    prefix: '  Source:  ',
    format: 'channel_url',
    icon: 'youtube',
    resolvedText: 'youtube.com/@MrBeast',
    resolvedPlatform: 'youtube',
    x: 2,
    y: -1,
    fontSize: 99,
    opacity: 0.05,
    style: 'pill_light',
  });
  assert.deepEqual(cfg, {
    prefix: 'Source:',
    format: 'channel_url',
    icon: 'youtube',
    text: null,
    resolvedText: 'youtube.com/@MrBeast',
    resolvedPlatform: 'youtube',
    x: 1,
    y: 0,
    fontSize: 56,
    opacity: 0.2,
    style: 'pill_light',
  });
  assert.equal(formatSourceWatermarkText(cfg!), 'Source: youtube.com/@MrBeast');

  const stripped = normalizeSourceWatermark(cfg, { stripResolved: true });
  assert.equal(stripped?.resolvedText, undefined);
  assert.equal(stripped?.resolvedPlatform, undefined);

  // Defaults to channel_name + auto icon + empty prefix
  assert.equal(DEFAULT_SOURCE_WATERMARK.format, 'channel_name');
  assert.equal(DEFAULT_SOURCE_WATERMARK.icon, 'auto');
  assert.equal(DEFAULT_SOURCE_WATERMARK.prefix, '');
});

test('CreateJobDto validates sourceWatermark and rejects invalid payloads', () => {
  const base = { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', mode: 'auto' as const };

  for (const sw of [
    undefined,
    null,
    { ...DEFAULT_SOURCE_WATERMARK },
    { format: 'channel_name', icon: 'youtube', prefix: 'Credit:', x: 0.2, y: 0.8, fontSize: 32, opacity: 0.9, style: 'text_shadow' },
    { format: 'custom', icon: 'none', prefix: '', text: 'Fireship', x: 0.5, y: 0.16, fontSize: 24, opacity: 0.85, style: 'pill_dark' },
  ]) {
    const dto = Object.assign(new CreateJobDto(), base, sw === undefined ? {} : { sourceWatermark: sw });
    assert.deepEqual(validateSync(dto, { whitelist: true }), []);
  }

  for (const bad of [
    { format: 'invalid_format' },
    { format: 'channel_name', icon: 'myspace' },
    { format: 'channel_name', resolvedPlatform: 'myspace' },
    { format: 'custom', text: '   ' },
    { format: 'channel_url', fontSize: 5 },
    { format: 'channel_url', fontSize: 200 },
    { format: 'channel_url', opacity: 0.05 },
    { format: 'channel_url', x: 1.5 },
    { format: 'channel_url', style: 'neon' },
  ]) {
    const dto = Object.assign(new CreateJobDto(), base, { sourceWatermark: bad });
    const errors = validateSync(dto, { whitelist: true });
    assert.deepEqual(errors.map((e) => e.property), ['sourceWatermark']);
  }
});

test('source-info parses platform URLs without network and only fetches allowlisted oEmbed endpoints', async () => {
  clearSourceInfoCache();
  assert.equal(formatCleanChannelUrl('https://www.youtube.com/@DartClip/'), 'youtube.com/@DartClip');

  const ig = parseSourceInfoFromUrl('https://www.instagram.com/dartclip.id/reel/abc123/');
  assert.equal(ig.displayUrl, 'instagram.com/dartclip.id');
  assert.equal(ig.channelName, '@dartclip.id');

  const twitch = parseSourceInfoFromUrl('https://twitch.tv/shroud');
  assert.equal(twitch.displayUrl, 'twitch.tv/shroud');

  const fetchedUrls: string[] = [];
  const fakeFetch = (async (input: string | URL | Request) => {
    fetchedUrls.push(String(input));
    return new Response(
      JSON.stringify({
        author_name: 'Fireship',
        author_url: 'https://www.youtube.com/@Fireship',
        title: 'Rust in 100 Seconds',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  // Non-allowlisted domain must NOT trigger any fetch (SSRF protection)
  const internalInfo = await fetchSourceChannelInfo('http://127.0.0.1:8080/secret', fakeFetch);
  assert.equal(fetchedUrls.length, 0);
  assert.equal(internalInfo.displayUrl, null);

  // YouTube video URL queries www.youtube.com/oembed
  const ytInfo = await fetchSourceChannelInfo(
    'https://youtu.be/dQw4w9WgXcQ',
    fakeFetch,
  );
  assert.equal(fetchedUrls.length, 1);
  assert.match(fetchedUrls[0], /^https:\/\/www\.youtube\.com\/oembed\?/);
  assert.equal(ytInfo.channelName, 'Fireship');
  assert.equal(ytInfo.displayUrl, 'youtube.com/@Fireship');
  assert.equal(ytInfo.title, 'Rust in 100 Seconds');

  // Cached on second lookup
  const cachedInfo = await fetchSourceChannelInfo('https://youtu.be/dQw4w9WgXcQ', fakeFetch);
  assert.equal(fetchedUrls.length, 1);
  assert.equal(cachedInfo.displayUrl, 'youtube.com/@Fireship');
});

test('resolveSourceWatermarkForJob resolves channel info, strips spoofed resolvedText, and skips upload/custom', async () => {
  clearSourceInfoCache();
  let fetchCount = 0;
  const okFetch = (async () => {
    fetchCount++;
    return new Response(
      JSON.stringify({
        author_name: 'Veritasium',
        author_url: 'https://www.youtube.com/@veritasium',
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const resolved = await resolveSourceWatermarkForJob(
    { ...DEFAULT_SOURCE_WATERMARK, resolvedText: 'spoofed.example/evil', resolvedPlatform: 'tiktok' },
    'https://www.youtube.com/watch?v=abcdefghijk',
    'url',
    okFetch,
  );
  assert.equal(fetchCount, 1);
  assert.equal(resolved?.resolvedText, 'Veritasium');
  assert.equal(resolved?.resolvedPlatform, 'youtube');

  const resolvedUrlFmt = await resolveSourceWatermarkForJob(
    { ...DEFAULT_SOURCE_WATERMARK, format: 'channel_url' },
    'https://www.youtube.com/watch?v=abcdefghijk',
    'url',
    okFetch,
  );
  assert.equal(resolvedUrlFmt?.resolvedText, 'youtube.com/@veritasium');
  assert.equal(resolvedUrlFmt?.resolvedPlatform, 'youtube');

  // Upload primary source skips fetch and strips resolvedText + resolvedPlatform
  const uploadResult = await resolveSourceWatermarkForJob(
    { ...DEFAULT_SOURCE_WATERMARK, resolvedText: 'spoofed', resolvedPlatform: 'youtube' },
    'media://upload-1',
    'upload',
    okFetch,
  );
  assert.equal(fetchCount, 1);
  assert.equal(uploadResult?.resolvedText, undefined);
  assert.equal(uploadResult?.resolvedPlatform, undefined);

  // Failing oEmbed leaves resolvedText absent so worker falls back to yt-dlp metadata,
  // while still capturing platform from the URL host
  clearSourceInfoCache();
  const failFetch = (async () => new Response(null, { status: 500 })) as typeof fetch;
  const unresolved = await resolveSourceWatermarkForJob(
    { ...DEFAULT_SOURCE_WATERMARK },
    'https://www.youtube.com/watch?v=zzzzzzzzzzz',
    'url',
    failFetch,
  );
  assert.equal(unresolved?.resolvedText, undefined);
  assert.equal(unresolved?.resolvedPlatform, 'youtube');
});

test('sanitizeTemplateSettings strips resolvedText and resolvedPlatform from template sourceWatermark', () => {
  const settings = sanitizeTemplateSettings({
    sourceWatermark: {
      ...DEFAULT_SOURCE_WATERMARK,
      prefix: 'Credit:',
      format: 'channel_name',
      icon: 'auto',
      resolvedText: 'OldChannel',
      resolvedPlatform: 'youtube',
      style: 'text_shadow',
    },
  });
  assert.deepEqual(settings.sourceWatermark, {
    ...DEFAULT_SOURCE_WATERMARK,
    prefix: 'Credit:',
    format: 'channel_name',
    icon: 'auto',
    style: 'text_shadow',
  });
  assert.equal('resolvedText' in (settings.sourceWatermark ?? {}), false);
  assert.equal('resolvedPlatform' in (settings.sourceWatermark ?? {}), false);
});

test('JobsService persists, queues, retries, and emits sourceWatermark', async () => {
  const persisted: unknown[] = [];
  const queued: unknown[] = [];
  const customSw = {
    ...DEFAULT_SOURCE_WATERMARK,
    format: 'custom' as const,
    icon: 'youtube' as const,
    text: 'DartClip Official',
  };
  const oldJob = {
    id: 'job-sw-1',
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    mode: 'auto',
    clipCount: 2,
    runSeq: 1,
    status: 'failed',
    clips: [],
    sourceWatermark: customSw,
  };
  const prisma = {
    user: { findUnique: async () => null },
    job: {
      create: async ({ data }: { data: { sourceWatermark: unknown } }) => {
        persisted.push(data.sourceWatermark);
        return { id: 'job-sw-1', ...data };
      },
      findUnique: async () => oldJob,
      updateMany: async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(oldJob, data);
        return { count: 1 };
      },
    },
  };
  const queue = {
    add: async (_name: string, data: { sourceWatermark?: unknown }) => {
      queued.push(data.sourceWatermark);
    },
  };
  const deps = [
    prisma,
    { publish: () => {} },
    {},
    { resolveSettings: async () => [] },
    { resolveSettings: async () => null },
    {},
    queue,
    mediaResolver,
  ];
  const service = new JobsService(
    ...(deps as unknown as ConstructorParameters<typeof JobsService>),
  );
  const dto = Object.assign(new CreateJobDto(), {
    url: oldJob.url,
    mode: 'auto' as const,
    sourceWatermark: customSw,
  });

  await service.create(dto, 'user-1');
  assert.deepEqual(persisted[0], customSw);
  assert.deepEqual(queued[0], customSw);

  const retried = await service.retry('job-sw-1', 'user-1');
  assert.deepEqual(retried.sourceWatermark, customSw);
  assert.deepEqual(queued[1], customSw);

  const emitted: unknown[] = [];
  const listener = new QueueListener(
    ...([
      {},
      {},
      { job: { findUnique: async () => oldJob } },
      { publish: (snap: { sourceWatermark?: unknown }) => emitted.push(snap.sourceWatermark) },
    ] as unknown as ConstructorParameters<typeof QueueListener>),
  );
  await (listener as unknown as { emit(jobId: string): Promise<void> }).emit('job-sw-1');
  assert.deepEqual(emitted[0], customSw);
});
