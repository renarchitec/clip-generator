import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NotFoundException } from '@nestjs/common';
import { HOOK_TEMPLATES, type JobData, type ManualRange, type SplitScreenConfig } from '@clipper/shared';
import { loadSource } from '../testing/load-source.ts';

const resolve = createRequire(import.meta.url).resolve;
const { ClipsController } = loadSource<typeof import('./clips.controller')>(resolve('./clips.controller.ts'));
const { ClipEditorService, normalizeCompositionAnalysisOrigins } = loadSource<typeof import('./clip-editor.service')>(resolve('./clip-editor.service.ts'));
const { parseClipEditorRequest, parseCompositionPreviewRequest } = loadSource<typeof import('./clip-editor-settings')>(resolve('./clip-editor-settings.ts'));
const { JobEventsService } = loadSource<typeof import('../queue/job-events.service')>(resolve('../queue/job-events.service.ts'));
const { computePendingClipsCount } = loadSource<typeof import('../queue/queue.constants')>(resolve('../queue/queue.constants.ts'));
const { QueueListener } = loadSource<typeof import('../queue/queue.listener')>(resolve('../queue/queue.listener.ts'));
const request = (mode: 'new' | 'overwrite' = 'overwrite') => ({ mode, settings: { start: 12, end: 22, hookText: 'New hook' } });
const result = { clips: [{ file: 'clip-01.mp4', start: 12, end: 22, title: 'Title' }] };
const rect = { x: 0, y: 0, w: 0.5, h: 0.5 };
const facecamLayout = { facecam: rect, content: { ...rect, x: 0.5 }, ratio: 0.35, swap: true };

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const clipsDir = await mkdtemp(join(tmpdir(), 'editor-contract-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  const originalPath = 'parent/clip-01.mp4';
  await mkdir(join(clipsDir, 'parent'));
  await mkdir(join(clipsDir, 'resolved'));
  await writeFile(join(clipsDir, originalPath), 'before');
  await writeFile(join(clipsDir, 'resolved/source.mp4'), 'source');
  const original = {
    id: 'source-clip', jobId: 'parent', title: 'Title', startSec: 10, endSec: 20,
    workspaceId: 'original-workspace',
    filePath: originalPath, deletedAt: null, editorRevision: 0, editorSettings: null as unknown,
    viralScore: 87, hookText: 'Old hook',
    job: {
      id: 'parent', url: 'media://original', status: 'done', runSeq: 3, userId: 'owner',
      primarySource: { kind: 'upload', mediaId: 'original', filePath: 'stored/source.mp4' },
      watermark: { watermarkId: 'wm', filePath: 'stored/wm.png', x: 0.5, y: 0.5, scale: 0.2, opacity: 1 },
      outro: { outroId: 'outro', filePath: 'stored/outro.mp4' }, captionStyle: null, sourceWatermark: null,
      splitScreen: null as SplitScreenConfig | null, ranges: undefined as ManualRange[] | undefined, reframe: 'center_crop', captions: true, normalizeAudio: true,
      hookBanner: true, twoSpeakers: false, facecam: true, aspectRatio: '9:16', customHashtags: [],
    },
  };
  const jobs: (JobData & { watermarks: { filePath: string }[]; outro: { filePath: string } })[] = [];
  const copies: typeof original[] = [];
  let beforeRenderReturns = async (_id: string): Promise<unknown> => result;
  let state = 'completed';
  const removedJobs = new Set<string>();
  let queuedJob: {
    id: string;
    data: typeof jobs[number];
    returnvalue?: unknown;
    getState(): Promise<string>;
    waitUntilFinished(): Promise<unknown>;
    remove(): Promise<void>;
  } | undefined;
  let beforeCommit = async () => undefined;
  let commitStarted = false;
  let writes = 0;
  const redis = new Map<string, string>();
  let progressListener: ((event: { jobId: string; data: unknown }) => void) | undefined;
  let sourcePath = 'resolved/source.mp4';
  let sourceOwned = true;
  const prisma = {
    workspace: {
      findUnique: async ({ where }: { where: { id: string; userId: string } }) => {
        assert.equal(where.userId, 'owner');
        return where.id === original.workspaceId
          ? { preset: { channelHandle: '@editlab', defaultClipGoal: 'follow_series' } }
          : null;
      },
    },
    clip: {
      findFirst: async ({ where }: { where: { id: string; deletedAt: null; job: { userId: string } } }) => {
        assert.equal(where.deletedAt, null);
        const found = [original, ...copies].find((clip) => clip.id === where.id && clip.job.userId === where.job.userId);
        return found && !found.deletedAt ? structuredClone(found) : null;
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        assert.equal(where.id, original.id);
        return { workspaceId: original.workspaceId };
      },
      updateMany: async ({ where, data }: { where: typeof original; data: { editorRevision: number | { increment: number } } }) => {
        if (where.editorRevision !== original.editorRevision || where.filePath !== original.filePath || where.job.runSeq !== original.job.runSeq) return { count: 0 };
        writes++;
        Object.assign(original, data, {
          editorRevision: typeof data.editorRevision === 'number' ? data.editorRevision : original.editorRevision + data.editorRevision.increment,
        });
        return { count: 1 };
      },
      create: async ({ data }: { data: typeof original }) => {
        const copy = { ...original, editorRevision: 0, ...data, id: 'copy-clip' };
        copies.push(copy);
        return { id: copy.id };
      },
    },
    $transaction: async (run: (tx: { clip: unknown }) => unknown) => {
      commitStarted = true;
      await beforeCommit();
      return run(prisma);
    },
  };
  const events = new JobEventsService();
  const service = new ClipEditorService(...([
    prisma, { clipsDir },
    {
      resolvePrimarySource: async (userId: string, url: string, reference: typeof original.job.primarySource) => {
        assert.equal(userId, 'owner');
        if (!sourceOwned) throw new NotFoundException();
        assert.ok(!('filePath' in reference));
        return { url, primarySource: { ...reference, filePath: sourcePath, durationSec: 60 } };
      },
      resolveSplitScreen: async () => null,
      resolveThreePanelRanges: async (_user: string, ranges: unknown) => ranges,
    },
    { retainForRender: () => () => undefined, resolveSettings: async (settings: { watermarkId: string }, owner: string) => {
      assert.equal(owner, 'owner');
      assert.equal(settings.watermarkId, 'wm');
      assert.ok(!('filePath' in settings));
      return [{ ...settings, filePath: 'resolved/wm.png' }];
    } },
    { resolveSettings: async (settings: { outroId: string }, owner: string) => {
      assert.equal(owner, 'owner');
      assert.deepEqual(settings, { outroId: 'outro' });
      return { ...settings, filePath: 'resolved/outro.mp4', durationSec: 2 };
    } },
    { assertJobAllowed: async () => undefined },
    {
      resolveForGet: async () => ({
        sourceUrl: null,
        sourceTimelineOffset: 10,
        sourcePrep: { status: 'preparing', rangeKey: '10:20' },
      }),
      stream: async () => undefined,
      retryPrepare: async () => ({ status: 'preparing', rangeKey: '10:20' }),
    },
    { client: Promise.resolve({
      set: async (key: string, value: string) => redis.set(key, value),
      get: async (key: string) => redis.get(key) ?? null,
    }),
      add: async (_name: string, data: typeof jobs[number], options: { jobId: string }) => {
      jobs.push(data);
      assert.equal(data.jobId, options.jobId);
      queuedJob = {
        id: data.jobId, data, getState: async () => state,
        remove: async () => {
          removedJobs.add(data.jobId);
          state = 'removed';
        },
        waitUntilFinished: async () => {
          await mkdir(join(clipsDir, data.jobId));
          await writeFile(join(clipsDir, data.jobId, 'clip-01.mp4'), 'after');
          const returned = await beforeRenderReturns(data.jobId);
          queuedJob!.returnvalue = returned;
          return returned;
        },
      };
      return queuedJob;
    },
      getJob: async (id: string) => queuedJob?.id === id ? queuedJob : undefined,
    }, { on: (event: string, listener: (event: { jobId: string; data: unknown }) => void) => {
      if (event === 'progress') progressListener = listener;
    } }, undefined, events,
  ] as unknown as ConstructorParameters<typeof ClipEditorService>));
  return {
    service, original, jobs, copies, clipsDir, originalPath, redis, events,
    setSourcePath: (path: string) => { sourcePath = path; },
    removeSourceAccess: () => { sourceOwned = false; },
    setResult: (fn: typeof beforeRenderReturns) => { beforeRenderReturns = fn; },
    setQueueState: (next: string) => { state = next; },
    setBeforeCommit: (fn: typeof beforeCommit) => { beforeCommit = fn; },
    commitStarted: () => commitStarted,
    emitProgress: (jobId: string, data: unknown) => progressListener?.({ jobId, data }),
    fail: (nextState = 'failed') => { state = nextState; beforeRenderReturns = async () => { throw new Error('worker error'); }; },
    wasRemovedFromQueue: (id: string) => removedJobs.has(id),
    writes: () => writes,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
/** POST then poll the status endpoint until the background render settles. */
async function saveAndWait(f: Fixture, body: unknown = request(), id = 'source-clip') {
  const accepted = await f.service.save(id, 'owner', undefined, body);
  assert.equal(accepted.status, 'rendering');
  assert.match(accepted.renderId, /^clip-editor-/);
  for (let i = 0; i < 200; i++) {
    const status = await f.service.getRenderStatus(id, 'owner', accepted.renderId);
    if (status.status !== 'rendering') return status;
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error('render did not settle');
}

function httpStatus(status: number) {
  return (error: unknown) => (error as { getStatus?: () => number }).getStatus?.() === status;
}

test('GET accepts optional sourceStart/sourceEnd for prep without changing persisted settings', async (t) => {
  const f = await fixture(t);
  f.original.job.primarySource = { kind: 'url', mediaId: '', filePath: '' } as typeof f.original.job.primarySource;
  const editorSource = (f.service as unknown as {
    editorSource: {
      resolveForGet: (
        id: string,
        user: string,
        url: string,
        start: number,
        end: number,
      ) => Promise<unknown>;
    };
  }).editorSource;
  const prior = editorSource.resolveForGet.bind(editorSource);
  const captured: { start: number; end: number }[] = [];
  editorSource.resolveForGet = async (_id, _user, _url, start, end) => {
    captured.push({ start, end });
    return {
      sourceUrl: '/clips/source-clip/editor/source/test-fingerprint-range',
      sourceTimelineOffset: start,
      sourcePrep: { status: 'ready', rangeKey: `${start}:${end}` },
    };
  };
  const editor = await f.service.get('source-clip', 'owner', { start: 11.5, end: 18 });
  assert.deepEqual(captured[0], { start: 11.5, end: 18 });
  assert.equal(editor.settings.start, 10);
  assert.equal(editor.settings.end, 20);
  assert.equal(editor.sourceTimelineOffset, 11.5);
  assert.equal(editor.sourcePrep?.rangeKey, '11.5:18');
  editorSource.resolveForGet = prior;
});

test('editor returns owned video sources and retries the chosen secondary URL', async (t) => {
  const f = await fixture(t);
  const url = 'https://www.youtube.com/watch?v=shared';
  f.original.job.url = url;
  f.original.job.primarySource = { kind: 'url', mediaId: '', filePath: '' };
  f.original.job.splitScreen = {
    enabled: true, ratio: '50:50', swap: false, primaryFit: 'cover', secondaryFit: 'cover',
    secondaryVolume: 0.5, syncOffsetSec: -2, matchMode: 'sequential',
    clips: [
      { id: 'upload-card', kind: 'upload', mediaId: 'asset', startSec: 1, label: 'Upload' },
      { id: 'clip-card', kind: 'clip', clipId: 'other-clip', startSec: 2, label: 'Clip' },
      { id: 'url-card', kind: 'url', url, startSec: 10, endSec: 20, label: 'Remote' },
      { id: 'image-card', kind: 'upload', mediaType: 'image', mediaId: 'image', label: 'Image' },
    ],
  };
  const source = (f.service as unknown as { editorSource: import('./clip-editor-source.service').ClipEditorSourceService }).editorSource;
  const resolved: unknown[][] = [];
  const retried: unknown[][] = [];
  source.resolveForGet = async (id, owner, url, start, end, secondaryId) => {
    resolved.push([id, owner, url, start, end, secondaryId]);
    return {
      sourceUrl: secondaryId ? '/clips/source-clip/editor/source/secondary-fingerprint' : null,
      sourceTimelineOffset: start,
      sourcePrep: { status: secondaryId ? 'ready' : 'preparing', rangeKey: `${start}:${end}` },
    };
  };
  source.retryPrepare = async (...args) => {
    retried.push(args);
    return { status: 'preparing', rangeKey: '10:20' };
  };
  const controller = new ClipsController(...[{}, {}, f.service, source, {}, {}] as ConstructorParameters<typeof ClipsController>);
  const owner = { id: 'owner' };
  const view = await controller.getEditor('source-clip', undefined, undefined, owner);
  assert.deepEqual(view.secondarySources, {
    'upload-card': { url: '/api/media/asset/file', timelineOffset: 1, prep: null },
    'clip-card': { url: '/api/clips/other-clip/stream', timelineOffset: 2, prep: null },
    'url-card': { url: '/api/clips/source-clip/editor/source/secondary-fingerprint',
      timelineOffset: 10, prep: { status: 'ready', rangeKey: '10:20' } },
  });
  assert.deepEqual(resolved, [
    ['source-clip', 'owner', url, 10, 20, undefined],
    ['source-clip', 'owner', url, 10, 20, 'url-card'],
  ]);
  const expanded = await controller.getEditor('source-clip', '11', '18', owner, 'url-card', '13', '19');
  assert.equal(expanded.settings.start, 10);
  assert.equal(expanded.secondarySources?.['url-card'].prep?.rangeKey, '13:19');
  assert.deepEqual(resolved.at(-1), ['source-clip', 'owner', url, 13, 19, 'url-card']);
  assert.throws(() => controller.getEditor('source-clip', undefined, undefined, owner, 'url-card', '13'),
    httpStatus(400));
  await assert.rejects(controller.getEditor('source-clip', undefined, undefined, owner, 'upload-card', '13', '19'),
    httpStatus(404));
  await controller.retryEditorSource('source-clip', { secondaryClipId: 'url-card' }, owner);
  await controller.retryEditorSource('source-clip', undefined, owner);
  assert.deepEqual(retried, [
    ['source-clip', 'owner', url, 10, 20, 'url-card'],
    ['source-clip', 'owner', url, 10, 20],
  ]);
  await controller.retryEditorSource('source-clip', { secondaryClipId: 'url-card', start: 13, end: 19 }, owner);
  assert.deepEqual(retried.at(-1), ['source-clip', 'owner', url, 13, 19, 'url-card']);
  const clamped = await controller.getEditor('source-clip', undefined, undefined, owner, 'url-card', '0', '50');
  assert.equal(clamped.secondarySources?.['url-card'].prep?.rangeKey, '10:20');
  await controller.retryEditorSource('source-clip', { secondaryClipId: 'url-card', start: 0, end: 50 }, owner);
  assert.deepEqual(retried.at(-1), ['source-clip', 'owner', url, 10, 20, 'url-card']);
  await assert.rejects(controller.getEditor('source-clip', undefined, undefined, owner, 'url-card', '21', '50'),
    httpStatus(400));
  assert.throws(() => controller.retryEditorSource('source-clip', { secondaryClipId: 'url-card', start: 13 }, owner),
    httpStatus(400));
  await assert.rejects(controller.retryEditorSource('source-clip', { secondaryClipId: 'upload-card' }, owner), httpStatus(404));
  await assert.rejects(controller.retryEditorSource('source-clip', { secondaryClipId: 'url-card' }, { id: 'stranger' }), httpStatus(404));
  const split = f.original.job.splitScreen;
  delete split.clips[2].endSec;
  const bounded = await controller.getEditor('source-clip', undefined, undefined, owner, 'url-card', '15', '3000');
  assert.equal(bounded.secondarySources?.['url-card'].prep?.rangeKey, '15:915');
  await controller.retryEditorSource('source-clip', { secondaryClipId: 'url-card', start: 15, end: 3000 }, owner);
  assert.deepEqual(retried.at(-1), ['source-clip', 'owner', url, 15, 915, 'url-card']);
  const timeline = [{ atStart: 0, atEnd: 10, clipId: 'url-card', sourceStartSec: 4 }];
  f.original.job.ranges = [{ start: 10, end: 20, splitTimeline: timeline }];
  await writeFile(join(f.clipsDir, 'resolved/source.mkv'), 'unsupported');
  f.setSourcePath('resolved/source.mkv');
  const withTimeline = await controller.getEditor('source-clip', undefined, undefined, owner);
  assert.deepEqual(withTimeline.splitTimeline, timeline);
  assert.equal(withTimeline.secondarySources?.['clip-card'].url, null);
  assert.equal(withTimeline.secondarySources?.['url-card'].prep?.rangeKey, '10:41');
  await controller.retryEditorSource('source-clip', { secondaryClipId: 'url-card' }, owner);
  assert.deepEqual(retried.at(-1), ['source-clip', 'owner', url, 10, 41, 'url-card']);
  f.removeSourceAccess();
  assert.equal((await controller.getEditor('source-clip', undefined, undefined, owner)).secondarySources?.['upload-card'].url, null);
  f.original.job.splitScreen.layout = 'three_panel';
  const threePanel = await controller.getEditor('source-clip', undefined, undefined, owner);
  assert.equal(threePanel.settings.splitScreen?.syncOffsetSec, undefined);
  assert.equal(threePanel.secondarySources, undefined);
});

test('editor restores the original cuts for stitched and legacy clip end times', async (t) => {
  const f = await fixture(t);
  const primarySegments = [{ startSec: 10, endSec: 12 }, { startSec: 40, endSec: 43 }];
  f.original.job.ranges = [{ start: 10, end: 16, title: f.original.title }, { start: 10, end: 43, primarySegments }];
  for (const endSec of [15, 43]) {
    f.original.endSec = endSec;
    const { settings } = await f.service.get('source-clip', 'owner');
    assert.deepEqual(settings.primarySegments, primarySegments);
    assert.deepEqual([settings.start, settings.end], [10, 43]);
  }
});

test('offset-only edits preserve the existing split timeline through save and snapshot', async (t) => {
  const f = await fixture(t);
  const split: SplitScreenConfig = {
    enabled: true, ratio: '50:50', swap: false, primaryFit: 'cover', secondaryFit: 'cover',
    secondaryVolume: 0.5, matchMode: 'sequential',
    clips: [{ id: 'b1', kind: 'url', url: 'https://www.youtube.com/watch?v=secondary', label: 'Remote' }],
  };
  const timeline = [{ atStart: 0, atEnd: 10, clipId: 'b1', sourceStartSec: 3 }];
  f.original.job.facecam = false;
  f.original.job.splitScreen = split;
  f.original.job.ranges = [{ start: 10, end: 20, splitTimeline: timeline }];
  const media = (f.service as unknown as { media: import('../media/media-resolver.service').MediaResolverService }).media;
  media.resolveSplitScreen = async (_, config) => config as SplitScreenConfig;
  f.setResult(async () => ({ clips: [{ ...result.clips[0], start: 10, end: 20 }] }));
  assert.equal((await saveAndWait(f, {
    mode: 'overwrite', settings: { start: 10, end: 20, splitScreen: { ...split, syncOffsetSec: 1.25, loopSecondary: true } },
  })).status, 'done');
  assert.deepEqual(f.jobs[0].ranges?.[0].splitTimeline, timeline);
  assert.equal((await f.service.get('source-clip', 'owner')).settings.splitScreen?.syncOffsetSec, 1.25);
  assert.equal((await f.service.get('source-clip', 'owner')).settings.splitScreen?.loopSecondary, true);

  f.setResult(async () => result);
  assert.equal((await saveAndWait(f)).status, 'done');
  assert.equal(f.jobs[1].ranges?.[0].splitTimeline, undefined);
  assert.equal(f.jobs[1].splitScreen?.syncOffsetSec, 1.25);
  assert.equal(f.jobs[1].splitScreen?.loopSecondary, true);
});

test('composition analysis restores original B-roll coordinates after a nonzero proxy origin', () => {
  const shifts = new Map([['b1', 12]]);
  const normalized = normalizeCompositionAnalysisOrigins({
    splitTimeline: [{ atStart: 0, atEnd: 2, clipId: 'b1', sourceStartSec: 3, sourceEndSec: 4 }],
  }, shifts);
  assert.equal(normalized?.splitTimeline?.[0].sourceStartSec, 15);
  assert.equal(normalized?.splitTimeline?.[0].sourceEndSec, 16);
  const empty = normalizeCompositionAnalysisOrigins({ splitTimeline: [{ atStart: 0, atEnd: 1, clipId: 'b1', sourceStartSec: 1 }] }, new Map());
  assert.equal(empty?.splitTimeline?.[0].sourceStartSec, 1);
});

test('editor persists both cut tracks, computes kept duration, and clears an explicit null timeline', async (t) => {
  const f = await fixture(t);
  f.original.job.facecam = false;
  f.original.job.splitScreen = {
    enabled: true, ratio: '50:50', swap: false, primaryFit: 'cover', secondaryFit: 'cover',
    secondaryVolume: 0.5, matchMode: 'sequential',
    clips: [{ id: 'b1', kind: 'url', url: 'https://www.youtube.com/watch?v=secondary', label: 'Remote' }],
  };
  const media = (f.service as unknown as { media: import('../media/media-resolver.service').MediaResolverService }).media;
  media.resolveSplitScreen = async (_, config) => config as SplitScreenConfig;
  const primarySegments = [{ startSec: 12, endSec: 13.25 }, { startSec: 19.5, endSec: 22 }];
  const splitTimeline = [
    { atStart: 0, atEnd: 0.3, clipId: 'b1', sourceStartSec: 2, sourceEndSec: 2.2 },
    { atStart: 0.3, atEnd: 3.75, clipId: 'b1', sourceStartSec: 8, sourceEndSec: 9 },
  ];
  const settings = { start: 10, end: 20, primarySegments, splitTimeline };
  assert.equal((await saveAndWait(f, { mode: 'overwrite', settings })).status, 'done');
  assert.equal(f.jobs[0].params.targetDurationSec, 3.75);
  assert.deepEqual(f.jobs[0].ranges?.[0].primarySegments, primarySegments);
  assert.deepEqual(f.jobs[0].ranges?.[0].splitTimeline, splitTimeline);
  const view = await f.service.get('source-clip', 'owner');
  assert.equal(view.settings.start, 12);
  assert.equal(view.settings.end, 22);
  assert.deepEqual(view.settings.primarySegments, primarySegments);
  assert.deepEqual(view.settings.splitTimeline, splitTimeline);
  assert.deepEqual(view.splitTimeline, splitTimeline);

  assert.equal((await saveAndWait(f, {
    mode: 'overwrite', settings: { start: 12, end: 22, primarySegments: [{ startSec: 12, endSec: 22 }], splitTimeline: null },
  })).status, 'done');
  const cleared = await f.service.get('source-clip', 'owner');
  assert.equal(cleared.settings.primarySegments, null);
  assert.equal(cleared.settings.splitTimeline, null);
  assert.equal(cleared.splitTimeline, undefined);
  assert.equal(f.jobs[1].ranges?.[0].primarySegments, undefined);

  // Overwrite and Save as new keep explicit B array with later-than-primary coordinates and signed offset across outer trim changes
  const lateB = [
    { atStart: 0, atEnd: 4, clipId: 'b1', sourceStartSec: 0 },
    { atStart: 4, atEnd: 10, clipId: 'b1', sourceStartSec: 10 },
  ];
  const splitWithNegOffset = { ...f.original.job.splitScreen, syncOffsetSec: -2 };
  assert.equal((await saveAndWait(f, {
    mode: 'overwrite',
    settings: {
      start: 13,
      end: 16,
      primarySegments: [{ startSec: 13, endSec: 14 }, { startSec: 15, endSec: 16 }],
      splitScreen: splitWithNegOffset,
      splitTimeline: lateB,
    },
  })).status, 'done');
  assert.deepEqual(f.jobs[2].ranges?.[0].splitTimeline, lateB);
  assert.equal(f.jobs[2].splitScreen?.syncOffsetSec, -2);
  const afterOverwrite = await f.service.get('source-clip', 'owner');
  assert.deepEqual(afterOverwrite.settings.splitTimeline, lateB);

  assert.equal((await saveAndWait(f, {
    mode: 'new',
    settings: {
      start: 14,
      end: 17,
      splitScreen: splitWithNegOffset,
      splitTimeline: lateB,
    },
  })).status, 'done');
  assert.deepEqual(f.jobs[3].ranges?.[0].splitTimeline, lateB);
  assert.equal(f.jobs[3].splitScreen?.syncOffsetSec, -2);
});

test('editor rejects invalid cut timing, duration bounds, and secondary references', async (t) => {
  const f = await fixture(t);
  for (const patch of [
    { primarySegments: [] },
    { primarySegments: [{ startSec: 12, endSec: 12.18 }] },
    { primarySegments: [{ startSec: 12, endSec: 18 }, { startSec: 17, endSec: 22 }] },
    { primarySegments: [{ startSec: 12, endSec: 22 }, { startSec: 55, endSec: 61 }] },
    { splitTimeline: [{ atStart: 0, atEnd: 1, clipId: 'b1' }] },
    { splitTimeline: [{ atStart: 0, atEnd: 0.1, clipId: 'b1' }] },
    { splitTimeline: [{ atStart: 0, atEnd: 1, clipId: 'b1', sourceStartSec: 1, sourceEndSec: 1.04 }] },
    { splitTimeline: [{ atStart: 0, atEnd: 1, clipId: 'b1' }, { atStart: 0.5, atEnd: 1.5, clipId: 'b1' }] },
  ]) {
    await assert.rejects(f.service.save('source-clip', 'owner', undefined, {
      mode: 'overwrite', settings: { start: 12, end: 22, ...patch },
    }), httpStatus(400));
  }
  assert.equal(f.jobs.length, 0);
});

test('GET scopes to owner and infers public editor defaults from the source job', async (t) => {
  const { service } = await fixture(t);
  await assert.rejects(service.get('source-clip', 'other-user'), httpStatus(404));
  await assert.rejects(service.save('source-clip', 'other-user', undefined, request()), httpStatus(404));
  const editor = await service.get('source-clip', 'owner');
  assert.equal(editor.sourceUrl, '/api/media/original/file');
  assert.equal(editor.settings.start, 10);
  assert.equal(editor.settings.end, 20);
  assert.equal(editor.settings.hookText, 'Old hook');
  assert.equal(editor.settings.facecamLayout, null);
  assert.ok(!JSON.stringify(editor).includes('filePath'));
});

test('GET previews owned source clips but not remote, missing, inaccessible, or unsupported local sources', async (t) => {
  const f = await fixture(t);
  const get = () => f.service.get('source-clip', 'owner');
  f.original.job.primarySource = { kind: 'url', mediaId: '', filePath: '' };
  assert.equal((await get()).sourceUrl, null);
  f.original.job.primarySource = { kind: 'clip', clipId: 'owned-source', filePath: 'stored/source.mp4' } as unknown as typeof f.original.job.primarySource;
  assert.equal((await get()).sourceUrl, '/api/clips/owned-source/stream');
  f.setSourcePath('resolved/missing.mp4');
  assert.equal((await get()).sourceUrl, null);
  await writeFile(join(f.clipsDir, 'resolved/source.mov'), 'legacy QuickTime');
  f.setSourcePath('resolved/source.mov');
  assert.equal((await get()).sourceUrl, null);
  f.setSourcePath('resolved/source.mp4');
  f.removeSourceAccess();
  assert.equal((await get()).sourceUrl, null);
});

test('validates absolute trim, normalized crops, mode and asset reference shape', () => {
  assert.deepEqual(parseClipEditorRequest({ ...request(), settings: { ...request().settings, facecamLayout } }).settings.facecamLayout, facecamLayout);
  const overlays = parseClipEditorRequest({
    ...request(),
    settings: {
      ...request().settings,
      watermark: [
        { watermarkId: 'wm-1', x: 0.25, y: 0.35, scale: 0.22, opacity: 0.85 },
        { watermarkId: 'wm-2', x: 0.8, y: 0.15, scale: 0.18, opacity: 1, chromaKey: { enabled: true, color: '#00ff00', similarity: 0.2, blend: 0.08 } },
      ],
      sourceWatermark: { prefix: 'Source:', format: 'channel_name', icon: 'auto', text: null, x: 0.42, y: 0.88, fontSize: 28, opacity: 0.9, style: 'pill_dark' },
      captionStyle: { position: 'bottom', positionY: 0.72 },
      outro: { outroId: 'out-1' },
    },
  });
  assert.equal(Array.isArray(overlays.settings.watermark) ? overlays.settings.watermark.length : 0, 2);
  assert.equal(overlays.settings.captionStyle?.positionY, 0.72);
  assert.equal(overlays.settings.sourceWatermark?.x, 0.42);
  assert.deepEqual(overlays.settings.outro, { outroId: 'out-1' });
  assert.deepEqual(parseClipEditorRequest({
    ...request(),
    settings: { ...request().settings, hookMotion: { entrance: 'fade', exit: 'slide' } },
  }).settings.hookMotion, { entrance: 'fade', exit: 'slide' });
  assert.equal(HOOK_TEMPLATES.length, 29);
  for (const hookTemplate of HOOK_TEMPLATES) {
    assert.equal(parseClipEditorRequest({
      ...request(),
      settings: { ...request().settings, hookTemplate },
    }).settings.hookTemplate, hookTemplate);
  }
  for (const hookOverlayPosition of ['top', 'middle', 'bottom', null]) {
    assert.equal(parseClipEditorRequest({
      ...request(),
      settings: { ...request().settings, hookOverlayPosition },
    }).settings.hookOverlayPosition, hookOverlayPosition);
  }
  for (const body of [
    { ...request(), mode: 'replace' },
    { ...request(), settings: { start: 22, end: 12 } },
    { ...request(), settings: { start: 0, end: Infinity } },
    { ...request(), settings: { ...request().settings, facecamLayout: { ...facecamLayout, facecam: { ...rect, x: 0.8 } } } },
    { ...request(), settings: { ...request().settings, facecamLayout: { ...facecamLayout, ratio: 1 } } },
    { ...request(), settings: { ...request().settings, outro: { outroId: 'outro', filePath: 'fake' } } },
    { ...request(), settings: { ...request().settings, watermark: { watermarkId: 'wm', x: 0.5, y: 0.5, scale: 0.2, opacity: 1, filePath: 'fake' } } },
    { ...request(), settings: { ...request().settings, splitScreen: { enabled: true, ratio: '50:50', swap: false, primaryFit: 'cover', secondaryFit: 'cover', secondaryVolume: 0, matchMode: 'sequential', clips: [{ kind: 'upload', mediaId: 'm', filePath: 'fake' }] } } },
    { ...request(), settings: { ...request().settings, hookMotion: { entrance: 'spin', exit: 'fade' } } },
    { ...request(), settings: { ...request().settings, hookTemplate: 'unknown_hook_template' } },
    { ...request(), settings: { ...request().settings, hookOverlayPosition: 'left' } },
  ]) assert.throws(() => parseClipEditorRequest(body), httpStatus(400));
});

test('overwrite waits for successful staged output and commits only the target clip', async (t) => {
  const f = await fixture(t);
  f.setResult(async () => {
    assert.equal(f.writes(), 0);
    assert.equal(await readFile(join(f.clipsDir, f.originalPath), 'utf8'), 'before');
    return result;
  });
  const body = { ...request(), settings: { ...request().settings, facecamLayout, hookOverlayPosition: 'bottom' } };
  const status = await saveAndWait(f, body);
  assert.equal(status.status, 'done');
  assert.equal(status.mode, 'overwrite');
  assert.equal(status.clipId, 'source-clip');
  assert.deepEqual(status.pendingSettings?.facecamLayout, facecamLayout);
  const [job] = f.jobs;
  assert.match(job.jobId, /^clip-editor-/);
  assert.equal(job.mode, 'manual');
  assert.deepEqual(job.ranges.map(({ start, end }) => [start, end]), [[12, 22]]);
  assert.equal(job.hookText, 'New hook');
  assert.equal(job.hookOverlayPosition, 'bottom');
  assert.deepEqual(job.workspaceContext, { channelHandle: '@editlab', defaultClipGoal: 'follow_series' });
  assert.deepEqual(job.facecamLayout, facecamLayout);
  assert.equal(job.primarySource?.filePath, 'resolved/source.mp4');
  assert.equal(job.renderBudgetMs, 10 * 60 * 1000);
  assert.equal(job.watermarks[0].filePath, 'resolved/wm.png');
  assert.equal(job.outro.filePath, 'resolved/outro.mp4');
  assert.equal(f.original.job.runSeq, 3);
  assert.equal(f.original.editorRevision, 1);
  assert.equal(f.original.workspaceId, 'original-workspace');
  assert.equal(await readFile(join(f.clipsDir, f.original.filePath), 'utf8'), 'after');
  assert.ok(!JSON.stringify(f.original.editorSettings).includes('filePath'));
  const view = await f.service.get('source-clip', 'owner');
  assert.equal(view.clip.editorRevision, 1);
  assert.equal(view.settings.hookOverlayPosition, 'bottom');
  assert.deepEqual(view.settings.facecamLayout, facecamLayout);
});

test('new mode saves a sibling, retaining the original row and file', async (t) => {
  const f = await fixture(t);
  f.setBeforeCommit(async () => {
    f.original.workspaceId = 'new-workspace';
    return undefined;
  });
  const status = await saveAndWait(f, request('new'));
  assert.equal(status.status, 'done');
  assert.equal(status.mode, 'new');
  assert.equal(status.clipId, 'copy-clip');
  assert.deepEqual(f.service.finishedRenders('owner'), [{
    renderId: f.jobs[0].jobId, clipId: 'copy-clip', sourceClipId: 'source-clip', jobId: 'parent', mode: 'new', status: 'done',
  }]);
  assert.equal(f.original.editorRevision, 0);
  assert.equal(f.original.startSec, 10);
  assert.equal(f.copies[0].jobId, f.original.jobId);
  assert.equal(f.copies[0].workspaceId, 'new-workspace');
  const copy = await f.service.get('copy-clip', 'owner');
  assert.equal(copy.settings.start, 12);
  assert.equal(copy.clip.editorRevision, 0);
  assert.equal(await readFile(join(f.clipsDir, f.originalPath), 'utf8'), 'before');
});

test('worker failure or invalid output never replaces existing clip', async (t) => {
  const f = await fixture(t);
  f.fail();
  assert.equal((await saveAndWait(f)).status, 'failed');
  f.setResult(async () => ({ clips: [{ ...result.clips[0], file: '../parent/clip-01.mp4' }] }));
  const invalid = await saveAndWait(f);
  assert.equal(invalid.status, 'failed');
  assert.ok(invalid.error);
  assert.equal(f.writes(), 0);
  assert.equal(await readFile(join(f.clipsDir, f.originalPath), 'utf8'), 'before');
  for (const job of f.jobs) await assert.rejects(stat(join(f.clipsDir, job.jobId)), { code: 'ENOENT' });
});

test('a second save for the same clip is rejected while one renders, and allowed afterwards', async (t) => {
  const f = await fixture(t);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  f.setResult(async () => {
    await gate;
    return result;
  });
  const first = await f.service.save('source-clip', 'owner', undefined, request());
  await assert.rejects(f.service.save('source-clip', 'owner', undefined, request()), httpStatus(409));
  assert.equal((await f.service.getRenderStatus('source-clip', 'owner', first.renderId)).status, 'rendering');
  assert.equal(f.jobs.length, 1);
  release();
  for (let i = 0; i < 200 && (await f.service.getRenderStatus('source-clip', 'owner', first.renderId)).status === 'rendering'; i++) {
    await new Promise((done) => setTimeout(done, 5));
  }
  assert.equal((await f.service.getRenderStatus('source-clip', 'owner', first.renderId)).clipId, 'source-clip');
  assert.equal(f.writes(), 1);
  assert.equal(await readFile(join(f.clipsDir, f.original.filePath), 'utf8'), 'after');
  f.setResult(async () => result);
  assert.equal((await saveAndWait(f)).status, 'done');
});

test('a save that fails validation or queueing releases the clip for the next attempt', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.service.save('source-clip', 'owner', undefined, { ...request(), mode: 'replace' }), httpStatus(400));
  f.removeSourceAccess();
  await assert.rejects(f.service.save('source-clip', 'owner', undefined, request()), httpStatus(404));
  await assert.rejects(f.service.save('source-clip', 'owner', undefined, request()), httpStatus(404));
  assert.equal(f.jobs.length, 0);
});

test('render status is owner and clip scoped; unknown ids are 404', async (t) => {
  const f = await fixture(t);
  const { renderId } = await f.service.save('source-clip', 'owner', undefined, request());
  await assert.rejects(f.service.getRenderStatus('source-clip', 'other-user', renderId), httpStatus(404));
  await assert.rejects(f.service.getRenderStatus('other-clip', 'owner', renderId), httpStatus(404));
  await assert.rejects(f.service.getRenderStatus('source-clip', 'owner', 'clip-editor-unknown'), httpStatus(404));
  for (let i = 0; i < 200 && (await f.service.getRenderStatus('source-clip', 'owner', renderId)).status === 'rendering'; i++) {
    await new Promise((done) => setTimeout(done, 5));
  }
});

test('a timeout keeps the original and leaves cleanup to the terminal worker event', async (t) => {
  const f = await fixture(t);
  f.fail('active');
  const timedOut = await saveAndWait(f);
  assert.equal(timedOut.status, 'failed');
  assert.match(timedOut.error ?? '', /belum selesai/);
  assert.equal(f.writes(), 0);
  assert.equal(await readFile(join(f.clipsDir, f.originalPath), 'utf8'), 'before');
  const [{ jobId }] = f.jobs;
  assert.equal(f.redis.get(`cancel:${jobId}`), '1');
  assert.equal((await stat(join(f.clipsDir, jobId))).isDirectory(), true);
  const listener = new QueueListener(...([
    {}, { client: Promise.resolve({ get: async (key: string) => f.redis.get(key), del: async (key: string) => f.redis.delete(key) }) },
    {}, {}, { clipsDir: f.clipsDir },
  ] as unknown as ConstructorParameters<typeof QueueListener>));
  await (listener as unknown as { onCompleted(id: string, data: unknown): Promise<void> }).onCompleted(jobId, result);
  await assert.rejects(stat(join(f.clipsDir, jobId)), { code: 'ENOENT' });
});

test('editor queue events cannot mutate the parent job or expose partial output', async () => {
  const listener = new QueueListener(...([
    {}, { client: Promise.resolve({ get: async () => null }) },
    { job: { findUnique: () => assert.fail('must not consult jobs for an editor render') } },
    {}, {},
  ] as unknown as ConstructorParameters<typeof QueueListener>));
  const isolated = listener as unknown as {
    onProgress(id: string, data: unknown): Promise<void>;
    onCompleted(id: string, data: unknown): Promise<void>;
    onFailed(id: string, data: string): Promise<void>;
  };
  const editorId = 'clip-editor-11111111-1111-4111-8111-111111111111';
  await isolated.onProgress(editorId, {});
  await isolated.onCompleted(editorId, result);
  await isolated.onFailed(editorId, 'failed');
});

test('GET reports the active render only while rendering, owner and clip scoped', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.service.get('source-clip', 'owner')).activeRender, null);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  f.setResult(async () => { await gate; return result; });
  const { renderId } = await f.service.save('source-clip', 'owner', undefined, request());
  const view = await f.service.get('source-clip', 'owner');
  assert.equal(view.clip.editorRevision, 0);
  assert.equal(view.settings.hookText, 'Old hook');
  assert.equal(view.activeRender?.renderId, renderId);
  assert.equal(view.activeRender?.mode, 'overwrite');
  assert.equal(view.activeRender?.status, 'rendering');
  assert.equal(view.activeRender?.pendingSettings?.hookText, 'New hook');
  assert.ok(!JSON.stringify(view.activeRender?.pendingSettings).includes('filePath'));
  assert.equal((await f.service.get('source-clip', 'other-user').catch(() => 'denied')), 'denied');
  release();
  for (let i = 0; i < 200 && (await f.service.getRenderStatus('source-clip', 'owner', renderId)).status === 'rendering'; i++) {
    await new Promise((done) => setTimeout(done, 5));
  }
  assert.equal((await f.service.get('source-clip', 'owner')).activeRender, null);
});

