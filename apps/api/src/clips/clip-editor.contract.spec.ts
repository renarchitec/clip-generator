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
const { ClipEditorService } = loadSource<typeof import('./clip-editor.service')>(resolve('./clip-editor.service.ts'));
const { parseClipEditorRequest } = loadSource<typeof import('./clip-editor-settings')>(resolve('./clip-editor-settings.ts'));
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
        const copy = { ...original, ...data, id: 'copy-clip' };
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
    { resolveSettings: async (settings: { watermarkId: string }, owner: string) => {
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
  assert.equal(bounded.secondarySources?.['url-card'].prep?.rangeKey, '15:615');
  await controller.retryEditorSource('source-clip', { secondaryClipId: 'url-card', start: 15, end: 3000 }, owner);
  assert.deepEqual(retried.at(-1), ['source-clip', 'owner', url, 15, 615, 'url-card']);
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
    mode: 'overwrite', settings: { start: 10, end: 20, splitScreen: { ...split, syncOffsetSec: 1.25 } },
  })).status, 'done');
  assert.deepEqual(f.jobs[0].ranges?.[0].splitTimeline, timeline);
  assert.equal((await f.service.get('source-clip', 'owner')).settings.splitScreen?.syncOffsetSec, 1.25);

  f.setResult(async () => result);
  assert.equal((await saveAndWait(f)).status, 'done');
  assert.equal(f.jobs[1].ranges?.[0].splitTimeline, undefined);
  assert.equal(f.jobs[1].splitScreen?.syncOffsetSec, 1.25);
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
  ]) assert.throws(() => parseClipEditorRequest(body), httpStatus(400));
});

test('overwrite waits for successful staged output and commits only the target clip', async (t) => {
  const f = await fixture(t);
  f.setResult(async () => {
    assert.equal(f.writes(), 0);
    assert.equal(await readFile(join(f.clipsDir, f.originalPath), 'utf8'), 'before');
    return result;
  });
  const body = { ...request(), settings: { ...request().settings, facecamLayout } };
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
