/**
 * Paritas `buildTemplateJobPayload` dengan body yang dikirim web untuk template yang sama
 * (resolveTemplateForWorkspace + perakitan body di routes/index.tsx), plus aturan override MCP.
 * Jalankan dari apps/api: node --experimental-strip-types src/templates/template-job-payload.spec.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { DEFAULT_CAPTION_STYLE, type WorkspaceTemplateSettings } from '../../../../packages/shared/src/index.ts';
import { resolveTemplateForWorkspace } from '../../../web/src/lib/workspace-templates.ts';
import { serializeWatermarkList } from '../../../web/src/lib/watermark.ts';
import { normalizeSourceWatermark } from '../../../web/src/lib/source-watermark.ts';
import {
  buildTemplateJobPayload,
  resolveTemplateMaxSourceSec,
  summarizeTemplateSettings,
  type TemplateWatermarkKind,
} from './template-job-payload.ts';
import { loadSource } from '../testing/load-source.ts';

const { sanitizeTemplateSettings } =
  loadSource<typeof import('./template-helpers')>(resolve('src/templates/template-helpers.ts'));

const SOURCE_PRESETS = [600, 1200, 1800, 3600, 5400, 7200];

/** Cermin body render langsung di web (`onSubmit` mode auto tanpa review, URL sumber). */
function webBody(
  raw: WorkspaceTemplateSettings,
  opts: { isDemo: boolean; kinds: Map<string, TemplateWatermarkKind>; outroIds: Set<string> },
) {
  const maxCustomMinutes = opts.isDemo ? 120 : 600;
  const resolved = resolveTemplateForWorkspace(raw as never, {
    isDemo: opts.isDemo,
    maxTargetDurationSec: opts.isDemo ? 60 : 180,
    maxCustomMinutes,
    watermarkIds: new Set(opts.kinds.keys()),
    outroIds: opts.outroIds,
  });
  const s = resolved.settings;
  const maxSourceSec = resolved.maxSourceChoice === 'full'
    ? (opts.isDemo ? 7200 : null)
    : resolved.maxSourceChoice === 'custom'
      ? Math.min(maxCustomMinutes, Number(resolved.customMinutes)) * 60
      : Number(resolved.maxSourceChoice);
  // appliedWatermarkLayers: watermark gambar kehilangan chromaKey.
  const layers = s.watermarks.map((wm) =>
    opts.kinds.get(wm.watermarkId) === 'video'
      ? wm
      : { watermarkId: wm.watermarkId, x: wm.x, y: wm.y, scale: wm.scale, opacity: wm.opacity },
  );
  return {
    hookTemplate: s.hookTemplate,
    primarySource: null,
    splitScreen: resolved.splitScreen.enabled ? resolved.splitScreen : null,
    mode: s.mode,
    reframe: s.reframe,
    captions: s.captions,
    hookBanner: s.hookBanner,
    hookMotion: s.hookMotion,
    normalizeAudio: s.normalizeAudio,
    twoSpeakers: s.twoSpeakers,
    facecam: s.facecam,
    aspectRatio: s.aspectRatio,
    captionLanguage: s.captionLanguage,
    transcriptSource: s.transcriptSource,
    captionStyle: s.captions ? s.captionStyle : null,
    customHashtags: s.customHashtags,
    targetDurationSec: s.targetDurationSec,
    watermark: serializeWatermarkList(layers as never),
    sourceWatermark: normalizeSourceWatermark(s.sourceWatermark, { stripResolved: true }),
    outro: s.outroId ? { outroId: s.outroId } : null,
    maxSourceSec,
    clipCount: s.clipCount,
    ...(s.description.trim() ? { description: s.description.trim() } : {}),
  };
}

const json = (v: unknown) => JSON.parse(JSON.stringify(v));

const kinds = new Map<string, TemplateWatermarkKind>([['wm-img', 'image'], ['wm-vid', 'video']]);
const outroIds = new Set(['outro-1']);

const rich = sanitizeTemplateSettings({
  mode: 'auto',
  reviewFirst: false,
  clipCount: 6,
  targetDurationSec: 75,
  maxSourceSec: 2700,
  aspectRatio: '9:16',
  reframe: 'face_tracking',
  facecam: true,
  captions: true,
  captionStyle: { ...DEFAULT_CAPTION_STYLE, preset: 'beast', fontSize: 90, positionY: 0.7 },
  captionLanguage: 'en',
  transcriptSource: 'stt',
  hookBanner: true,
  hookTemplate: 'neon_pulse',
  normalizeAudio: false,
  watermarks: [
    { watermarkId: 'wm-img', x: 0.1, y: 0.1, scale: 0.2, opacity: 0.8, chromaKey: { enabled: true, color: '#00ff00', similarity: 0.2, blend: 0.1 } },
    { watermarkId: 'wm-vid', x: 0.9, y: 0.9, scale: 0.3, opacity: 1, chromaKey: { enabled: true, color: '#00ff00', similarity: 0.2, blend: 0.1 } },
    { watermarkId: 'wm-gone', x: 0.5, y: 0.5, scale: 0.2, opacity: 0.5 },
  ],
  sourceWatermark: { format: 'channel_name', prefix: 'Source:', x: 0.5, y: 0.1, resolvedText: 'stale' },
  outroId: 'outro-1',
  customHashtags: ['gaming', '#Clips'],
  description: '  momen lucu  ',
});