test('active renders list only the owner source clips and empties after finish', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(f.service.activeClipIds('owner'), []);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  f.setResult(async () => { await gate; return result; });
  const { renderId } = await f.service.save('source-clip', 'owner', undefined, request());
  assert.deepEqual(f.service.activeClipIds('owner'), ['source-clip']);
  assert.deepEqual(f.service.activeClipIds('other-user'), []);
  release();
  for (let i = 0; i < 200 && (await f.service.getRenderStatus('source-clip', 'owner', renderId)).status === 'rendering'; i++) {
    await new Promise((done) => setTimeout(done, 5));
  }
  assert.deepEqual(f.service.activeClipIds('owner'), []);
});

test('render status and active list include worker progress with elapsed seconds', async (t) => {
  const f = await fixture(t);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  f.setResult(async () => { await gate; return result; });
  const { renderId } = await f.service.save('source-clip', 'owner', undefined, request());
  f.emitProgress(renderId, { stage: 'download', percent: 33.6, message: 'mengunduh clip 1/1' });
  const status = await f.service.getRenderStatus('source-clip', 'owner', renderId);
  assert.equal(status.status, 'rendering');
  assert.equal(status.progress?.stage, 'download');
  assert.equal(status.progress?.percent, 34);
  assert.equal(status.progress?.message, 'mengunduh clip 1/1');
  assert.equal(typeof status.progress?.elapsedSec, 'number');
  const [active] = f.service.activeRenders('owner');
  assert.equal(active?.renderId, renderId);
  assert.equal(active?.clipId, 'source-clip');
  assert.equal(active?.jobId, 'parent');
  assert.equal(active?.workspaceId, 'original-workspace');
  assert.equal(active?.mode, 'overwrite');
  assert.equal(active?.status, 'rendering');
  assert.equal(active?.title, 'Title');
  assert.equal(active?.progress?.stage, 'download');
  assert.deepEqual(f.service.activeRenderByClipId('owner').get('source-clip'), active);
  assert.equal(f.service.activeRenderByClipId('other-user').size, 0);

  const snapshot = { id: 'parent', clips: [{ id: 'source-clip', editorRevision: 0 }] } as import('../queue/job-events.service').JobSnapshot;
  const received: unknown[] = [];
  const subscription = f.events.watch('parent').subscribe((event) => received.push(event.clips[0]));
  f.events.publish(snapshot, 'owner');
  f.events.publish(snapshot, 'other-user');
  subscription.unsubscribe();
  assert.deepEqual(received, [
    { id: 'source-clip', editorRevision: 0, activeRender: active },
    { id: 'source-clip', editorRevision: 0, activeRender: null },
  ]);
  release();
  for (let i = 0; i < 200 && (await f.service.getRenderStatus('source-clip', 'owner', renderId)).status === 'rendering'; i++) {
    await new Promise((done) => setTimeout(done, 5));
  }
});

