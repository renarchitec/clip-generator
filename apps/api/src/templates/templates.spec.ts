import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  HOOK_TEMPLATES,
  WORKSPACE_TEMPLATE_MAX_PER_USER,
  WORKSPACE_TEMPLATE_NAME_MAX,
} from '../../../../packages/shared/src/index.ts';
import { loadSource } from '../testing/load-source.ts';
import { buildTemplateJobPayload } from './template-job-payload.ts';

const root = join(process.cwd(), '../..');
const { collectTemplateAssetRefs, pruneTemplateAssets, sanitizeTemplateName, sanitizeTemplateSettings } =
  loadSource<typeof import('./template-helpers')>(join(root, 'apps/api/src/templates/template-helpers.ts'));

test('sanitizeTemplateName trims, collapses whitespace, rejects blank, and caps length', () => {
  assert.equal(sanitizeTemplateName('   '), null);
  assert.equal(sanitizeTemplateName(null), null);
  assert.equal(sanitizeTemplateName('  Gaming   Facecam  '), 'Gaming Facecam');
  const longName = 'x'.repeat(WORKSPACE_TEMPLATE_NAME_MAX + 25);
  assert.equal(sanitizeTemplateName(longName)?.length, WORKSPACE_TEMPLATE_NAME_MAX);
});

test('template settings and job payloads keep ten overlays and only valid text metadata', () => {
  const text = { content: 'Title', font: 'Anton', size: 0.06, color: '#fff', bg: null, stroke: '#000', strokeWidth: 0.004, align: 'center' };
  const layers = Array.from({ length: 11 }, (_, index) => ({
    watermarkId: `wm-${index}`,
    text: index === 0 ? { ...text, font: 'unknown' } : text,
  }));
  const settings = sanitizeTemplateSettings({ watermarks: layers });
  assert.deepEqual(settings.watermarks.map(layer => layer.watermarkId), layers.slice(0, 10).map(layer => layer.watermarkId));
  assert.equal(settings.watermarks[0].text, undefined);
  assert.deepEqual(settings.watermarks[9].text, text);
  const { payload } = buildTemplateJobPayload(settings, {}, { isDemo: false });
  assert.deepEqual(payload.watermark, settings.watermarks);
});

test('sanitizeTemplateSettings normalizes every workspace option and enforces exclusivity', () => {
  const settings = sanitizeTemplateSettings({
    mode: 'auto',
    reviewFirst: false,
    clipCount: 99,
    targetDurationSec: 5,
    maxSourceSec: 1800,
    aspectRatio: '9:16',
    reframe: 'face_tracking',
    twoSpeakers: true,
    facecam: true,
    splitScreen: {
      enabled: true,
      layout: 'three_panel',
      ratio: '50:50',
      topPct: 25,
      bottomPct: 25,
      swap: false,
      primaryFit: 'cover',
      secondaryFit: 'contain_blur',
      secondaryVolume: 2.5,
      matchMode: 'sequential',
      clips: [
        { id: 'c1', kind: 'upload', mediaType: 'image', mediaId: 'media-1', label: 'Top', filePath: '/should-be-dropped' },
        { id: 'c2', kind: 'url', url: 'https://example.com/v.mp4', label: 'B-roll' },
        { id: 'bad', kind: 'url', url: 'ftp://invalid', label: 'Bad' },
      ],
    },
    captions: true,
    captionStyle: { preset: 'beast', fontSize: 999 },
    captionLanguage: 'id',
    transcriptSource: 'live_chat_stt',
    hookBanner: true,
    hookTemplate: 'neon_pulse',
    normalizeAudio: false,
    watermarks: [
      { watermarkId: 'wm-1', x: 1.5, y: -0.2, scale: 0.01, opacity: 2, chromaKey: { enabled: true, color: '#00ff00', similarity: 0.9, blend: 0.05 } },
    ],
    outroId: 'outro-1',
    customHashtags: ['#Gaming', 'gaming', 'Valorant!'],
    description: '  Fokus momen lucu dan clutch  ',
  });

  assert.equal(settings.mode, 'auto');
  assert.equal(settings.reviewFirst, false);
  assert.equal(settings.clipCount, 10);
  assert.equal(settings.targetDurationSec, 15);
  assert.equal(settings.maxSourceSec, 1800);
  assert.equal(settings.aspectRatio, '9:16');
  assert.equal(settings.reframe, 'face_tracking');
  // Split screen active forces twoSpeakers and facecam off
  assert.equal(settings.twoSpeakers, false);
  assert.equal(settings.facecam, false);
  assert.ok(settings.splitScreen);
  assert.equal(settings.splitScreen.enabled, true);
  assert.equal(settings.splitScreen.layout, 'three_panel');
  assert.equal(settings.splitScreen.secondaryVolume, 1);
  assert.equal(settings.splitScreen.clips.length, 2);
  assert.equal('filePath' in settings.splitScreen.clips[0], false);
  assert.equal(settings.captionStyle?.fontSize, 120);
  assert.equal(settings.captionLanguage, 'id');
  assert.equal(settings.transcriptSource, 'live_chat_stt');
  assert.equal(settings.hookTemplate, 'neon_pulse');
  assert.deepEqual(settings.hookMotion, { entrance: 'none', exit: 'none' });
  assert.equal(settings.normalizeAudio, false);
  assert.equal(settings.watermarks.length, 1);
  assert.equal(settings.watermarks[0].x, 1);
  assert.equal(settings.watermarks[0].y, 0);
  assert.equal(settings.watermarks[0].scale, 0.03);
  assert.equal(settings.watermarks[0].opacity, 1);
  assert.equal(settings.watermarks[0].chromaKey?.color, '#00FF00');
  assert.equal(settings.watermarks[0].chromaKey?.similarity, 0.5);
  assert.equal(settings.outroId, 'outro-1');
  assert.deepEqual(settings.customHashtags, ['Gaming', 'Valorant']);
  assert.equal(settings.description, 'Fokus momen lucu dan clutch');
  assert.deepEqual(sanitizeTemplateSettings({ hookMotion: { entrance: 'fade', exit: 'zoom' } }).hookMotion, { entrance: 'fade', exit: 'zoom' });
  for (const hookTemplate of HOOK_TEMPLATES) {
    assert.equal(sanitizeTemplateSettings({ hookTemplate }).hookTemplate, hookTemplate);
  }
  assert.equal(sanitizeTemplateSettings({ hookTemplate: 'invalid_hook' }).hookTemplate, 'editorial');
});

