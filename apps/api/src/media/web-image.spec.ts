import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { BadRequestException } from '@nestjs/common';
import { loadSource } from '../testing/load-source.ts';

const resolve = createRequire(import.meta.url).resolve;
const {
  WebImageService,
  assertSafeExternalUrl,
  isPublicIp,
  normalizeSearxngResults,
  normalizeSerperResults,
  normalizeWikimediaResults,
  parseResolution,
  rankWebImageResults,
} = loadSource<typeof import('./web-image.service')>(resolve('./web-image.service.ts'));

test('isPublicIp blocks loopback, private, link-local, metadata, and IPv4-mapped IPv6 addresses', () => {
  for (const blocked of [
    '127.0.0.1',
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
  ]) {
    assert.equal(isPublicIp(blocked), false, `expected ${blocked} to be blocked`);
  }

  for (const allowed of ['1.1.1.1', '8.8.8.8', '151.101.1.69', '2606:4700:4700::1111']) {
    assert.equal(isPublicIp(allowed), true, `expected ${allowed} to be allowed`);
  }
});

test('assertSafeExternalUrl rejects non-http, credentials, localhost, and private DNS targets', async () => {
  await assert.rejects(() => assertSafeExternalUrl('file:///etc/passwd'), BadRequestException);
  await assert.rejects(() => assertSafeExternalUrl('https://user:pass@example.com/a.jpg'), BadRequestException);
  await assert.rejects(() => assertSafeExternalUrl('http://localhost:8080/a.jpg'), BadRequestException);
  await assert.rejects(() => assertSafeExternalUrl('http://clipper-searxng.internal/a.jpg'), BadRequestException);
  await assert.rejects(() => assertSafeExternalUrl('http://169.254.169.254/latest/meta-data'), BadRequestException);
  await assert.rejects(
    () => assertSafeExternalUrl('https://evil.example/img.jpg', async () => [{ address: '10.0.0.2', family: 4 }]),
    BadRequestException,
  );

  const ok = await assertSafeExternalUrl('https://cdn.example.com/match.jpg', async () => [
    { address: '93.184.216.34', family: 4 },
  ]);
  assert.equal(ok.hostname, 'cdn.example.com');
});

test('normalizeSearxngResults & parseResolution handle protocol-relative URLs and filter SVGs', () => {
  assert.deepEqual(parseResolution('1920x1080'), { width: 1920, height: 1080 });
  assert.deepEqual(parseResolution('1280 × 720'), { width: 1280, height: 720 });
  assert.deepEqual(parseResolution('unknown'), {});

  const results = normalizeSearxngResults(
    {
      results: [
        {
          title: 'Arsenal vs Chelsea celebration',
          img_src: '//cdn.sports.example/photo.jpg',
          thumbnail_src: 'https://tse1.mm.bing.net/th?id=OIP.abc',
          url: 'https://sports.example/match',
          resolution: '1600x900',
        },
        {
          title: 'Club crest vector',
          img_src: 'https://cdn.sports.example/logo.svg',
        },
      ],
    },
    'Arsenal vs Chelsea',
  );

  assert.equal(results.length, 1);
  assert.equal(results[0].imageUrl, 'https://cdn.sports.example/photo.jpg');
  assert.equal(results[0].thumbnailUrl, 'https://tse1.mm.bing.net/th?id=OIP.abc');
  assert.equal(results[0].sourceDomain, 'sports.example');
  assert.equal(results[0].width, 1600);
  assert.equal(results[0].height, 900);
  assert.equal(results[0].provider, 'searxng');
});