test('cancel render sets the worker cancel key and blocks later commit', async (t) => {
  const f = await fixture(t);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  f.setResult(async () => { await gate; return result; });
  const { renderId } = await f.service.save('source-clip', 'owner', undefined, request());
  const cancelled = await f.service.cancelRender('source-clip', 'owner', renderId);
  assert.equal(cancelled.status, 'failed');
  assert.equal(cancelled.error, 'Render dibatalkan.');
  assert.equal(f.redis.get(`cancel:${renderId}`), '1');
  release();
  for (let i = 0; i < 200; i++) {
    if ((await f.service.get('source-clip', 'owner')).activeRender === null) break;
    await new Promise((done) => setTimeout(done, 5));
  }
  const settled = await f.service.getRenderStatus('source-clip', 'owner', renderId);
  assert.equal(settled.status, 'failed');
  assert.equal(f.writes(), 0);
  assert.equal(await readFile(join(f.clipsDir, f.originalPath), 'utf8'), 'before');
});

test('cancel removes a queued render and releases the save lock quickly', async (t) => {
  const f = await fixture(t);
  f.setQueueState('waiting');
  const { renderId } = await f.service.save('source-clip', 'owner', undefined, request());
  const cancelled = await f.service.cancelRender('source-clip', 'owner', renderId);
  assert.equal(cancelled.status, 'failed');
  assert.equal(cancelled.error, 'Render dibatalkan.');
  assert.equal(f.redis.get(`cancel:${renderId}`), '1');
  assert.equal(f.wasRemovedFromQueue(renderId), true);
  for (let i = 0; i < 200 && (await f.service.get('source-clip', 'owner')).activeRender !== null; i++) {
    await new Promise((done) => setTimeout(done, 5));
  }
  f.setQueueState('completed');
  const next = await f.service.save('source-clip', 'owner', undefined, request());
  assert.equal(next.status, 'rendering');
  let settled = false;
  for (let i = 0; i < 200; i++) {
    const status = await f.service.getRenderStatus('source-clip', 'owner', next.renderId);
    if (status.status !== 'rendering') {
      assert.equal(status.status, 'done');
      settled = true;
      break;
    }
    await new Promise((done) => setTimeout(done, 5));
  }
  assert.equal(settled, true);
});

test('cancel during commit returns 409 and never rewrites a successful commit as failed', async (t) => {
  const f = await fixture(t);
  let releaseCommit: () => void = () => undefined;
  const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve; });
  f.setBeforeCommit(async () => { await commitGate; });
  const { renderId } = await f.service.save('source-clip', 'owner', undefined, request());
  for (let i = 0; i < 200 && !f.commitStarted(); i++) {
    await new Promise((done) => setTimeout(done, 5));
  }
  assert.equal(f.commitStarted(), true);
  await assert.rejects(f.service.cancelRender('source-clip', 'owner', renderId), httpStatus(409));
  releaseCommit();
  let settled = false;
  for (let i = 0; i < 200; i++) {
    const status = await f.service.getRenderStatus('source-clip', 'owner', renderId);
    if (status.status !== 'rendering') {
      assert.equal(status.status, 'done');
      settled = true;
      break;
    }
    await new Promise((done) => setTimeout(done, 5));
  }
  assert.equal(settled, true);
  const terminal = await f.service.cancelRender('source-clip', 'owner', renderId);
  assert.equal(terminal.status, 'done');
  assert.equal(terminal.error, undefined);
});

test('the active renders route is declared before the :id routes', async () => {
  const source = await readFile(resolve('./clips.controller.ts'), 'utf8');
  const active = source.indexOf("@Get('editor/renders/active')");
  assert.ok(active > 0);
  assert.ok(active < source.indexOf("@Get(':id/editor')"));
});

test('the 409 for a clip being rendered carries the renderId', async (t) => {
  const f = await fixture(t);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  f.setResult(async () => { await gate; return result; });
  const first = await f.service.save('source-clip', 'owner', undefined, request());
  const error = await f.service.save('source-clip', 'owner', undefined, request()).then(() => null, (e: unknown) => e) as
    { getStatus(): number; getResponse(): { statusCode: number; message: string; renderId: string } };
  assert.equal(error.getStatus(), 409);
  assert.deepEqual(
    { ...error.getResponse() },
    { statusCode: 409, message: 'Klip ini sedang dirender. Tunggu sampai selesai.', error: 'Conflict', renderId: first.renderId },
  );
  release();
  for (let i = 0; i < 200 && (await f.service.getRenderStatus('source-clip', 'owner', first.renderId)).status === 'rendering'; i++) {
    await new Promise((done) => setTimeout(done, 5));
  }
});

test('the save lock is released after a failed render and after a wait timeout', async (t) => {
  const f = await fixture(t);
  f.fail();
  assert.equal((await saveAndWait(f)).status, 'failed');
  assert.equal((await f.service.get('source-clip', 'owner')).activeRender, null);
  f.fail('active');
  assert.equal((await saveAndWait(f)).status, 'failed');
  f.setResult(async () => result);
  assert.equal((await saveAndWait(f)).status, 'done');
});

test('a stuck finish promise cannot hold the save lock past the wait limit plus margin', async (t) => {
  const f = await fixture(t);
  f.setResult(() => new Promise(() => undefined));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { renderId } = await f.service.save('source-clip', 'owner', undefined, request());
  await assert.rejects(f.service.save('source-clip', 'owner', undefined, request()), httpStatus(409));
  t.mock.timers.tick(30 * 60 * 1000 + 29 * 1000);
  await assert.rejects(f.service.save('source-clip', 'owner', undefined, request()), httpStatus(409));
  t.mock.timers.tick(2 * 1000);
  const status = await f.service.getRenderStatus('source-clip', 'owner', renderId);
  assert.equal(status.status, 'failed');
  assert.equal((await f.service.get('source-clip', 'owner')).activeRender, null);
  f.setResult(async () => result);
  assert.equal((await f.service.save('source-clip', 'owner', undefined, request())).status, 'rendering');
});

test('failed render restores sanitized pending settings and mode', async (t) => {
  const f = await fixture(t);
  f.original.job.facecam = false;
  const splitScreen: SplitScreenConfig = {
    enabled: true, ratio: '50:50', swap: false, primaryFit: 'cover', secondaryFit: 'cover',
    secondaryVolume: 0, matchMode: 'sequential',
    clips: [{ id: 'secondary', kind: 'upload', mediaId: 'second', label: 'Secondary' }],
  };
  const media = (f.service as unknown as { media: import('../media/media-resolver.service').MediaResolverService }).media;
  media.resolveSplitScreen = async () => ({
    ...splitScreen, clips: [{ ...splitScreen.clips[0], filePath: 'private/second.mp4' }],
  });
  f.fail();
  const status = await saveAndWait(f, { ...request('new'), settings: { ...request().settings, splitScreen } });
  assert.equal(status.status, 'failed');
  assert.equal(status.mode, 'new');
  assert.equal(status.pendingSettings?.hookText, 'New hook');
  assert.deepEqual(status.pendingSettings?.splitScreen, splitScreen);
  assert.ok(!JSON.stringify(status.pendingSettings).includes('filePath'));

  const view = await f.service.get('source-clip', 'owner');
  assert.equal(view.activeRender, null);
  assert.deepEqual(view.lastRender, { renderId: f.jobs[0].jobId, ...status });
  assert.equal(view.settings.hookText, 'Old hook');
  assert.equal(view.clip.editorRevision, 0);
  assert.deepEqual(f.service.finishedRenders('owner'), [{
    renderId: f.jobs[0].jobId, clipId: 'source-clip', sourceClipId: 'source-clip',
    jobId: 'parent', mode: 'new', status: 'failed', error: status.error,
  }]);
});