test('sanitizeTemplateSettings preserves three-panel topFit and bottomFit and ignores invalid fits', () => {
  const settings = sanitizeTemplateSettings({
    aspectRatio: '9:16',
    splitScreen: {
      enabled: true,
      layout: 'three_panel',
      primaryFit: 'contain_blur',
      topFit: 'contain_blur',
      bottomFit: 'cover',
      clips: [],
    },
  });
  assert.equal(settings.splitScreen?.layout, 'three_panel');
  assert.equal(settings.splitScreen?.primaryFit, 'contain_blur');
  assert.equal(settings.splitScreen?.topFit, 'contain_blur');
  assert.equal(settings.splitScreen?.bottomFit, 'cover');

  const invalid = sanitizeTemplateSettings({
    aspectRatio: '9:16',
    splitScreen: {
      enabled: true,
      layout: 'three_panel',
      topFit: 'invalid',
      bottomFit: 123,
      clips: [],
    },
  });
  assert.equal(invalid.splitScreen?.topFit, undefined);
  assert.equal(invalid.splitScreen?.bottomFit, undefined);
});

test('sanitizeTemplateSettings keeps three-panel banner zoom/pan clamped and drops it for two panels', () => {
  const frames = { topZoom: 1.456, topPanX: -40.4, topPanY: 250, bottomZoom: 0.5, bottomPanX: 'left', bottomPanY: 12 };
  const three = sanitizeTemplateSettings({
    aspectRatio: '9:16',
    splitScreen: { enabled: true, layout: 'three_panel', clips: [], ...frames },
  });
  assert.equal(three.splitScreen?.topZoom, 1.46);
  assert.equal(three.splitScreen?.topPanX, -40);
  assert.equal(three.splitScreen?.topPanY, 100);
  assert.equal(three.splitScreen?.bottomZoom, 1);
  assert.equal(three.splitScreen?.bottomPanX, undefined);
  assert.equal(three.splitScreen?.bottomPanY, 12);

  const two = sanitizeTemplateSettings({ aspectRatio: '9:16', splitScreen: { enabled: true, clips: [], ...frames } });
  assert.equal(two.splitScreen?.topZoom, undefined);
  assert.equal(two.splitScreen?.bottomPanY, undefined);
  assert.equal(sanitizeTemplateSettings({
    aspectRatio: '9:16',
    splitScreen: { enabled: true, loopSecondary: true, clips: [{ id: 'b1', kind: 'upload', mediaId: 'm1' }] },
  }).splitScreen?.loopSecondary, true);
  assert.equal(sanitizeTemplateSettings({
    aspectRatio: '9:16',
    splitScreen: { enabled: true, loopSecondary: false, clips: [{ id: 'b1', kind: 'upload', mediaId: 'm1' }] },
  }).splitScreen?.loopSecondary, undefined);
});

test('sanitizeTemplateSettings disables portrait-only options for 16:9', () => {
  const settings = sanitizeTemplateSettings({
    aspectRatio: '16:9',
    twoSpeakers: true,
    facecam: true,
    splitScreen: { enabled: true, clips: [] },
  });
  assert.equal(settings.twoSpeakers, false);
  assert.equal(settings.facecam, false);
  assert.equal(settings.splitScreen, null);
});