test('parity: rich auto template produces the same body as the web', () => {
  const { payload, skipped } = buildTemplateJobPayload(rich, {}, { isDemo: false, watermarkKinds: kinds, outroIds });
  assert.deepEqual(json(payload), json(webBody(rich, { isDemo: false, kinds, outroIds })));
  assert.deepEqual(skipped, ['watermark wm-gone: deleted from the library']);
  const wms = payload.watermark as Array<Record<string, unknown>>;
  assert.equal(wms.length, 2);
  assert.equal('chromaKey' in wms[0], false, 'image watermark drops chromaKey like the web');
  assert.equal((wms[1].chromaKey as { color: string }).color, '#00FF00');
  assert.equal(payload.maxSourceSec, 2700);
  assert.equal((payload.sourceWatermark as Record<string, unknown>).resolvedText, undefined);
});

test('parity: split screen, deleted outro, single watermark, captions off, demo clamps', () => {
  const settings = sanitizeTemplateSettings({
    mode: 'auto',
    reviewFirst: false,
    clipCount: 8,
    targetDurationSec: 120,
    maxSourceSec: null,
    aspectRatio: '9:16',
    twoSpeakers: true,
    splitScreen: {
      enabled: true, ratio: '60:40', topPct: 55, swap: true, primaryFit: 'cover', secondaryFit: 'contain_blur',
      secondaryVolume: 0.5, matchMode: 'sequential',
      clips: [{ id: 'b1', kind: 'url', url: 'https://example.com/broll.mp4', label: 'B-roll' }],
    },
    captions: false,
    transcriptSource: 'stt',
    watermarks: [{ watermarkId: 'wm-img', x: 0.2, y: 0.3, scale: 0.1, opacity: 0.6 }],
    outroId: 'outro-deleted',
  });
  for (const isDemo of [false, true]) {
    const { payload, skipped } = buildTemplateJobPayload(settings, {}, { isDemo, watermarkKinds: kinds, outroIds });
    assert.deepEqual(json(payload), json(webBody(settings, { isDemo, kinds, outroIds })), `isDemo=${isDemo}`);
    assert.deepEqual(skipped, ['outro outro-deleted: deleted from the library']);
    assert.equal(payload.twoSpeakers, false);
    assert.equal(payload.captionStyle, null);
    assert.equal((payload.splitScreen as { enabled: boolean }).enabled, true);
  }
  const demo = buildTemplateJobPayload(settings, {}, { isDemo: true, watermarkKinds: kinds, outroIds }).payload;
  assert.equal(demo.clipCount, 3);
  assert.equal(demo.targetDurationSec, 60);
  assert.equal(demo.transcriptSource, 'youtube');
  assert.equal(demo.maxSourceSec, 7200);
});

test('parity: custom scan limits round to whole minutes like the web', () => {
  for (const raw of [600, 750, 3610, 36000]) {
    const settings = { ...rich, maxSourceSec: raw };
    const { payload } = buildTemplateJobPayload(settings, {}, { isDemo: false, watermarkKinds: kinds, outroIds });
    assert.equal(payload.maxSourceSec, webBody(settings, { isDemo: false, kinds, outroIds }).maxSourceSec, String(raw));
  }
  assert.equal(resolveTemplateMaxSourceSec(750, false), 780);
  assert.equal(resolveTemplateMaxSourceSec(null, false), null);
  assert.equal(resolveTemplateMaxSourceSec(null, true), 7200);
  assert.ok(SOURCE_PRESETS.includes(resolveTemplateMaxSourceSec(9000, true)!));
});