test('only live clips from the current job run reduce the pending count', () => {
  const clips = [
    { filePath: 'job/clip-01.mp4' },
    { filePath: 'job/r2-clip-01.mp4', deletedAt: '2026-12-06T00:00:00Z' },
    { filePath: 'job/r2-clip-02.mp4' },
  ];
  const job = { mode: 'manual', status: 'running', runSeq: 2, clips, ranges: [{}, {}] };
  assert.equal(computePendingClipsCount(job), 1);
  assert.equal(computePendingClipsCount({ ...job, runSeq: 1 }), 1);
  assert.equal(computePendingClipsCount({ ...job, status: 'done' }), 0);
});

test('controller and editor service isolate remote primary and secondary previews per user', async (t) => {
  const { Writable } = await import('node:stream');
  const {
    ClipEditorSourceService,
    paddedDownloadRange,
    sourceFingerprint,
    workspaceScopeId,
  } = loadSource<typeof import('./clip-editor-source.service')>(resolve('./clip-editor-source.service.ts'));

  const f = await fixture(t);
  const url = 'https://www.youtube.com/watch?v=shared-caller';
  const splitScreen: SplitScreenConfig = {
    enabled: true, ratio: '50:50', swap: false, primaryFit: 'cover', secondaryFit: 'cover',
    secondaryVolume: 0.5, syncOffsetSec: 0, matchMode: 'sequential',
    clips: [{ id: 'url-card', kind: 'url', url, startSec: 10, endSec: 20, label: 'Remote' }],
  };
  f.original.job.url = url;
  f.original.job.primarySource = { kind: 'url', mediaId: '', filePath: '' };
  f.original.job.splitScreen = structuredClone(splitScreen);
  f.copies.push({
    ...structuredClone(f.original),
    id: 'other-clip',
    job: { ...structuredClone(f.original.job), id: 'other-job', userId: 'other' },
  });

  // Legacy unscoped files on disk must not satisfy either caller.
  const [dlStart, dlEnd] = paddedDownloadRange(10, 20);
  for (const fp of [
    sourceFingerprint(url, 10, 20),
    sourceFingerprint(url, dlStart, dlEnd),
    sourceFingerprint(url, 10, 20, 'url-card'),
  ]) {
    const dir = join(f.clipsDir, '.editor-source', 'cache', fp);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'source.mp4'), 'legacy-unscoped');
    await writeFile(join(dir, 'meta.json'), JSON.stringify({
      url, startSec: 0, endSec: 35, durationSec: 35, reachedEof: false,
    }));
  }

  const queuedCookies: string[] = [];
  const realSource = new ClipEditorSourceService(...[
    { clipsDir: f.clipsDir },
    {
      add: async (_name: string, data: { outPath: string; ytdlpCookiesEncrypted?: string }) => {
        queuedCookies.push(data.ytdlpCookiesEncrypted ?? 'none');
        return {
          waitUntilFinished: async () => {
            const staged = join(f.clipsDir, data.outPath);
            await mkdir(join(staged, '..'), { recursive: true });
            await writeFile(staged, `bytes-${data.ytdlpCookiesEncrypted}`);
            return { file: data.outPath, durationSec: 35, width: 1280, height: 720 };
          },
          getState: async () => 'completed',
          remove: async () => undefined,
        };
      },
    },
    { close: async () => undefined },
    { payload: async (userId: string) => ({ ytdlpCookiesEncrypted: `cookie-${userId}` }) },
  ] as unknown as ConstructorParameters<typeof ClipEditorSourceService>);

  (f.service as unknown as { editorSource: typeof realSource }).editorSource = realSource;
  const controller = new ClipsController(...[{}, {}, f.service, realSource, {}, {}] as ConstructorParameters<typeof ClipsController>);

  const ownerFirst = await controller.getEditor('source-clip', undefined, undefined, { id: 'owner' });
  const otherFirst = await controller.getEditor('other-clip', undefined, undefined, { id: 'other' });
  assert.equal(ownerFirst.sourceUrl, null);
  assert.equal(otherFirst.sourceUrl, null);
  assert.equal(ownerFirst.secondarySources?.['url-card'].url, null);
  assert.equal(otherFirst.secondarySources?.['url-card'].url, null);

  let ownerReady = ownerFirst;
  let otherReady = otherFirst;
  for (let i = 0; i < 100 && (!ownerReady.sourceUrl || !otherReady.sourceUrl
    || !ownerReady.secondarySources?.['url-card'].url || !otherReady.secondarySources?.['url-card'].url); i++) {
    await new Promise((done) => setTimeout(done, 10));
    ownerReady = await controller.getEditor('source-clip', undefined, undefined, { id: 'owner' });
    otherReady = await controller.getEditor('other-clip', undefined, undefined, { id: 'other' });
  }

  const ownerPrimaryFp = sourceFingerprint(url, dlStart, dlEnd, undefined, workspaceScopeId('owner'));
  const otherPrimaryFp = sourceFingerprint(url, dlStart, dlEnd, undefined, workspaceScopeId('other'));
  assert.equal(ownerReady.sourceUrl, `/clips/source-clip/editor/source/${ownerPrimaryFp}`);
  assert.equal(otherReady.sourceUrl, `/clips/other-clip/editor/source/${otherPrimaryFp}`);
  assert.notEqual(ownerPrimaryFp, otherPrimaryFp);
  assert.ok(queuedCookies.includes('cookie-owner'));
  assert.ok(queuedCookies.includes('cookie-other'));

  const chunks: Buffer[] = [];
  await new Promise<void>((resolveStream, rejectStream) => {
    const res = Object.assign(
      new Writable({ write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); } }),
      { setHeader: () => undefined, status: () => res, headersSent: false },
    );
    res.on('finish', () => resolveStream());
    res.on('error', rejectStream);
    controller.streamEditorSource('source-clip', ownerPrimaryFp, undefined, res as never, { id: 'owner' }).catch(rejectStream);
  });
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'bytes-cookie-owner');

  await assert.rejects(
    controller.streamEditorSource('source-clip', ownerPrimaryFp, undefined, {} as never, { id: 'other' }),
    NotFoundException,
  );
  await assert.rejects(
    controller.streamEditorSource('other-clip', ownerPrimaryFp, undefined, {} as never, { id: 'other' }),
    NotFoundException,
  );
});

test('NLE settings validation enforces 30fps grid, motion limits, caption edit normalization, and reflow', () => {
  const {
    parseCaptionPrepRequest,
    parseCompositionPreviewRequest,
  } = loadSource<typeof import('./clip-editor-settings')>(resolve('./clip-editor-settings.ts'));
  const {
    editorSegmentFrames,
    editorTotalFrames,
    reflowMotionSegments,
  } = loadSource<typeof import('@clipper/shared')>(resolve('../../../../packages/shared/src/index.ts'));

  assert.equal(editorSegmentFrames(12, 13.25), 38);
  assert.equal(editorSegmentFrames(19.5, 22), 75);
  assert.equal(editorTotalFrames(12, 22, [{ startSec: 12, endSec: 13.25 }, { startSec: 19.5, endSec: 22 }]), 113);

  const valid = parseClipEditorRequest({
    mode: 'overwrite',
    compositionPreviewKey: 'comp_0123456789abcdef',
    settings: {
      start: 10,
      end: 20,
      captionCueEdits: [
        { cueId: 'cue_1', text: '  Hello\n\tworld  {\\b1} \\N  ', startSec: 10.5, endSec: 12.0 },
        { cueId: 'cue_2', hidden: true },
      ],
      motionSegments: [
        { id: 'm1', startSec: 0, endSec: 1, preset: 'zoom_in', intensity: 0.15, easing: 'ease_in_out' },
        { id: 'm2', startSec: 1, endSec: 2, preset: 'pan_left', intensity: 0.25, easing: 'linear' },
      ],
    },
  });
  assert.equal(valid.compositionPreviewKey, 'comp_0123456789abcdef');
  assert.equal(valid.settings.captionCueEdits?.[0]?.text, 'Hello world {\\b1} \\N');
  assert.equal(valid.settings.captionCueEdits?.[1]?.hidden, true);
  assert.equal(valid.settings.motionSegments?.length, 2);

  const cleared = parseClipEditorRequest({
    mode: 'overwrite',
    settings: { start: 10, end: 20, captionCueEdits: [], motionSegments: [] },
  });
  assert.equal(cleared.settings.captionCueEdits, null);
  assert.equal(cleared.settings.motionSegments, null);

  for (const bad of [
    { start: 10, end: 10.15 },
    { start: 10, end: 20, motionSegments: [{ id: 'm1', startSec: 0.01, endSec: 1, preset: 'zoom_in', intensity: 0.15, easing: 'linear' }] },
    { start: 10, end: 20, motionSegments: [{ id: 'm1', startSec: 0, endSec: 0.1, preset: 'zoom_in', intensity: 0.15, easing: 'linear' }] },
    { start: 10, end: 20, motionSegments: [{ id: 'm1', startSec: 0, endSec: 1, preset: 'zoom_in', intensity: 0.4, easing: 'linear' }] },
    { start: 10, end: 20, motionSegments: [
      { id: 'm1', startSec: 0, endSec: 1, preset: 'zoom_in', intensity: 0.15, easing: 'linear' },
      { id: 'm2', startSec: 0.5, endSec: 1.5, preset: 'zoom_out', intensity: 0.15, easing: 'linear' },
    ] },
    { start: 10, end: 20, captionCueEdits: [{ cueId: 'cue_1' }] },
    { start: 10, end: 20, captionCueEdits: [{ cueId: 'cue_1', text: '   ' }] },
    { start: 10, end: 20, captionCueEdits: [{ cueId: 'cue_1', text: 'bad\u0007bell' }] },
  ]) {
    assert.throws(() => parseClipEditorRequest({ mode: 'overwrite', settings: bad }), { name: 'BadRequestException' });
  }

  const coalesced = reflowMotionSegments(
    [{ id: 'mot_a', startSec: 0, endSec: 4, preset: 'punch_in', intensity: 0.2, easing: 'ease_in_out' }],
    [{ startSec: 10, endSec: 14 }],
    [{ startSec: 10, endSec: 11 }, { startSec: 12, endSec: 14 }],
  );
  assert.deepEqual(coalesced.map((s) => [s.id, s.startSec, s.endSec]), [['mot_a', 0, 3]]);

  const splitReflow = reflowMotionSegments(
    [{ id: 'mot_a', startSec: 0, endSec: 4, preset: 'punch_in', intensity: 0.2, easing: 'ease_in_out' }],
    [{ startSec: 10, endSec: 14 }],
    [{ startSec: 10, endSec: 11 }, { startSec: 20, endSec: 21 }, { startSec: 12, endSec: 14 }],
  );
  assert.deepEqual(
    splitReflow.map((s) => [s.id, s.startSec, s.endSec]),
    [['mot_a_1', 0, 1], ['mot_a_2', 2, 4]],
  );

  assert.equal(parseCompositionPreviewRequest({ settings: { start: 0, end: 2 }, baseRevision: 3 }).baseRevision, 3);
  assert.equal(parseCaptionPrepRequest({ ranges: [{ startSec: 0, endSec: 30 }] }).ranges?.length, 1);
  assert.throws(() => parseCaptionPrepRequest({ ranges: [{ startSec: 0, endSec: 1801 }] }), { name: 'BadRequestException' });
});

test('NLE save & QueueListener persist editorCaptionSource, enforce 422 caption_source_incomplete, and propagate across overwrite/new', async (t) => {
  const f = await fixture(t);
  const captionSource = {
    version: 1 as const,
    coveredRanges: [{ startSec: 10, endSec: 20 }],
    cues: [
      {
        id: 'cue_hello',
        startSec: 11,
        endSec: 13,
        text: 'Hello there',
        words: [
          { startSec: 11, endSec: 12, text: 'Hello' },
          { startSec: 12, endSec: 13, text: 'there' },
        ],
      },
      { id: 'cue_next', startSec: 14, endSec: 16, text: 'General Kenobi' },
    ],
  };
  (f.original as Record<string, unknown>).editorCaptionSource = structuredClone(captionSource);

  const initialView = await f.service.get('source-clip', 'owner');
  assert.equal(initialView.captionSourceStatus, 'ready');
  assert.deepEqual(initialView.captionCues, captionSource);

  // Unknown cueId -> 400; overlapping edit -> 400; uncovered EDL with captions enabled -> 422 caption_source_incomplete.
  await assert.rejects(
    f.service.save('source-clip', 'owner', undefined, {
      mode: 'overwrite',
      settings: { start: 10, end: 20, captionCueEdits: [{ cueId: 'unknown_id', hidden: true }] },
    }),
    (err: { getStatus?: () => number }) => err.getStatus?.() === 400,
  );
  await assert.rejects(
    f.service.save('source-clip', 'owner', undefined, {
      mode: 'overwrite',
      settings: { start: 10, end: 20, captionCueEdits: [{ cueId: 'cue_hello', startSec: 11, endSec: 14.5 }] },
    }),
    (err: { getStatus?: () => number }) => err.getStatus?.() === 400,
  );
  await assert.rejects(
    f.service.save('source-clip', 'owner', undefined, {
      mode: 'overwrite',
      settings: { start: 10, end: 25, captions: true, captionCueEdits: [{ cueId: 'cue_hello', text: 'Updated' }] },
    }),
    (err: { getStatus?: () => number; getResponse?: () => { code?: string } }) =>
      err.getStatus?.() === 422 && err.getResponse?.().code === 'caption_source_incomplete',
  );

  // Valid save with motion + caption edits sets editorTimelineVersion: 1 and propagates editorCaptionSource.
  const expandedCaptionSource = {
    version: 1 as const,
    coveredRanges: [{ startSec: 10, endSec: 25 }],
    cues: [...captionSource.cues, { id: 'cue_tail', startSec: 21, endSec: 23, text: 'Tail line' }],
  };
  f.setResult(async () => ({
    clips: [{ file: 'clip-01.mp4', start: 10, end: 20, title: 'Title', editorCaptionSource: expandedCaptionSource }],
  }));

  const saved = await f.service.save('source-clip', 'owner', undefined, {
    mode: 'overwrite',
    settings: {
      start: 10,
      end: 20,
      captionCueEdits: [{ cueId: 'cue_hello', text: 'Edited hello' }],
      motionSegments: [{ id: 'mot1', startSec: 0, endSec: 4, preset: 'zoom_in', intensity: 0.2, easing: 'linear' }],
    },
  });
  let status = await f.service.getRenderStatus('source-clip', 'owner', saved.renderId);
  for (let i = 0; i < 40 && status.status === 'rendering'; i++) {
    await new Promise((r) => setTimeout(r, 10));
    status = await f.service.getRenderStatus('source-clip', 'owner', saved.renderId);
  }
  assert.equal(status.status, 'done');
  assert.equal(f.jobs[0].editorTimelineVersion, 1);
  assert.deepEqual(f.jobs[0].ranges?.[0].captionCueEdits, [{ cueId: 'cue_hello', text: 'Edited hello' }]);
  assert.equal(f.jobs[0].ranges?.[0].motionSegments?.length, 1);

  // Partial trim change without motionSegments reflows existing motionSegments automatically.
  const trimSave = await f.service.save('source-clip', 'owner', undefined, {
    mode: 'new',
    settings: { start: 11, end: 20 },
  });
  let copyStatus = await f.service.getRenderStatus('source-clip', 'owner', trimSave.renderId);
  for (let i = 0; i < 40 && copyStatus.status === 'rendering'; i++) {
    await new Promise((r) => setTimeout(r, 10));
    copyStatus = await f.service.getRenderStatus('source-clip', 'owner', trimSave.renderId);
  }
  assert.equal(copyStatus.status, 'done');
  assert.deepEqual(
    f.jobs[1].ranges?.[0].motionSegments?.map((m) => [m.startSec, m.endSec]),
    [[0, 3]],
  );
  assert.deepEqual((f.copies[0] as Record<string, unknown>).editorCaptionSource, expandedCaptionSource);

  // QueueListener ignores private editor aux job IDs (captions / composition).
  let dbLookups = 0;
  const listener = new QueueListener(
    { waitUntilReady: async () => undefined, on: () => undefined, close: async () => undefined } as never,
    { client: Promise.resolve({ get: async () => null, del: async () => 0 }), close: async () => undefined } as never,
    { job: { findUnique: async () => { dbLookups++; return null; } } } as never,
    new JobEventsService(),
    { clipsDir: f.clipsDir } as never,
  );
  await (listener as unknown as { onCompleted(id: string, val: unknown): Promise<void> }).onCompleted(
    'clip-editor-captions-11111111-2222-3333-4444-555555555555',
    { clips: [], editorCaptionSource: captionSource },
  );
  await (listener as unknown as { onCompleted(id: string, val: unknown): Promise<void> }).onCompleted(
    'clip-editor-composition-11111111-2222-3333-4444-555555555555',
    { clips: [], editorComposition: { file: '.editor-composition/comp_1.mp4', frameCount: 60 } },
  );
  assert.equal(dbLookups, 0);
});