test('collectTemplateAssetRefs & pruneTemplateAssets strip unowned or deleted assets while keeping URL clips', () => {
  const settings = sanitizeTemplateSettings({
    aspectRatio: '9:16',
    watermarks: [
      { watermarkId: 'wm-ok', x: 0.5, y: 0.5, scale: 0.2, opacity: 0.8 },
      { watermarkId: 'wm-gone', x: 0.2, y: 0.2, scale: 0.2, opacity: 0.8 },
    ],
    outroId: 'outro-gone',
    splitScreen: {
      enabled: true,
      ratio: '50:50',
      swap: false,
      primaryFit: 'cover',
      secondaryFit: 'contain_blur',
      secondaryVolume: 0,
      matchMode: 'auto',
      clips: [
        { id: 'c1', kind: 'upload', mediaId: 'media-ok', label: 'Keep' },
        { id: 'c2', kind: 'upload', mediaId: 'media-gone', label: 'Drop' },
        { id: 'c3', kind: 'clip', clipId: 'clip-gone', label: 'Drop clip' },
        { id: 'c4', kind: 'url', url: 'https://example.com/a.mp4', label: 'Keep URL' },
      ],
    },
  });

  const refs = collectTemplateAssetRefs([settings]);
  assert.deepEqual(refs.watermarkIds.sort(), ['wm-gone', 'wm-ok']);
  assert.deepEqual(refs.outroIds, ['outro-gone']);
  assert.deepEqual(refs.mediaIds.sort(), ['media-gone', 'media-ok']);
  assert.deepEqual(refs.clipIds, ['clip-gone']);

  const pruned = pruneTemplateAssets(settings, {
    watermarkIds: new Set(['wm-ok']),
    outroIds: new Set(),
    mediaIds: new Set(['media-ok']),
    clipIds: new Set(),
  });
  assert.deepEqual(pruned.watermarks.map((w) => w.watermarkId), ['wm-ok']);
  assert.equal(pruned.outroId, null);
  assert.deepEqual(
    pruned.splitScreen?.clips.map((c) => c.id),
    ['c1', 'c4'],
  );
});

test('WorkspaceTemplate Prisma schema, migration, module, and controller contract', async () => {
  const [schema, migration, appModule, controller, service] = await Promise.all([
    readFile(join(root, 'apps/api/prisma/schema.prisma'), 'utf8'),
    readFile(
      join(
        root,
        'apps/api/prisma/migrations/20261129120000_workspace_templates/migration.sql',
      ),
      'utf8',
    ),
    readFile(join(root, 'apps/api/src/app.module.ts'), 'utf8'),
    readFile(join(root, 'apps/api/src/templates/templates.controller.ts'), 'utf8'),
    readFile(join(root, 'apps/api/src/templates/templates.service.ts'), 'utf8'),
  ]);

  assert.match(schema, /model WorkspaceTemplate \{[\s\S]*?@@map\("workspace_templates"\)/);
  assert.match(schema, /workspaceTemplates\s+WorkspaceTemplate\[\]/);
  assert.match(migration, /CREATE TABLE "workspace_templates"/);
  assert.match(migration, /"isDefault" BOOLEAN NOT NULL DEFAULT false/);
  assert.match(migration, /"settings" JSONB NOT NULL/);
  assert.match(migration, /ON DELETE CASCADE/);
  assert.match(appModule, /TemplatesModule/);
  assert.match(controller, /@Controller\('templates'\)/);
  assert.match(controller, /@Get\(\)/);
  assert.match(controller, /@Post\(\)/);
  assert.match(controller, /@Patch\(':id'\)/);
  assert.match(controller, /@Delete\(':id'\)/);
  assert.equal(WORKSPACE_TEMPLATE_MAX_PER_USER, 30);
  assert.match(service, /WORKSPACE_TEMPLATE_MAX_PER_USER/);
  assert.match(service, /\$transaction/);
});

test('sanitizeTemplateSettings preserves layered and legacy freeCrop and drops malformed layered', () => {
  const layered = {
    layers: [
      { x: 0, y: 0, width: 1, height: 0.7, outX: 0, outY: 0, outWidth: 1, outHeight: 0.7 },
      { x: 0.2, y: 0.2, width: 0.4, height: 0.4, outX: 0.5, outY: 0.5, outWidth: 0.4, outHeight: 0.4 },
    ],
  };
  const ok = sanitizeTemplateSettings({ reframe: 'free_crop', freeCrop: layered });
  assert.deepEqual(ok.freeCrop, layered);

  const legacy = sanitizeTemplateSettings({ reframe: 'free_crop', freeCrop: { centerX: 0.3, centerY: 0.7, scale: 1.5 } });
  assert.deepEqual(legacy.freeCrop, { centerX: 0.3, centerY: 0.7, scale: 1.5 });

  const bad = sanitizeTemplateSettings({ reframe: 'free_crop', freeCrop: { layers: [] } });
  assert.equal(bad.freeCrop, null);

  assert.throws(
    () => sanitizeTemplateSettings({ reframe: 'free_crop', freeCrop: { layers: [] } }, { strictFreeCropWrite: true }),
    /1 to 4 valid normalized crop layers/,
  );
  assert.throws(
    () => sanitizeTemplateSettings({ reframe: 'center_crop', freeCrop: { layers: [] } }, { strictFreeCropWrite: true }),
    /1 to 4 valid normalized crop layers/,
  );
  const nonFreeCrop = sanitizeTemplateSettings({ reframe: 'center_crop', freeCrop: layered }, { strictFreeCropWrite: true });
  assert.equal('freeCrop' in nonFreeCrop, false);
});