test('unusable split screen is dropped instead of creating a failing job', () => {
  const noSecondary = sanitizeTemplateSettings({ aspectRatio: '9:16', facecam: true, splitScreen: { enabled: true, clips: [] } });
  const a = buildTemplateJobPayload(noSecondary, {}, { isDemo: false });
  assert.equal(a.payload.splitScreen, null);
  assert.equal(a.payload.facecam, false, 'template stored facecam off because split was active');
  assert.match(a.skipped.join('\n'), /no secondary source/);

  const threePanel = sanitizeTemplateSettings({
    aspectRatio: '9:16',
    splitScreen: {
      enabled: true, layout: 'three_panel',
      clips: [{ id: 'panel-top', kind: 'upload', mediaType: 'image', mediaId: 'm1', label: 'Top' }],
    },
  });
  const b = buildTemplateJobPayload(threePanel, {}, { isDemo: false });
  assert.equal(b.payload.splitScreen, null);
  assert.match(b.skipped.join('\n'), /three-panel/);

  const complete = sanitizeTemplateSettings({
    aspectRatio: '9:16',
    splitScreen: {
      enabled: true, layout: 'three_panel',
      clips: [
        { id: 'panel-top', kind: 'upload', mediaType: 'image', mediaId: 'm1', label: 'Top' },
        { id: 'panel-bottom', kind: 'upload', mediaType: 'image', mediaId: 'm2', label: 'Bottom' },
      ],
    },
  });
  assert.equal((buildTemplateJobPayload(complete, {}, { isDemo: false }).payload.splitScreen as { layout: string }).layout, 'three_panel');
});

test('explicit arguments override template values', () => {
  const { payload } = buildTemplateJobPayload(rich, {
    clipCount: 2,
    targetDurationSec: 30,
    description: 'cari momen debat',
    aspectRatio: '16:9',
    captionLanguage: 'id',
    customHashtags: '#news',
    transcriptSource: 'youtube',
  }, { isDemo: false, watermarkKinds: kinds, outroIds });
  assert.equal(payload.clipCount, 2);
  assert.equal(payload.targetDurationSec, 30);
  assert.equal(payload.description, 'cari momen debat');
  assert.equal(payload.aspectRatio, '16:9');
  assert.equal(payload.facecam, false, 'non-9:16 override clears 9:16-only layouts');
  assert.equal(payload.captionLanguage, 'id');
  assert.equal(payload.customHashtags, '#news');
  assert.equal(payload.transcriptSource, 'youtube');
  assert.equal(payload.hookTemplate, 'neon_pulse', 'untouched template fields stay');
});

test('manual template without ranges falls back to auto; manual override carries ranges', () => {
  const manual = { ...rich, mode: 'manual' as const };
  const a = buildTemplateJobPayload(manual, {}, { isDemo: false });
  assert.equal(a.payload.mode, 'auto');
  assert.match(a.skipped.join('\n'), /manual/);
  const ranges = [{ start: 10, end: 40 }];
  const b = buildTemplateJobPayload(rich, { mode: 'manual', ranges }, { isDemo: false });
  assert.equal(b.payload.mode, 'manual');
  assert.deepEqual(b.payload.ranges, ranges);
  assert.equal('clipCount' in b.payload, false);
  assert.equal('maxSourceSec' in b.payload, false);
  assert.equal('description' in b.payload, false);
});

test('reviewFirst is reported and rendered directly', () => {
  const { skipped } = buildTemplateJobPayload({ ...rich, reviewFirst: true }, {}, { isDemo: false });
  assert.match(skipped.join('\n'), /reviewFirst/);
});

test('summarizeTemplateSettings names the key settings', () => {
  const summary = summarizeTemplateSettings(rich);
  for (const part of ['9:16', 'facecam', '6 clips × 75s', 'captions on (custom)', 'hook neon_pulse', '3 watermarks', 'outro', 'language en']) {
    assert.ok(summary.includes(part), `${part} in ${summary}`);
  }
  assert.match(summarizeTemplateSettings(sanitizeTemplateSettings({ captions: false, hookBanner: false })), /captions off · no hook · no watermark · no outro/);
});

test('template job payload preserves layered freeCrop even when split screen is pruned', () => {
  const layered = {
    layers: [{ x: 0, y: 0, width: 1, height: 1, outX: 0, outY: 0, outWidth: 1, outHeight: 1 }],
  };
  const withBrokenSplit = sanitizeTemplateSettings({
    aspectRatio: '9:16',
    reframe: 'free_crop',
    freeCrop: layered,
    splitScreen: {
      enabled: true,
      layout: 'three_panel',
      clips: [{ id: 'panel-top', kind: 'upload', mediaType: 'image', mediaId: 'm1', label: 'Top' }],
    },
  });
  const { payload, skipped } = buildTemplateJobPayload(withBrokenSplit, {}, { isDemo: false });
  assert.equal(payload.reframe, 'free_crop');
  assert.deepEqual(payload.freeCrop, layered);
  assert.equal(payload.splitScreen, null);
  assert.match(skipped.join('\n'), /three-panel/);
});