test('normalizeSerperResults and normalizeWikimediaResults handle sizes and oversized Wikimedia assets', () => {
  const serper = normalizeSerperResults(
    {
      images: [
        {
          title: 'Premier League Match',
          imageUrl: 'https://news.example/pl.jpg',
          thumbnailUrl: 'https://encrypted-tbn0.gstatic.com/images?q=1',
          imageWidth: 1200,
          imageHeight: 675,
          link: 'https://news.example/article',
          domain: 'news.example',
        },
      ],
    },
    'Premier League',
  );
  assert.equal(serper.length, 1);
  assert.equal(serper[0].provider, 'serper');
  assert.equal(serper[0].width, 1200);

  const wiki = normalizeWikimediaResults(
    {
      query: {
        pages: {
          '1': {
            title: 'File:Emirates_Stadium_matchday.jpg',
            imageinfo: [
              {
                url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Emirates_Stadium_matchday.jpg',
                thumburl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Emirates_Stadium_matchday.jpg/640px-Emirates_Stadium_matchday.jpg',
                descriptionurl: 'https://commons.wikimedia.org/wiki/File:Emirates_Stadium_matchday.jpg',
                width: 6000,
                height: 4000,
                size: 25 * 1024 * 1024,
                mime: 'image/jpeg',
              },
            ],
          },
          '2': {
            title: 'File:Logo.svg',
            imageinfo: [
              {
                url: 'https://upload.wikimedia.org/wikipedia/commons/b/bc/Logo.svg',
                width: 800,
                height: 800,
                size: 5000,
                mime: 'image/svg+xml',
              },
            ],
          },
        },
      },
    },
    'Emirates Stadium',
  );
  assert.equal(wiki.length, 1);
  assert.equal(wiki[0].title, 'Emirates Stadium matchday');
  assert.match(wiki[0].imageUrl, /\/1600px-/);
  assert.equal(wiki[0].provider, 'wikimedia');
});

test('rankWebImageResults prefers clean landscape images over watermarked and portrait results', () => {
  const ranked = rankWebImageResults(
    [
      {
        id: '1',
        title: 'Getty photo',
        imageUrl: 'https://media.gettyimages.com/id/123/photo.jpg',
        thumbnailUrl: 'https://media.gettyimages.com/id/123/thumb.jpg',
        sourceDomain: 'gettyimages.com',
        width: 1600,
        height: 900,
        provider: 'searxng',
      },
      {
        id: '2',
        title: 'Portrait player',
        imageUrl: 'https://news.example/portrait.jpg',
        thumbnailUrl: 'https://news.example/portrait.jpg',
        sourceDomain: 'news.example',
        width: 600,
        height: 1000,
        provider: 'searxng',
      },
      {
        id: '3',
        title: 'Clean landscape match',
        imageUrl: 'https://club.example/stadium.jpg',
        thumbnailUrl: 'https://club.example/stadium.jpg',
        sourceDomain: 'club.example',
        width: 1280,
        height: 720,
        provider: 'searxng',
      },
    ],
    'landscape',
    10,
  );
  assert.equal(ranked[0].id, '3');
  assert.equal(ranked[ranked.length - 1].id, '1');
});

test('WebImageService falls back to Wikimedia when SearXNG fails', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: string | URL) => {
      const href = String(input);
      if (href.includes('clipper-searxng')) {
        throw new Error('ECONNREFUSED');
      }
      if (href.includes('commons.wikimedia.org')) {
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '10': {
                  title: 'File:Old_Trafford_pitch.jpg',
                  imageinfo: [
                    {
                      url: 'https://upload.wikimedia.org/wikipedia/commons/1/10/Old_Trafford_pitch.jpg',
                      thumburl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/1/10/Old_Trafford_pitch.jpg/640px-Old_Trafford_pitch.jpg',
                      width: 1600,
                      height: 900,
                      size: 500_000,
                      mime: 'image/jpeg',
                    },
                  ],
                },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`unexpected fetch ${href}`);
    }) as typeof fetch;

    const service = new WebImageService(
      { searxngBaseUrl: 'http://clipper-searxng:8080', serperApiKey: undefined, clipsDir: '/tmp' } as never,
      {} as never,
    );
    const res = await service.search({ query: 'Old Trafford', orientation: 'landscape', source: 'auto', limit: 8 });
    assert.equal(res.provider, 'wikimedia');
    assert.deepEqual(res.providersUsed, ['wikimedia']);
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].title, 'Old Trafford pitch');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