test('NLE filmstrip endpoint serves 768x162 JPEG sprites, supports 304 ETag, returns 202 Retry-After when busy, and 404s on auth/generation mismatch', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const { readJpegDimensions } = loadSource<typeof import('./clip-editor-filmstrip.service')>(
    resolve('./clip-editor-filmstrip.service.ts'),
  );
  const f = await fixture(t);
  execFileSync('ffmpeg', [
    '-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=2.5',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(f.clipsDir, 'resolved/source.mp4'),
  ]);
  const media = (f.service as unknown as { media: { resolvePrimarySource: unknown } }).media;
  media.resolvePrimarySource = async (userId: string, url: string, ref: Record<string, unknown>) => {
    assert.equal(userId, 'owner');
    return { url, primarySource: { ...ref, filePath: 'resolved/source.mp4', durationSec: 2.5 } };
  };

  const controller = new ClipsController(...[{}, {}, f.service, {}, {}, {}] as ConstructorParameters<typeof ClipsController>);
  const view = await controller.getEditor('source-clip', undefined, undefined, { id: 'owner' });
  const primary = view.filmstrip?.primary;
  assert.ok(primary);
  assert.match(primary.sourceKey, /^[0-9a-f]{64}$/);
  assert.equal(primary.originSec, 0);
  assert.equal(primary.durationSec, 2.5);

  const mockRes = () => {
    const headers = new Map<string, string | number>();
    let statusCode = 200;
    let payload: Buffer | unknown;
    const res = {
      setHeader(k: string, v: string | number) { headers.set(k.toLowerCase(), v); },
      status(code: number) { statusCode = code; return res; },
      end(body?: Buffer) { payload = body; return res; },
      json(body: unknown) { payload = body; return res; },
      get statusCode() { return statusCode; },
      get headers() { return headers; },
      get payload() { return payload; },
    };
    return res;
  };

  // Valid sprite fetch -> 200 JPEG 768x162.
  const first = mockRes();
  await controller.serveEditorFilmstrip('source-clip', primary.sourceKey, '1', '0', undefined, first as never, { id: 'owner' });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers.get('content-type'), 'image/jpeg');
  const jpeg = first.payload as Buffer;
  assert.ok(Buffer.isBuffer(jpeg) && jpeg.length > 0 && jpeg.length <= 512 * 1024);
  assert.deepEqual(readJpegDimensions(jpeg), { width: 768, height: 162 });
  const etag = String(first.headers.get('etag'));
  assert.ok(etag.length > 4);

  // Conditional request with matching ETag -> 304 Not Modified.
  const cached = mockRes();
  await controller.serveEditorFilmstrip('source-clip', primary.sourceKey, '1', '0', etag, cached as never, { id: 'owner' });
  assert.equal(cached.statusCode, 304);

  // Busy / in-flight page -> 202 Accepted with Retry-After: 1 and Cache-Control: no-store (never 429).
  const filmstripSvc = (f.service as unknown as { filmstripService: { inFlight: Set<string> } }).filmstripService;
  const busyKey = `${primary.sourceKey}:4:0`;
  filmstripSvc.inFlight.add(busyKey);
  try {
    const busy = mockRes();
    await controller.serveEditorFilmstrip('source-clip', primary.sourceKey, '4', '0', undefined, busy as never, { id: 'owner' });
    assert.equal(busy.statusCode, 202);
    assert.equal(busy.headers.get('retry-after'), '1');
    assert.equal(busy.headers.get('cache-control'), 'no-store');
  } finally {
    filmstripSvc.inFlight.delete(busyKey);
  }

  // Unauthorized user, invalid tier, out-of-range page, and mutated file generation all return indistinguishable 404.
  await assert.rejects(
    controller.serveEditorFilmstrip('source-clip', primary.sourceKey, '1', '0', etag, mockRes() as never, { id: 'intruder' }),
    NotFoundException,
  );
  await assert.rejects(
    controller.serveEditorFilmstrip('source-clip', primary.sourceKey, '3', '0', undefined, mockRes() as never, { id: 'owner' }),
    NotFoundException,
  );
  await assert.rejects(
    controller.serveEditorFilmstrip('source-clip', primary.sourceKey, '1', '5', undefined, mockRes() as never, { id: 'owner' }),
    NotFoundException,
  );
  await writeFile(join(f.clipsDir, 'resolved/source.mp4'), 'mutated-generation');
  await assert.rejects(
    controller.serveEditorFilmstrip('source-clip', primary.sourceKey, '1', '0', etag, mockRes() as never, { id: 'owner' }),
    NotFoundException,
  );
});

test('NLE caption-cues prepare and composition-preview lifecycle enforce revision/owner binding and 409 composition_stale', async (t) => {
  const { Writable } = await import('node:stream');
  const f = await fixture(t);

  // 1. Caption cues prepare merges result without incrementing editorRevision.
  const preparedSource = {
    version: 1 as const,
    coveredRanges: [{ startSec: 10, endSec: 20 }],
    cues: [{ id: 'cue_prep', startSec: 12, endSec: 15, text: 'Prepared speech' }],
  };
  f.setResult(async (jobId) => {
    if (jobId.startsWith('clip-editor-captions-')) {
      return { clips: [], editorCaptionSource: preparedSource };
    }
    if (jobId.startsWith('clip-editor-composition-')) {
      const compOut = f.jobs.at(-1)?.editorCompositionPrep?.outPath;
      assert.ok(compOut);
      await mkdir(join(f.clipsDir, '.editor-composition'), { recursive: true });
      await writeFile(join(f.clipsDir, compOut), '0123456789abcdef-mp4-preview');
      return {
        clips: [],
        editorComposition: {
          file: compOut,
          frameCount: 300,
          analysis: { twoSpeakerCenters: [0.22, 0.78], speakerSegments: [] },
        },
      };
    }
    return result;
  });

  const prepStart = await f.service.prepareCaptionCues('source-clip', 'owner', 'member', {
    ranges: [{ startSec: 10, endSec: 20 }],
  });
  assert.equal(prepStart.status, 'preparing');
  for (let i = 0; i < 40; i++) {
    const cur = await f.service.get('source-clip', 'owner');
    if ((cur.captionCues?.cues.length ?? 0) > 0) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const afterPrep = await f.service.get('source-clip', 'owner');
  assert.equal(afterPrep.clip.editorRevision, 0);
  assert.deepEqual(afterPrep.captionCues, preparedSource);
  const cachedPrep = await f.service.prepareCaptionCues('source-clip', 'owner', 'member', {
    ranges: [{ startSec: 10, endSec: 20 }],
  });
  assert.equal(cachedPrep.status, 'ready');

  // 2. Composition preview checks baseRevision, streams byte ranges, and locks analysis on save.
  await assert.rejects(
    f.service.prepareCompositionPreview('source-clip', 'owner', 'member', {
      settings: { start: 10, end: 20 },
      baseRevision: 99,
    }),
    (err: { getStatus?: () => number; getResponse?: () => { code?: string } }) =>
      err.getStatus?.() === 409 && err.getResponse?.().code === 'composition_stale',
  );

  const compInit = await f.service.prepareCompositionPreview('source-clip', 'owner', 'member', {
    settings: { start: 10, end: 20, twoSpeakers: true },
    baseRevision: 0,
  });
  assert.equal(compInit.status, 'preparing');
  assert.ok('key' in compInit && compInit.key);
  const compKey = compInit.key;

  let compStatus = await f.service.getCompositionPreview('source-clip', compKey, 'owner');
  for (let i = 0; i < 40 && compStatus.status === 'preparing'; i++) {
    await new Promise((r) => setTimeout(r, 10));
    compStatus = await f.service.getCompositionPreview('source-clip', compKey, 'owner');
  }
  assert.equal(compStatus.status, 'ready');
  if (compStatus.status === 'ready') {
    assert.equal(compStatus.frameCount, 300);
  }
  await assert.rejects(
    f.service.getCompositionPreview('source-clip', compKey, 'other-user'),
    NotFoundException,
  );

  // Byte-range stream returns 206 Partial Content.
  const chunks: Buffer[] = [];
  let streamStatus = 200;
  await new Promise<void>((resolveStream, rejectStream) => {
    const res = Object.assign(
      new Writable({ write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); } }),
      {
        setHeader: () => undefined,
        status(code: number) { streamStatus = code; return res; },
        headersSent: false,
      },
    );
    res.on('finish', () => resolveStream());
    res.on('error', rejectStream);
    f.service.streamCompositionPreview('source-clip', compKey, 'owner', 'bytes=0-9', res as never).catch(rejectStream);
  });
  assert.equal(streamStatus, 206);
  assert.equal(Buffer.concat(chunks).toString('utf8'), '0123456789');

  // Mismatched settings with compositionPreviewKey -> 409 composition_stale; matching settings attaches locked analysis.
  await assert.rejects(
    f.service.save('source-clip', 'owner', 'member', {
      mode: 'overwrite',
      compositionPreviewKey: compKey,
      settings: { start: 10, end: 18, twoSpeakers: true },
    }),
    (err: { getStatus?: () => number; getResponse?: () => { code?: string } }) =>
      err.getStatus?.() === 409 && err.getResponse?.().code === 'composition_stale',
  );

  const lockedSave = await f.service.save('source-clip', 'owner', 'member', {
    mode: 'overwrite',
    compositionPreviewKey: compKey,
    settings: { start: 10, end: 20, twoSpeakers: true },
  });
  assert.equal(lockedSave.status, 'rendering');
  assert.deepEqual(f.jobs.at(-1)?.editorCompositionAnalysis?.twoSpeakerCenters, [0.22, 0.78]);
});

test('merged clip master persists on merge, streams owner-scoped Range 206, survives repeated fractional overwrites, sibling copy, stale revision, and job cleanup', async (t) => {
  const { Writable } = await import('node:stream');
  const { unlink } = await import('node:fs/promises');
  const { ClipMergeService } = loadSource<typeof import('./clip-merge.service')>(
    resolve('./clip-merge.service.ts'),
  );
  const { JobsService } = loadSource<typeof import('../jobs/jobs.service')>(
    resolve('../jobs/jobs.service.ts'),
  );

  const f = await fixture(t);
  await mkdir(join(f.clipsDir, 'src-job'));
  await writeFile(join(f.clipsDir, 'src-job/a.mp4'), 'part-a');
  await writeFile(join(f.clipsDir, 'src-job/b.mp4'), 'part-b');

  const masterContent = '0123456789ABCDEF-merged-master-mp4';
  const createdJobs = new Map<string, Record<string, unknown>>();
  const createdClips = new Map<string, Record<string, unknown>>();

  const mergePrisma = {
    clip: {
      findMany: async () => [
        {
          id: 'c1',
          workspaceId: 'ws-1',
          filePath: 'src-job/a.mp4',
          hookText: 'First Hook',
          editorSettings: null,
          job: {
            url: 'https://www.youtube.com/watch?v=12345678901',
            hookBanner: true,
            hookDisplayMode: 'intro_card',
            hookTemplate: 'paper_cut',
            hookMotionEntrance: 'fade',
            hookMotionExit: 'none',
            hookOverlayDuration: null,
          },
        },
        {
          id: 'c2',
          workspaceId: 'ws-1',
          filePath: 'src-job/b.mp4',
          hookText: null,
          editorSettings: null,
          job: {
            url: 'https://www.youtube.com/watch?v=12345678901',
            hookBanner: false,
            hookDisplayMode: null,
            hookTemplate: 'editorial',
            hookMotionEntrance: 'none',
            hookMotionExit: 'none',
            hookOverlayDuration: null,
          },
        },
      ],
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const jobRow = createdJobs.get(String(data.jobId))!;
        const now = new Date('2026-06-01T00:00:00.000Z');
        const clipRow = {
          id: data.id,
          jobId: data.jobId,
          workspaceId: data.workspaceId ?? null,
          title: data.title,
          startSec: data.startSec,
          endSec: data.endSec,
          filePath: data.filePath,
          hookText: data.hookText ?? null,
          caption: null,
          hashtags: [],
          platformCaptions: null,
          transcript: null,
          viralScore: null,
          engagement: null,
          editorRevision: 0,
          editorSettings: null,
          editorCaptionSource: null,
          createdAt: now,
          downloadedAt: null,
          deletedAt: null,
          publications: [],
          job: jobRow,
        };
        createdClips.set(String(data.id), clipRow);
        return clipRow;
      },
    },
    job: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          runSeq: 1,
          watermark: null,
          sourceWatermark: null,
          outro: null,
          splitScreen: null,
          freeCrop: null,
          captionStyle: null,
          captionLanguage: 'auto',
          transcriptSource: 'youtube',
          customHashtags: [],
          twoSpeakers: false,
          facecam: false,
          ...data,
        };
        createdJobs.set(String(data.id), row);
        return row;
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(mergePrisma),
  };

  const mergeService = new ClipMergeService(
    ...([
      mergePrisma,
      { clipsDir: f.clipsDir },
      {
        client: Promise.resolve({}),
        add: async (_name: string, data: { output: string }) => ({
          id: 'merge-bull-1',
          data,
          getState: async () => 'completed',
          waitUntilFinished: async () => {
            const outAbs = join(f.clipsDir, data.output);
            await mkdir(join(outAbs, '..'), { recursive: true });
            await writeFile(outAbs, masterContent);
            return {
              filePath: data.output,
              durationSec: 4.985,
              width: 1080,
              height: 1920,
              aspectRatio: '9:16',
              firstTrimmed: false,
            };
          },
        }),
      },
      {},
    ] as unknown as ConstructorParameters<typeof ClipMergeService>),
  );

  const started = await mergeService.start('owner', 'member', {
    clipIds: ['c1', 'c2'],
    title: 'Merged Story',
    introHookMode: 'keep_first',
  });
  let mergeStatus = mergeService.status('owner', started.mergeId);
  for (let i = 0; i < 50 && mergeStatus.status === 'merging'; i++) {
    await new Promise((r) => setTimeout(r, 10));
    mergeStatus = mergeService.status('owner', started.mergeId);
  }
  assert.equal(mergeStatus.status, 'done');
  if (mergeStatus.status !== 'done') throw new Error('merge failed');

  const mergedClipId = mergeStatus.clipId;
  const mergedJobId = mergeStatus.jobId;
  const masterRel = `.merged-masters/${mergedJobId}.mp4`;
  assert.equal(await readFile(join(f.clipsDir, masterRel), 'utf8'), masterContent);

  const mergedClipRow = createdClips.get(mergedClipId)!;
  const mergedJobRow = createdJobs.get(mergedJobId)!;
  assert.equal(mergedJobRow.hookBanner, true);
  assert.ok(!JSON.stringify(mergedJobRow.primarySource).includes('filePath'));

  let prepCalls = 0;
  let urlResolverCalls = 0;
  const queuedEditorJobs: JobData[] = [];
  let workerEndSec = 5.0; // Simulates 30fps quantization (150 / 30 = 5.0 > 4.985).
  let beforeTxCommit = async () => undefined;

  const editorPrisma = {
    workspace: { findUnique: async () => null },
    job: {
      updateMany: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const j = createdJobs.get(where.id);
        if (j) Object.assign(j, data);
        return { count: j ? 1 : 0 };
      },
    },
    clip: {
      findFirst: async ({ where }: { where: { id: string; deletedAt: null; job: { userId: string } } }) => {
        const c = createdClips.get(where.id);
        if (!c || c.deletedAt || (c.job as { userId: string }).userId !== where.job.userId) return null;
        return structuredClone(c);
      },
      findUnique: async ({ where }: { where: { id: string } }) => {
        const c = createdClips.get(where.id);
        return c ? { workspaceId: c.workspaceId } : null;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const c = createdClips.get(String(where.id));
        if (!c) return { count: 0 };
        const j = c.job as { userId: string; runSeq: number };
        const wJob = where.job as { userId: string; runSeq: number };
        if (
          c.editorRevision !== where.editorRevision ||
          c.filePath !== where.filePath ||
          j.userId !== wJob.userId ||
          j.runSeq !== wJob.runSeq
        ) {
          return { count: 0 };
        }
        const inc = (data.editorRevision as { increment?: number } | number);
        const nextRev = typeof inc === 'number' ? inc : Number(c.editorRevision) + (inc.increment ?? 0);
        Object.assign(c, data, { editorRevision: nextRev });
        return { count: 1 };
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const id = `sibling-${createdClips.size}`;
        const j = createdJobs.get(String(data.jobId))!;
        createdClips.set(id, {
          ...data,
          id,
          deletedAt: null,
          editorRevision: 0,
          job: j,
        });
        return { id };
      },
    },
    $transaction: async <T>(run: (tx: unknown) => Promise<T>) => {
      await beforeTxCommit();
      return run(editorPrisma);
    },
  };

  const editorService = new ClipEditorService(
    ...([
      editorPrisma,
      { clipsDir: f.clipsDir },
      {
        resolvePrimarySource: async () => {
          urlResolverCalls++;
          throw new Error('must not call MediaResolverService.resolvePrimarySource for merged clips');
        },
        resolveSplitScreen: async () => null,
        resolveThreePanelRanges: async (_u: string, ranges: unknown) => ranges,
      },
      { retainForRender: () => () => undefined, resolveSettings: async () => [] },
      { resolveSettings: async () => null },
      { assertJobAllowed: async () => undefined },
      {
        resolveForGet: async () => {
          prepCalls++;
          throw new Error('must not enqueue remote editor-source prep');
        },
        retryPrepare: async () => {
          prepCalls++;
          throw new Error('must not retry remote editor-source prep');
        },
      },
      {
        client: Promise.resolve({ get: async () => null, set: async () => 'OK' }),
        add: async (_name: string, data: JobData) => {
          queuedEditorJobs.push(structuredClone(data));
          return {
            id: data.jobId,
            data,
            getState: async () => 'completed',
            waitUntilFinished: async () => {
              await mkdir(join(f.clipsDir, data.jobId), { recursive: true });
              await writeFile(join(f.clipsDir, data.jobId, 'clip-01.mp4'), `rendered-${queuedEditorJobs.length}`);
              return {
                clips: [{
                  file: 'clip-01.mp4',
                  start: data.ranges[0].start,
                  end: workerEndSec,
                  title: 'Merged Story',
                }],
              };
            },
          };
        },
        getJob: async () => undefined,
      },
      { on: () => undefined },
    ] as unknown as ConstructorParameters<typeof ClipEditorService>),
  );

  const controller = new ClipsController(
    ...([{}, {}, editorService, {}, {}, mergeService] as unknown as ConstructorParameters<typeof ClipsController>),
  );

  // 1. GET returns direct sourceUrl with offset 0, path-free primarySource, and safe first-edit defaults.
  const view = await controller.getEditor(mergedClipId, undefined, undefined, { id: 'owner' });
  const serializedView = JSON.stringify(view);
  assert.ok(!serializedView.includes('filePath'));
  assert.ok(!serializedView.includes('.merged-masters'));
  assert.ok(!serializedView.includes('mergedMaster'));
  assert.equal(view.sourceUrl, `/api/clips/${mergedClipId}/editor/source`);
  assert.equal(view.sourceTimelineOffset, 0);
  assert.equal(view.sourcePrep, undefined);
  assert.deepEqual(view.clip.primarySource, {
    kind: 'clip',
    label: 'Merged clips',
    durationSec: 4.985,
  });
  assert.equal(view.settings.start, 0);
  assert.equal(view.settings.end, 4.985);
  assert.equal(view.settings.reframe, 'black_bars');
  assert.equal(view.settings.captions, false);
  assert.equal(view.settings.normalizeAudio, false);
  assert.equal(view.settings.hookBanner, false);
  assert.equal(view.settings.twoSpeakers, false);
  assert.equal(view.settings.facecam, false);
  assert.equal(view.settings.splitScreen, null);

  await assert.rejects(
    controller.retryEditorSource(mergedClipId, {}, { id: 'owner' }),
    httpStatus(404),
  );

  // 2. Owner-scoped Range 206 streaming + 416 invalid range + 404 cross-owner denial.
  const streamRange = async (userId: string, rangeHeader?: string) => {
    const chunks: Buffer[] = [];
    const headers = new Map<string, string | number>();
    let statusCode = 200;
    await new Promise<void>((done, fail) => {
      const res = Object.assign(
        new Writable({ write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); } }),
        {
          setHeader: (k: string, v: string | number) => { headers.set(k.toLowerCase(), v); },
          status: (code: number) => { statusCode = code; return res; },
          end: (chunk?: Buffer) => {
            if (chunk) chunks.push(Buffer.from(chunk));
            res.emit('finish');
          },
          headersSent: false,
        },
      );
      res.on('finish', () => done());
      res.on('error', fail);
      controller.streamEditorDirectSource(mergedClipId, rangeHeader, res as never, { id: userId }).catch(fail);
    });
    return { statusCode, headers, body: Buffer.concat(chunks).toString('utf8') };
  };

  const rangeRes = await streamRange('owner', 'bytes=0-15');
  assert.equal(rangeRes.statusCode, 206);
  assert.equal(rangeRes.headers.get('content-range'), `bytes 0-15/${masterContent.length}`);
  assert.equal(rangeRes.body, '0123456789ABCDEF');

  const invalidRange = await streamRange('owner', 'bytes=9999-10000');
  assert.equal(invalidRange.statusCode, 416);

  await assert.rejects(streamRange('stranger', 'bytes=0-5'), httpStatus(404));

  // 3. Repeated Overwrite with fractional duration (4.985s vs 30fps-quantized 5.0s) never overshoots on next edit.
  const waitRender = async (targetClipId: string, renderId: string) => {
    for (let i = 0; i < 200; i++) {
      const st = await editorService.getRenderStatus(targetClipId, 'owner', renderId);
      if (st.status !== 'rendering') return st;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('render timeout');
  };

  const initialClipRel = String(mergedClipRow.filePath);
  const save1 = await editorService.save(mergedClipId, 'owner', 'member', {
    mode: 'overwrite',
    settings: { start: 0, end: 4.985, hookText: 'Updated Once' },
  });
  const done1 = await waitRender(mergedClipId, save1.renderId);
  assert.equal(done1.status, 'done');
  assert.deepEqual(queuedEditorJobs[0].primarySource, {
    kind: 'clip',
    filePath: masterRel,
    label: 'Merged clips',
    durationSec: 4.985,
  });
  assert.ok(!JSON.stringify(mergedClipRow.editorSettings).includes('filePath'));
  await assert.rejects(stat(join(f.clipsDir, initialClipRel)), { code: 'ENOENT' });
  assert.equal(await readFile(join(f.clipsDir, masterRel), 'utf8'), masterContent);

  const afterSave1 = await editorService.get(mergedClipId, 'owner');
  assert.equal(afterSave1.settings.end, 4.985);
  assert.equal(afterSave1.clip.editorRevision, 1);

  const save2 = await editorService.save(mergedClipId, 'owner', 'member', {
    mode: 'overwrite',
    settings: { start: afterSave1.settings.start, end: afterSave1.settings.end, hookText: 'Updated Twice' },
  });
  const done2 = await waitRender(mergedClipId, save2.renderId);
  assert.equal(done2.status, 'done');
  assert.equal(await readFile(join(f.clipsDir, masterRel), 'utf8'), masterContent);

  // 4. Save as new -> delete original -> reopen sibling -> Overwrite again.
  workerEndSec = 3.5;
  const copySave = await editorService.save(mergedClipId, 'owner', 'member', {
    mode: 'new',
    settings: { start: 0.5, end: 4.0 },
  });
  const copyDone = await waitRender(mergedClipId, copySave.renderId);
  assert.equal(copyDone.status, 'done');
  const siblingId = copyDone.clipId!;
  assert.notEqual(siblingId, mergedClipId);

  await unlink(join(f.clipsDir, String(mergedClipRow.filePath))).catch(() => undefined);
  createdClips.delete(mergedClipId);

  const siblingView = await editorService.get(siblingId, 'owner');
  assert.equal(siblingView.sourceUrl, `/api/clips/${siblingId}/editor/source`);
  const siblingSave = await editorService.save(siblingId, 'owner', 'member', {
    mode: 'overwrite',
    settings: { start: 0.2, end: 3.7 },
  });
  assert.equal((await waitRender(siblingId, siblingSave.renderId)).status, 'done');
  assert.equal(await readFile(join(f.clipsDir, masterRel), 'utf8'), masterContent);

  // 5. Stale revision during commit fails render cleanly, removes staged dir, and preserves master.
  beforeTxCommit = async () => {
    const sib = createdClips.get(siblingId)!;
    sib.editorRevision = Number(sib.editorRevision) + 1;
  };
  const staleSave = await editorService.save(siblingId, 'owner', 'member', {
    mode: 'overwrite',
    settings: { start: 0.2, end: 3.2 },
  });
  const staleDone = await waitRender(siblingId, staleSave.renderId);
  assert.equal(staleDone.status, 'failed');
  await assert.rejects(stat(join(f.clipsDir, staleSave.renderId)), { code: 'ENOENT' });
  assert.equal(await readFile(join(f.clipsDir, masterRel), 'utf8'), masterContent);
  beforeTxCommit = async () => undefined;

  assert.equal(prepCalls, 0);
  assert.equal(urlResolverCalls, 0);

  // 6. Job deletion cleans up the merged master.
  const siblingRow = createdClips.get(siblingId)!;
  const jobsService = new JobsService(
    ...([
      {
        job: {
          findUnique: async () => ({
            id: mergedJobId,
            userId: 'owner',
            status: 'done',
            runSeq: 1,
            clips: [{ id: siblingId, filePath: siblingRow.filePath, publications: [], editorSettings: null, engagement: null }],
          }),
          delete: async () => ({ id: mergedJobId }),
        },
      },
      { close: () => undefined },
      { clipsDir: f.clipsDir },
      {},
      {},
      {},
      {},
      {},
    ] as unknown as ConstructorParameters<typeof JobsService>),
  );
  await jobsService.remove(mergedJobId, 'owner');
  await assert.rejects(stat(join(f.clipsDir, masterRel)), { code: 'ENOENT' });
});

test('legacy null-source merged clip adopts master lazily under concurrent GET/save and fails locally when master is missing', async (t) => {
  const { unlink } = await import('node:fs/promises');
  const f = await fixture(t);

  await mkdir(join(f.clipsDir, 'legacy-job'));
  const legacyBytes = 'legacy-merged-video-bytes';
  await writeFile(join(f.clipsDir, 'legacy-job/legacy-clip.mp4'), legacyBytes);

  let persistedPrimary: unknown = null;
  f.original.id = 'legacy-clip';
  f.original.jobId = 'legacy-job';
  f.original.filePath = 'legacy-job/legacy-clip.mp4';
  f.original.startSec = 0;
  f.original.endSec = 7.42;
  Object.assign(f.original.job, {
    id: 'legacy-job',
    url: 'Merged clips',
    mode: 'manual',
    status: 'done',
    primarySource: null,
    reframe: 'center_crop',
    captions: true,
    normalizeAudio: true,
    hookBanner: true,
    aspectRatio: '16:9',
  });

  const prismaRef = (f.service as unknown as { prisma: Record<string, unknown> }).prisma;
  prismaRef.job = {
    updateMany: async ({ data }: { data: { primarySource: unknown } }) => {
      persistedPrimary = data.primarySource;
      f.original.job.primarySource = data.primarySource as never;
      return { count: 1 };
    },
  };

  let prepCalls = 0;
  const editorSource = (f.service as unknown as {
    editorSource: { resolveForGet: () => Promise<unknown>; retryPrepare: () => Promise<unknown> };
  }).editorSource;
  editorSource.resolveForGet = async () => { prepCalls++; throw new Error('unexpected remote prep'); };
  editorSource.retryPrepare = async () => { prepCalls++; throw new Error('unexpected remote retry'); };

  f.setResult(async () => ({ clips: [{ file: 'clip-01.mp4', start: 0, end: 5.0, title: 'Legacy' }] }));

  const [getRes, saveRes] = await Promise.all([
    f.service.get('legacy-clip', 'owner'),
    f.service.save('legacy-clip', 'owner', 'member', {
      mode: 'overwrite',
      settings: { start: 0, end: 5.0 },
    }),
  ]);
  for (let i = 0; i < 200; i++) {
    const st = await f.service.getRenderStatus('legacy-clip', 'owner', saveRes.renderId);
    if (st.status !== 'rendering') {
      assert.equal(st.status, 'done');
      break;
    }
    await new Promise((r) => setTimeout(r, 5));
  }

  assert.equal(getRes.sourceUrl, '/api/clips/legacy-clip/editor/source');
  assert.equal(getRes.sourceTimelineOffset, 0);
  assert.equal(getRes.settings.start, 0);
  assert.equal(getRes.settings.end, 7.42);
  assert.equal(getRes.settings.aspectRatio, '16:9');
  assert.equal(getRes.settings.reframe, 'black_bars');
  assert.equal(getRes.settings.captions, false);
  assert.equal(getRes.settings.normalizeAudio, false);
  assert.equal(getRes.settings.hookBanner, false);
  assert.ok(persistedPrimary && !JSON.stringify(persistedPrimary).includes('filePath'));
  assert.equal(
    await readFile(join(f.clipsDir, '.merged-masters/legacy-job.mp4'), 'utf8'),
    legacyBytes,
  );
  assert.equal(f.jobs[0].primarySource?.filePath, '.merged-masters/legacy-job.mp4');

  // Remove the registered master on disk: GET marks sourcePrep unavailable, stream & save fail 404 locally.
  await unlink(join(f.clipsDir, '.merged-masters/legacy-job.mp4'));
  const missingView = await f.service.get('legacy-clip', 'owner');
  assert.equal(missingView.sourceUrl, null);
  assert.equal(missingView.sourcePrep?.status, 'unavailable');
  await assert.rejects(
    f.service.streamSource('legacy-clip', 'owner', undefined, {} as never),
    httpStatus(404),
  );
  await assert.rejects(
    f.service.save('legacy-clip', 'owner', 'member', {
      mode: 'overwrite',
      settings: { start: 0, end: 3.0 },
    }),
    (err: unknown) =>
      httpStatus(404)(err) && !String(err).includes('URL tidak valid'),
  );
  assert.equal(f.jobs.length, 1);
  assert.equal(prepCalls, 0);
});

test('save as new preserves original clip B-clip settings across active, failed, and completed renders', async (t) => {
  const f = await fixture(t);
  f.original.job.facecam = false;
  const clipASplit: SplitScreenConfig = {
    enabled: true, ratio: '50:50', swap: false, primaryFit: 'cover', secondaryFit: 'cover',
    secondaryVolume: 0, matchMode: 'sequential',
    clips: [{ id: 'b-clip-a', kind: 'upload', mediaId: 'media-a', label: 'Original B-roll' }],
  };
  const clipBSplit: SplitScreenConfig = {
    enabled: true, ratio: '60:40', swap: true, primaryFit: 'cover', secondaryFit: 'contain_blur',
    secondaryVolume: 0.4, matchMode: 'sequential',
    clips: [{ id: 'b-clip-b', kind: 'upload', mediaId: 'media-b', label: 'Copy B-roll' }],
  };
  const clipATimeline = [{ atStart: 0, atEnd: 10, clipId: 'b-clip-a', sourceStartSec: 0, sourceEndSec: 10 }];
  const clipBTimeline = [{ atStart: 0, atEnd: 10, clipId: 'b-clip-b', sourceStartSec: 2, sourceEndSec: 12 }];

  const media = (f.service as unknown as { media: import('../media/media-resolver.service').MediaResolverService }).media;
  media.resolveSplitScreen = async (_userId, raw) => {
    const cfg = raw as SplitScreenConfig;
    return {
      ...cfg,
      clips: cfg.clips.map((c) => ({ ...c, filePath: `resolved/${c.mediaId}.mp4` })),
    };
  };

  // Seed Clip A with its own persisted B-clip settings via overwrite first.
  const seeded = await saveAndWait(f, {
    mode: 'overwrite',
    settings: { start: 10, end: 20, hookText: 'Clip A Hook', splitScreen: clipASplit, splitTimeline: clipATimeline },
  });
  assert.equal(seeded.status, 'done');
  assert.equal(f.original.editorRevision, 1);

  // Failed Save as new with Clip B's B-clip leaves Clip A's persisted B-clip untouched.
  f.fail();
  const failedCopy = await saveAndWait(f, {
    mode: 'new',
    settings: { start: 10, end: 20, hookText: 'Clip B Hook', splitScreen: clipBSplit, splitTimeline: clipBTimeline },
  });
  assert.equal(failedCopy.status, 'failed');
  assert.equal(failedCopy.mode, 'new');
  const afterFailedView = await f.service.get('source-clip', 'owner');
  assert.equal(afterFailedView.clip.editorRevision, 1);
  assert.equal(afterFailedView.settings.hookText, 'Clip A Hook');
  assert.deepEqual(afterFailedView.settings.splitScreen, clipASplit);
  assert.deepEqual(afterFailedView.settings.splitTimeline, clipATimeline);
  assert.equal(afterFailedView.lastRender?.mode, 'new');
  assert.deepEqual(afterFailedView.lastRender?.pendingSettings?.splitScreen, clipBSplit);

  // Active + completed Save as new creates Clip B with Clip B's B-clip while Clip A stays intact.
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  f.setQueueState('completed');
  f.setResult(async () => { await gate; return { clips: [{ file: 'clip-01.mp4', start: 10, end: 20, title: 'Title' }] }; });
  const startedCopy = await f.service.save('source-clip', 'owner', undefined, {
    mode: 'new',
    settings: { start: 10, end: 20, hookText: 'Clip B Hook', splitScreen: clipBSplit, splitTimeline: clipBTimeline },
  });
  const whileRenderingA = await f.service.get('source-clip', 'owner');
  assert.equal(whileRenderingA.activeRender?.mode, 'new');
  assert.deepEqual(whileRenderingA.settings.splitScreen, clipASplit);
  assert.deepEqual(whileRenderingA.settings.splitTimeline, clipATimeline);

  release();
  for (let i = 0; i < 200; i++) {
    const st = await f.service.getRenderStatus('source-clip', 'owner', startedCopy.renderId);
    if (st.status !== 'rendering') {
      assert.equal(st.status, 'done');
      assert.equal(st.clipId, 'copy-clip');
      break;
    }
    await new Promise((r) => setTimeout(r, 5));
  }

  const finalA = await f.service.get('source-clip', 'owner');
  assert.equal(finalA.clip.editorRevision, 1);
  assert.equal(finalA.activeRender, null);
  assert.equal(finalA.lastRender, null);
  assert.equal(finalA.settings.hookText, 'Clip A Hook');
  assert.deepEqual(finalA.settings.splitScreen, clipASplit);
  assert.deepEqual(finalA.settings.splitTimeline, clipATimeline);

  const finalB = await f.service.get('copy-clip', 'owner');
  assert.equal(finalB.clip.editorRevision, 0);
  assert.equal(finalB.settings.hookText, 'Clip B Hook');
  assert.deepEqual(finalB.settings.splitScreen, clipBSplit);
  assert.deepEqual(finalB.settings.splitTimeline, clipBTimeline);
});

test('multi-part 6-segment >30m clip wires sourceSegmentMap, filmstrip segmentMap, composition primarySegmentMap, and preserves canonical absolute EDL on save', async (t) => {
  const { buildEditorProxySegmentMap, formatEditorSegmentsRangeKey } = loadSource<typeof import('@clipper/shared')>(
    resolve('../../../../packages/shared/src/index.ts'),
  );

  const sixParts = [
    { startSec: 311, endSec: 343 },
    { startSec: 720, endSec: 752 },
    { startSec: 1210, endSec: 1242 },
    { startSec: 1750, endSec: 1782 },
    { startSec: 2480, endSec: 2514 }, // Part 5 at 41:20
    { startSec: 3068, endSec: 3110 }, // Part 6 at 51:08
  ];
  const proxyMap = buildEditorProxySegmentMap(sixParts);

  const f = await fixture(t);
  const proxyRel = '.editor-source/cache/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/source.mp4';
  const proxyAbs = join(f.clipsDir, proxyRel);
  await mkdir(join(proxyAbs, '..'), { recursive: true });
  await writeFile(proxyAbs, 'proxy-mp4-bytes');
  const proxyStat = await stat(proxyAbs);

  f.original.startSec = 311;
  f.original.endSec = 311 + 204;
  f.original.job.url = 'https://youtube.com/watch?v=dQw4w9WgXcQ';
  f.original.job.primarySource = null as unknown as typeof f.original.job.primarySource;
  f.original.job.facecam = false;
  f.original.job.reframe = 'blurred_fill';
  f.original.job.ranges = [{ start: 311, end: 3110, primarySegments: sixParts }];
  const media = (f.service as unknown as { media: { resolvePrimarySource: unknown } }).media;
  media.resolvePrimarySource = async (_userId: string, url: string) => ({ url, primarySource: null });

  let segmentsResolvedWith: unknown = null;
  const editorSource = (f.service as unknown as { editorSource: Record<string, unknown> }).editorSource;
  editorSource.resolveForGet = async () => {
    throw new Error('multi-part clip must not call single-window resolveForGet');
  };
  editorSource.resolveSegmentsForGet = async (_clipId: string, _userId: string, _url: string, segs: unknown) => {
    segmentsResolvedWith = segs;
    return {
      sourceUrl: '/clips/source-clip/editor/source/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      sourceSegmentMap: proxyMap,
      sourcePrep: {
        status: 'ready' as const,
        rangeKey: formatEditorSegmentsRangeKey(sixParts),
        coveredSegments: proxyMap,
      },
    };
  };
  editorSource.retryPrepareSegments = async (_clipId: string, _userId: string, _url: string, segs: unknown) => ({
    status: 'preparing' as const,
    rangeKey: formatEditorSegmentsRangeKey(segs as typeof sixParts),
  });
  editorSource.findCoveringCachedSourceForCuts = async () => ({
    fingerprint: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    relativePath: proxyRel,
    absolutePath: proxyAbs,
    startSec: 0,
    endSec: 3110,
    durationSec: 204,
    reachedEof: false,
    dev: proxyStat.dev,
    ino: proxyStat.ino,
    size: proxyStat.size,
    mtimeMs: proxyStat.mtimeMs,
    proxySegments: proxyMap,
  });

  const view = await f.service.get('source-clip', 'owner');
  assert.deepEqual(segmentsResolvedWith, sixParts);
  assert.equal(view.sourceTimelineOffset, undefined);
  assert.deepEqual(view.sourceSegmentMap, proxyMap);
  assert.deepEqual(view.sourcePrep?.coveredSegments, proxyMap);
  assert.equal(view.filmstrip?.primary?.originSec, 0);
  assert.equal(view.filmstrip?.primary?.durationSec, 204);
  assert.deepEqual(view.filmstrip?.primary?.segmentMap, proxyMap);

  const retried = await f.service.retrySource('source-clip', 'owner', undefined, undefined, sixParts);
  assert.equal(retried.status, 'preparing');
  assert.equal(retried.rangeKey, formatEditorSegmentsRangeKey(sixParts));

  // Composition preview attaches primarySegmentMap while keeping ranges[0] in canonical absolute source seconds
  f.setResult(async () => ({
    clips: [],
    editorComposition: {
      file: '.editor-composition/placeholder.mp4',
      frameCount: 204 * 30,
    },
  }));
  const compRes = await f.service.prepareCompositionPreview('source-clip', 'owner', 'member', {
    baseRevision: 0,
    settings: { start: 311, end: 3110, primarySegments: sixParts, reframe: 'blurred_fill' },
  });
  assert.equal(compRes.status, 'preparing');
  const compJob = f.jobs.at(-1)!;
  assert.deepEqual(compJob.editorCompositionPrep?.primarySegmentMap, proxyMap);
  assert.equal(compJob.editorCompositionPrep?.primaryTimelineOffset, undefined);
  assert.equal(compJob.ranges[0].start, 311);
  assert.equal(compJob.ranges[0].end, 3110);
  assert.deepEqual(compJob.ranges[0].primarySegments, sixParts);

  // Overwrite save preserves canonical absolute primarySegments on render job & DB
  f.setResult(async () => ({
    clips: [{ file: 'clip-01.mp4', start: 311, end: 3110, title: '6-part' }],
  }));
  const saved = await saveAndWait(f, {
    mode: 'overwrite',
    settings: { start: 311, end: 3110, primarySegments: sixParts, reframe: 'center_crop' },
  });
  assert.equal(saved.status, 'done');
  const renderJob = f.jobs.at(-1)!;
  assert.equal(renderJob.ranges[0].start, 311);
  assert.equal(renderJob.ranges[0].end, 3110);
  assert.deepEqual(renderJob.ranges[0].primarySegments, sixParts);
  assert.deepEqual(
    (f.original.editorSettings as { settings: { primarySegments: unknown } }).settings.primarySegments,
    sixParts,
  );
});

test('durable clip snapshot preserves splitParts across later job append, reopen, overwrite, and save as new', async () => {
  const resolve = createRequire(import.meta.url).resolve;
  const { buildInitialClipEditorSnapshot, secondaryPrepRange } = loadSource<typeof import('./clip-editor.service')>(
    resolve('./clip-editor.service.ts'),
  );
  const { parseClipEditorRequest } = loadSource<typeof import('./clip-editor-settings')>(
    resolve('./clip-editor-settings.ts'),
  );
  const { EditorPreviewController } = loadSource<typeof import('./editor-preview.controller')>(
    resolve('./editor-preview.controller.ts'),
  );

  const range0 = {
    start: 10,
    end: 52,
    primarySegments: [
      { startSec: 10, endSec: 12 },
      { startSec: 30, endSec: 33 },
      { startSec: 50, endSec: 52 },
    ],
    splitParts: [
      {
        kind: 'broll' as const,
        primaryCutIndices: [0, 2],
        splitTimeline: [{ clipId: 'b1', atStart: 0, atEnd: 4, sourceStartSec: 1, sourceEndSec: 5 }],
        syncOffsetSec: 2,
        loopSecondary: true,
      },
      { kind: 'empty' as const, primaryCutIndices: [1] },
    ],
    title: 'Merged Moment',
  };
  const job = {
    id: 'job-1',
    url: 'https://www.youtube.com/watch?v=12345678901',
    mode: 'manual',
    primarySource: null,
    ranges: [range0],
    reframe: 'center_crop',
    freeCrop: null,
    captions: true,
    hookBanner: false,
    hookTemplate: 'editorial',
    hookMotionEntrance: 'none',
    hookMotionExit: 'none',
    hookDisplayMode: null,
    hookOverlayDuration: null,
    microPrompt: null,
    youtubeCategoryId: null,
    clipGoal: null,
    shareSaveAction: null,
    normalizeAudio: true,
    twoSpeakers: false,
    facecam: false,
    aspectRatio: '9:16',
    captionLanguage: 'auto',
    transcriptSource: 'youtube',
    customHashtags: [],
    captionStyle: null,
    watermark: null,
    sourceWatermark: null,
    outro: null,
    splitScreen: {
      enabled: true,
      ratio: '50:50',
      swap: false,
      primaryFit: 'cover',
      secondaryFit: 'cover',
      secondaryVolume: 0,
      matchMode: 'manual',
      clips: [{ id: 'b1', kind: 'url', url: 'https://example.com/b1.mp4', label: 'B1', filePath: 'secret.mp4' }],
    },
  };
  const snap = buildInitialClipEditorSnapshot(
    job as unknown as Parameters<typeof buildInitialClipEditorSnapshot>[0],
    { title: 'Merged Moment', startSec: 10, endSec: 17, hookText: 'Hook', engagement: null },
    0,
  );
  assert.deepEqual(snap.settings.primarySegments, range0.primarySegments);
  assert.deepEqual(snap.settings.splitParts, range0.splitParts);
  assert.ok(!JSON.stringify(snap).includes('secret.mp4'));

  // secondaryPrepRange accounts for per-part syncOffsetSec and sourceEndSec
  const prep = secondaryPrepRange(
    snap.settings,
    { id: 'b1', startSec: 0, endSec: 100 },
    undefined,
    snap.settings.splitParts,
  );
  assert.equal(prep.start, 0);
  assert.ok(prep.end >= 7 + 17); // duration(7) + margin(2+15)

  // Clip editor request allows explicit null to clear splitParts and rejects mutual exclusion
  const cleared = parseClipEditorRequest({
    mode: 'overwrite',
    settings: { start: 10, end: 15, splitParts: null },
  });
  assert.equal(cleared.settings.splitParts, null);
  assert.throws(
    () => parseClipEditorRequest({
      mode: 'overwrite',
      settings: {
        start: 10,
        end: 15,
        splitTimeline: [{ clipId: 'b1', atStart: 0, atEnd: 2 }],
        splitParts: [{ kind: 'empty', primaryCutIndices: [0] }],
      },
    }),
    /mutually exclusive/,
  );

  // Sparse primarySegments on workspace preview source routes to stitched segment prep and returns sourceSegmentMap
  const expectedMap = [
    { sourceStartSec: 10, sourceEndSec: 12, proxyStartSec: 0, proxyEndSec: 2 },
    { sourceStartSec: 1200, sourceEndSec: 1203, proxyStartSec: 2, proxyEndSec: 5 },
  ];
  let calledSegments: unknown = null;
  const previewController = new EditorPreviewController(
    {
      resolvePrimarySource: async () => ({
        url: 'https://www.youtube.com/watch?v=12345678901',
        primarySource: null,
      }),
    } as never,
    {
      resolveSegmentsForGet: async (_scope: string, _uid: string, _url: string, segments: unknown) => {
        calledSegments = segments;
        return {
          sourceUrl: '/editor/preview-source/fp-sparse',
          sourceSegmentMap: expectedMap,
          sourcePrep: { status: 'ready', rangeKey: 'segments:10:12,1200:1203' },
        };
      },
    } as never,
    { clipsDir: '/tmp' } as never,
  );
  const previewRes = await previewController.preview(
    {
      primarySource: { kind: 'url', url: 'https://www.youtube.com/watch?v=12345678901' },
      start: 10,
      end: 1203,
      primarySegments: [
        { startSec: 10, endSec: 12 },
        { startSec: 1200, endSec: 1203 },
      ],
    },
    { id: 'owner' },
  );
  assert.ok(Array.isArray(calledSegments) && calledSegments.length === 2);
  assert.deepEqual(previewRes.sourceSegmentMap, expectedMap);
  assert.equal(previewRes.sourceUrl, '/editor/preview-source/fp-sparse');
});

test('clip editor validates layered freeCrop, hashes order/geometry changes, and exposes read-only panelImages', async () => {
  const { buildInitialClipEditorSnapshot, ClipEditorService } = loadSource<typeof import('./clip-editor.service')>(
    resolve('./clip-editor.service.ts'),
  );
  const { parseClipEditorRequest } = loadSource<typeof import('./clip-editor-settings')>(
    resolve('./clip-editor-settings.ts'),
  );
  const layer1 = { x: 0, y: 0.1, width: 1, height: 0.8, outX: 0, outY: 0, outWidth: 1, outHeight: 1 };
  const layer2 = { x: 0.07, y: 0.12, width: 0.28, height: 0.28, outX: 0.67, outY: 0.05, outWidth: 0.28, outHeight: 0.24 };

  const parsed = parseClipEditorRequest({
    mode: 'overwrite',
    settings: {
      start: 10,
      end: 15,
      reframe: 'free_crop',
      freeCrop: {
        layers: [
          { outHeight: 1, outWidth: 1, outY: 0, outX: 0, height: 0.8, width: 1, y: 0.1, x: 0 },
          layer2,
        ],
      },
    },
  });
  assert.deepEqual(parsed.settings.freeCrop, { layers: [layer1, layer2] });

  // Malformed layered freeCrop rejected (0 layers, 5 layers, sum > 1)
  for (const bad of [
    { layers: [] },
    { layers: [layer1, layer2, layer1, layer2, layer1] },
    { layers: [{ ...layer1, x: 0.6, width: 0.5 }] },
  ]) {
    assert.throws(() => parseClipEditorRequest({
      mode: 'overwrite',
      settings: { start: 10, end: 15, reframe: 'free_crop', freeCrop: bad },
    }));
  }

  // Composition signature changes on layer order or geometry and is stable for canonical equivalents
  const service = new ClipEditorService(
    {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
  );
  const sig = (freeCrop: unknown) =>
    (service as unknown as { computeCompositionSettingsSignature: (arg: Record<string, unknown>) => string })
      .computeCompositionSettingsSignature({
        clipId: 'c1',
        revision: 1,
        edlCuts: [{ startSec: 10, endSec: 15 }],
        aspectRatio: '9:16',
        reframe: 'free_crop',
        freeCrop,
        twoSpeakers: false,
        facecam: false,
        facecamLayout: null,
        splitScreen: null,
        splitTimeline: null,
        splitParts: null,
      });
  const sigA = sig({ layers: [layer1, layer2] });
  const sigReordered = sig({ layers: [layer2, layer1] });
  const sigMoved = sig({ layers: [layer1, { ...layer2, outX: 0.5 }] });
  assert.notEqual(sigA, sigReordered);
  assert.notEqual(sigA, sigMoved);
  assert.equal(sigA, sig(parsed.settings.freeCrop));

  // Initial snapshot preserves layered freeCrop for normal job, clears it for merged master, and strips panelImages.filePath
  const baseJob = {
    id: 'job-lc',
    url: 'https://www.youtube.com/watch?v=12345678901',
    mode: 'manual',
    primarySource: null,
    ranges: [{
      start: 10,
      end: 20,
      panelImages: {
        top: { kind: 'upload', mediaType: 'image', mediaId: 'm-top', filePath: 'uploads/secret-top.png', label: 'Top' },
        bottom: { kind: 'upload', mediaType: 'image', mediaId: 'm-bot', filePath: 'uploads/secret-bot.png', label: 'Bottom' },
      },
    }],
    reframe: 'free_crop',
    freeCrop: { layers: [layer1, layer2] },
    captions: true,
    hookBanner: false,
    hookTemplate: 'editorial',
    hookMotionEntrance: 'none',
    hookMotionExit: 'none',
    hookDisplayMode: null,
    hookOverlayDuration: null,
    microPrompt: null,
    youtubeCategoryId: null,
    clipGoal: null,
    shareSaveAction: null,
    normalizeAudio: true,
    twoSpeakers: false,
    facecam: false,
    aspectRatio: '9:16',
    captionLanguage: 'auto',
    transcriptSource: 'youtube',
    customHashtags: [],
    captionStyle: null,
    watermark: null,
    sourceWatermark: null,
    outro: null,
    splitScreen: {
      enabled: true,
      layout: 'three_panel',
      topPct: 25,
      bottomPct: 25,
      primaryFit: 'cover',
      secondaryFit: 'cover',
      secondaryVolume: 0,
      matchMode: 'manual',
      clips: [],
    },
  };
  const snap = buildInitialClipEditorSnapshot(
    baseJob as unknown as Parameters<typeof buildInitialClipEditorSnapshot>[0],
    { title: 'Layered Split', startSec: 10, endSec: 20, hookText: null, engagement: null },
    0,
  );
  assert.deepEqual(snap.settings.freeCrop, { layers: [layer1, layer2] });
  assert.deepEqual(snap.range.panelImages, {
    top: { kind: 'upload', mediaType: 'image', mediaId: 'm-top', label: 'Top' },
    bottom: { kind: 'upload', mediaType: 'image', mediaId: 'm-bot', label: 'Bottom' },
  });
  assert.ok(!JSON.stringify(snap).includes('secret-top.png'));

  const mergedSnap = buildInitialClipEditorSnapshot(
    { ...baseJob, primarySource: { kind: 'upload', mediaId: 'm-master', mergedMaster: true, durationSec: 25 } } as unknown as Parameters<typeof buildInitialClipEditorSnapshot>[0],
    { title: 'Merged', startSec: 0, endSec: 25, hookText: null, engagement: null },
    0,
  );
  assert.equal(mergedSnap.settings.freeCrop, null);

  // Unified layered write contract: reject clamped-zero width and strip unknown extra keys.
  assert.throws(
    () => parseClipEditorRequest({
      mode: 'overwrite',
      settings: {
        start: 0,
        end: 10,
        reframe: 'free_crop',
        freeCrop: {
          layers: [{ x: 1, y: 0, width: 0.0000001, height: 0.5, outX: 0, outY: 0, outWidth: 1, outHeight: 1 }],
        },
      },
    }),
    httpStatus(400),
  );
  const stripped = parseClipEditorRequest({
    mode: 'overwrite',
    settings: {
      start: 0,
      end: 10,
      reframe: 'free_crop',
      freeCrop: {
        extraRoot: true,
        layers: [{ ...layer1, name: 'bg' }],
      },
    },
  });
  assert.deepEqual(stripped.settings.freeCrop, { layers: [layer1] });

  // Raw layers discriminator beats legacy keys on save & composition preview; origin >= 1 rejected.
  for (const bad of [
    { centerX: 0.5, centerY: 0.5, scale: 1, layers: [] },
    { layers: [{ x: 1, y: 0, width: 1e-17, height: 0.5, outX: 0, outY: 0, outWidth: 1, outHeight: 1 }] },
  ]) {
    assert.throws(
      () => parseClipEditorRequest({
        mode: 'overwrite',
        settings: { start: 0, end: 10, reframe: 'free_crop', freeCrop: bad },
      }),
      httpStatus(400),
    );
    assert.throws(
      () => parseCompositionPreviewRequest({
        baseRevision: 0,
        settings: { start: 0, end: 10, reframe: 'free_crop', freeCrop: bad },
      }),
      httpStatus(400),
    );
  }
  const mixedValid = parseClipEditorRequest({
    mode: 'overwrite',
    settings: {
      start: 0,
      end: 10,
      reframe: 'free_crop',
      freeCrop: { centerX: 0.5, centerY: 0.5, scale: 1, layers: [layer1] },
    },
  });
  assert.deepEqual(mixedValid.settings.freeCrop, { layers: [layer1] });
});

test('stitched editor source cache metadata preserves verified sourceDisplayWidth/Height', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('./clip-editor-source.service.ts', import.meta.url), 'utf8');
  const stitchedStart = src.indexOf('if (hasKeySegments)');
  const stitchedEnd = src.indexOf('let keyBounds:', stitchedStart);
  assert.ok(stitchedStart > 0 && stitchedEnd > stitchedStart);
  const stitchedBranch = src.slice(stitchedStart, stitchedEnd);
  assert.match(stitchedBranch, /sourceDisplayPreEncode === true/);
  assert.match(stitchedBranch, /sourceDisplayWidth/);
  assert.match(stitchedBranch, /sourceDisplayHeight/);
});

test('resolvedSplitTimeline persists separately from authored timelines, covers prep range, and clears on B-roll changes', async () => {
  const {
    buildInitialClipEditorSnapshot,
    backfillSnapshotResolvedSplitTimeline,
    secondaryPrepRange,
    ClipEditorService,
  } = loadSource<typeof import('./clip-editor.service')>(resolve('./clip-editor.service.ts'));
  const { EditorPreviewController } = loadSource<typeof import('./editor-preview.controller')>(
    resolve('./editor-preview.controller.ts'),
  );
  const resolvedPlan = [
    { clipId: 'b1', atStart: 0, atEnd: 10, sourceStartSec: 102.5, sourceEndSec: 112.5 },
  ];
  const baseJob = {
    id: 'job-resolved',
    url: 'https://www.youtube.com/watch?v=12345678901',
    mode: 'manual',
    reframe: 'center',
    captions: true,
    hookBanner: false,
    hookTemplate: 'editorial',
    hookMotionEntrance: 'none',
    hookMotionExit: 'none',
    normalizeAudio: true,
    twoSpeakers: false,
    facecam: false,
    aspectRatio: '9:16',
    captionLanguage: 'auto',
    transcriptSource: 'auto',
    customHashtags: [],
    captionStyle: null,
    watermark: null,
    sourceWatermark: null,
    outro: null,
    freeCrop: null,
    primarySource: null,
    ranges: [{ start: 10, end: 20 }],
    splitScreen: {
      enabled: true,
      ratio: '50_50',
      swap: false,
      primaryFit: 'cover',
      secondaryFit: 'cover',
      secondaryVolume: 0,
      matchMode: 'auto',
      clips: [{ id: 'b1', kind: 'url', url: 'https://www.youtube.com/watch?v=broll000001', label: 'B1' }],
    },
  } as unknown as Parameters<typeof buildInitialClipEditorSnapshot>[0];

  const snap = buildInitialClipEditorSnapshot(
    baseJob,
    { title: 'Auto B-roll', startSec: 10, endSec: 20, hookText: null, engagement: null },
    0,
    resolvedPlan,
  );
  assert.deepEqual(snap.settings.resolvedSplitTimeline, resolvedPlan);
  assert.deepEqual(snap.range.resolvedSplitTimeline, resolvedPlan);
  assert.equal(snap.settings.splitTimeline, undefined);
  assert.equal(snap.settings.splitParts, undefined);

  // Backfill fills missing resolvedSplitTimeline during completion reconciliation without overwriting authored timelines.
  const withoutResolved = buildInitialClipEditorSnapshot(
    baseJob,
    { title: 'Auto B-roll', startSec: 10, endSec: 20, hookText: null, engagement: null },
    0,
  );
  assert.equal(withoutResolved.settings.resolvedSplitTimeline, undefined);
  const backfilled = backfillSnapshotResolvedSplitTimeline(withoutResolved as never, resolvedPlan);
  assert.ok(backfilled);
  assert.deepEqual(backfilled.settings.resolvedSplitTimeline, resolvedPlan);
  assert.deepEqual(backfilled.range.resolvedSplitTimeline, resolvedPlan);
  assert.equal(backfillSnapshotResolvedSplitTimeline(backfilled as never, resolvedPlan), null);

  // secondaryPrepRange covers deep sourceStartSec from resolvedSplitTimeline.
  const prepBounds = secondaryPrepRange(snap.settings, { id: 'b1', startSec: 0 }, resolvedPlan);
  assert.ok(prepBounds.end >= 112.5 + 15);

  // ClipEditorService.get exposes resolvedSplitTimeline and preserves it on unrelated edits, clearing when B-roll URL changes.
  const clipRow = {
    id: 'clip-res-1',
    jobId: 'job-resolved',
    title: 'Auto B-roll',
    startSec: 10,
    endSec: 20,
    filePath: 'job-resolved/clip-01.mp4',
    hookText: null,
    engagement: null,
    editorRevision: 0,
    editorSettings: snap,
    editorCaptionSource: null,
    workspaceId: null,
    job: { ...baseJob, status: 'done', runSeq: 1, userId: 'owner', workspaceContext: null, youtubeCategoryId: null, clipGoal: null },
  };
  let requestedSecondaryEnd = 0;
  const service = new ClipEditorService(
    { clip: { findFirst: async () => clipRow } } as never,
    { clipsDir: '/tmp' } as never,
    {
      resolvePrimarySource: async (_uid: string, url: string) => ({ url, primarySource: null }),
      resolveSplitScreen: async (_uid: string, cfg: unknown) => cfg,
      resolveThreePanelRanges: async (_uid: string, ranges: unknown) => ranges,
    } as never,
    { retainForRender: () => () => undefined, resolveSettings: async () => [] } as never,
    { resolveSettings: async () => null } as never,
    {} as never,
    {
      resolveForGet: async (_cid: string, _uid: string, _url: string, _s: number, end: number, secId?: string) => {
        if (secId === 'b1') requestedSecondaryEnd = end;
        return { sourceUrl: null, sourceTimelineOffset: 0, sourcePrep: { status: 'preparing', rangeKey: '0:127.5' } };
      },
    } as never,
    { add: async () => ({ waitUntilFinished: async () => ({ clips: [] }) }) } as never,
    { close: async () => undefined } as never,
    undefined,
    undefined,
    { resolveForEditorGet: async () => undefined } as never,
  );
  const view = await service.get('clip-res-1', 'owner');
  assert.deepEqual(view.resolvedSplitTimeline, resolvedPlan);
  assert.equal(view.splitTimeline, undefined);
  assert.ok(requestedSecondaryEnd >= 112.5 + 15);

  const prepUnrelated = await (service as unknown as {
    prepare: (c: unknown, id: string, u: string, r: string, changes: unknown, mode: string) => Promise<{ data: { ranges: Array<{ resolvedSplitTimeline?: unknown }> } }>;
  }).prepare(clipRow, 'clip-res-1', 'owner', 'user', { start: 10, end: 20, hookText: 'Updated hook' }, 'overwrite');
  assert.deepEqual(prepUnrelated.data.ranges[0].resolvedSplitTimeline, resolvedPlan);

  const prepReplacedUrl = await (service as unknown as {
    prepare: (c: unknown, id: string, u: string, r: string, changes: unknown, mode: string) => Promise<{ data: { ranges: Array<{ resolvedSplitTimeline?: unknown }> } }>;
  }).prepare(clipRow, 'clip-res-1', 'owner', 'user', {
    start: 10,
    end: 20,
    splitScreen: {
      ...snap.settings.splitScreen,
      clips: [{ id: 'b1', kind: 'url', url: 'https://www.youtube.com/watch?v=broll000002', label: 'B1 replaced' }],
    },
  }, 'overwrite');
  assert.equal(prepReplacedUrl.data.ranges[0].resolvedSplitTimeline, undefined);

  // Secondary-only POST /editor/preview-source prepares draft replaced/added URL B-roll without primarySource.
  const seenSecondaryCalls: Array<{ url: string; clipId?: string }> = [];
  const previewController = new EditorPreviewController(
    {
      resolvePrimarySource: async (_uid: string, _fallback: unknown, src: { url?: string }) => ({
        url: src.url ?? '',
        primarySource: null,
      }),
    } as never,
    {
      resolveForGet: async (_scope: string, _uid: string, url: string, _s: number, _e: number, clipId?: string) => {
        seenSecondaryCalls.push({ url, clipId });
        return {
          sourceUrl: `/editor/preview-source/fp-${clipId}`,
          sourceTimelineOffset: 0,
          sourcePrep: { status: 'ready', rangeKey: '0:30' },
        };
      },
    } as never,
    { clipsDir: '/tmp' } as never,
  );
  const draftRes = await previewController.preview(
    {
      secondaryClips: [
        { id: 'b1', kind: 'url', url: 'https://www.youtube.com/watch?v=broll000002' },
        { id: 'b2', kind: 'url', url: 'https://www.youtube.com/watch?v=broll000003' },
      ],
    },
    { id: 'owner' },
  );
  assert.equal(draftRes.sourceUrl, null);
  assert.equal(draftRes.secondarySources?.b1?.url, '/editor/preview-source/fp-b1');
  assert.equal(draftRes.secondarySources?.b2?.url, '/editor/preview-source/fp-b2');
  assert.deepEqual(seenSecondaryCalls, [
    { url: 'https://www.youtube.com/watch?v=broll000002', clipId: 'b1' },
    { url: 'https://www.youtube.com/watch?v=broll000003', clipId: 'b2' },
  ]);
});

test('clip merge trims title fallback intro cards, skips empty override and banner off, and keeps first hook data', async (t) => {
  const { ClipMergeService } = loadSource<typeof import('./clip-merge.service')>(
    resolve('./clip-merge.service.ts'),
  );
  const f = await fixture(t);
  const sourceClips: Record<string, unknown>[] = [];
  const createdJobs = new Map<string, Record<string, unknown>>();
  const createdClips = new Map<string, Record<string, unknown>>();
  const queued: { inputs: { path: string; trimStartSec: number }[]; newHook?: unknown }[] = [];
  const mergePrisma = {
    clip: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        sourceClips.filter((clip) => where.id.in.includes(String(clip.id))),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const jobRow = createdJobs.get(String(data.jobId))!;
        const row = {
          id: data.id, jobId: data.jobId, workspaceId: data.workspaceId ?? null, title: data.title,
          startSec: data.startSec, endSec: data.endSec, filePath: data.filePath,
          hookText: data.hookText ?? null, caption: null, hashtags: [], platformCaptions: null,
          transcript: null, viralScore: null, engagement: null, editorRevision: 0,
          editorSettings: null, editorCaptionSource: null, createdAt: new Date('2026-06-01T00:00:00.000Z'),
          downloadedAt: null, deletedAt: null, publications: [], job: jobRow,
        };
        createdClips.set(String(data.id), row);
        return row;
      },
    },
    job: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { runSeq: 1, watermark: null, sourceWatermark: null, outro: null, splitScreen: null,
          freeCrop: null, captionStyle: null, captionLanguage: 'auto', transcriptSource: 'youtube',
          customHashtags: [], twoSpeakers: false, facecam: false, ...data };
        createdJobs.set(String(data.id), row);
        return row;
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(mergePrisma),
  };
  const mergeService = new ClipMergeService(...([
    mergePrisma,
    { clipsDir: f.clipsDir },
    {
      client: Promise.resolve({}),
      add: async (_name: string, data: { output: string; inputs: { path: string; trimStartSec: number }[]; newHook?: unknown }) => {
        queued.push({ inputs: data.inputs, newHook: data.newHook });
        return {
          id: 'merge-bull-test', data, getState: async () => 'completed',
          waitUntilFinished: async () => {
            const outAbs = join(f.clipsDir, data.output);
            await mkdir(join(outAbs, '..'), { recursive: true });
            await writeFile(outAbs, 'merged');
            return { filePath: data.output, durationSec: 10, width: 1080, height: 1920, aspectRatio: '9:16', firstTrimmed: false };
          },
        };
      },
    },
    {},
  ] as unknown as ConstructorParameters<typeof ClipMergeService>));

  const job = (hookBanner: boolean, hookDisplayMode = 'intro_card') => ({
    url: 'https://www.youtube.com/watch?v=12345678901', hookBanner, hookDisplayMode,
    hookTemplate: 'paper_cut', hookMotionEntrance: 'fade', hookMotionExit: 'none', hookOverlayDuration: null,
  });
  const source = (id: string, title: string, hookText: string | null, hookBanner: boolean, index: number) => {
    const filePath = `src-job/${id}.mp4`;
    sourceClips.push({
      id, title, workspaceId: 'ws-1', filePath, hookText, editorSettings: null, job: job(hookBanner),
    });
    return filePath;
  };
  source('fallback-1', 'Fallback One', null, true, 1);
  source('empty-2', 'Empty Override', '', true, 2);
  source('off-3', 'Banner Off', null, false, 3);
  source('fallback-4', 'Fallback Four', null, true, 4);

  const runMerge = async (clipIds: string[], body: Record<string, unknown>) => {
    const before = queued.length;
    const started = await mergeService.start('owner', 'member', {
      clipIds, title: 'Merged', ...body,
    });
    let status = mergeService.status('owner', started.mergeId);
    for (let i = 0; i < 50 && status.status === 'merging'; i++) {
      await new Promise((r) => setTimeout(r, 10));
      status = mergeService.status('owner', started.mergeId);
    }
    assert.equal(status.status, 'done');
    if (status.status !== 'done') throw new Error('merge failed');
    return { status, job: queued[before] };
  };

  for (const clip of sourceClips) {
    const filePath = String(clip.filePath);
    await mkdir(join(f.clipsDir, filePath, '..'), { recursive: true });
    await writeFile(join(f.clipsDir, filePath), 'video');
  }

  const strip = await runMerge(
    ['fallback-1', 'empty-2', 'off-3'],
    { introHookMode: 'strip_all', hookText: 'New Hook' },
  );
  assert.deepEqual(strip.job?.inputs.map((input) => input.trimStartSec), [0.9, 0, 0]);
  assert.equal(createdClips.get(strip.status.clipId)?.hookText, 'New Hook');

  const stripAll = await runMerge(
    ['fallback-1', 'fallback-4'],
    { introHookMode: 'strip_all' },
  );
  assert.deepEqual(stripAll.job?.inputs.map((input) => input.trimStartSec), [0.9, 0.9]);

  const keepFirst = await runMerge(
    ['fallback-1', 'fallback-4'],
    { introHookMode: 'keep_first' },
  );
  assert.deepEqual(keepFirst.job?.inputs.map((input) => input.trimStartSec), [0, 0.9]);
  assert.equal(createdClips.get(keepFirst.status.clipId)?.hookText, 'Fallback One');
  const mergedJob = createdJobs.get(keepFirst.status.jobId)!;
  assert.equal(mergedJob.hookBanner, true);
  assert.equal(mergedJob.hookDisplayMode, 'intro_card');
  assert.equal(mergedJob.hookTemplate, 'paper_cut');
  assert.equal(mergedJob.hookMotionEntrance, 'fade');
});
