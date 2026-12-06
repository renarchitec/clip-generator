import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Job as BullJob } from 'bullmq';
import { validateSync } from 'class-validator';

import {
  bullJobIdForRun,
  cancelKey,
  clipBelongsToRun,
  clipFilePrefixForRun,
  computePendingClipsCount,
  parseDbJobId,
} from '../queue/queue.constants.ts';
import { loadSource } from '../testing/load-source.ts';

const resolve = createRequire(import.meta.url).resolve;
const { UpdateJobDto } = loadSource<typeof import('./dto/update-job.dto')>(
  resolve('./dto/update-job.dto.ts'),
);
const { JobsService } = loadSource<typeof import('./jobs.service')>(
  resolve('./jobs.service.ts'),
);
const { QueueListener } = loadSource<typeof import('../queue/queue.listener')>(
  resolve('../queue/queue.listener.ts'),
);
const { MediaResolverService } = loadSource<
  typeof import('../media/media-resolver.service')
>(resolve('../media/media-resolver.service.ts'));

const mediaResolver = new MediaResolverService(
  ...([{}, {}] as unknown as ConstructorParameters<typeof MediaResolverService>),
);

const url = 'https://www.youtube.com/watch?v=example';
const userId = 'user-1';

test('job details and snapshots include effective hook settings on every clip', async () => {
  const editedHook = {
    hookBanner: false,
    hookMotion: { entrance: 'zoom', exit: 'slide' },
    hookDisplayMode: 'intro_card',
    hookOverlayDuration: 'full_clip',
  };
  const inheritedHook = {
    hookBanner: true,
    hookMotion: { entrance: 'fade', exit: 'none' },
    hookDisplayMode: 'live_overlay',
    hookOverlayDuration: 2.5,
  };
  const job = {
    id: 'job-1', url, status: 'done', hookBanner: true, hookMotionEntrance: 'fade', hookMotionExit: 'none',
    hookDisplayMode: 'live_overlay', hookOverlayDuration: 2.5,
    clips: [
      { id: 'original', editorSettings: null, publications: [] },
      { id: 'edited', editorSettings: { settings: editedHook }, publications: [] },
      { id: 'partial', editorSettings: { settings: { hookBanner: false } }, publications: [] },
    ],
  };
  const service = new JobsService(...[
    { job: { findUnique: async ({ where }) => {
      assert.deepEqual(where, { id: job.id, userId });
      return job;
    } } }, {}, {}, {}, {}, {}, {},
  ] as unknown as ConstructorParameters<typeof JobsService>);
  for (const result of [await service.findOne(job.id, userId), await service.snapshot(job.id, userId)]) {
    assert.deepEqual(result.clips.map(({ hookBanner, hookMotion, hookDisplayMode, hookOverlayDuration }) =>
      ({ hookBanner, hookMotion, hookDisplayMode, hookOverlayDuration })), [
      inheritedHook, editedHook, { ...inheritedHook, hookBanner: false },
    ]);
    assert.equal('editorSettings' in result.clips[1], false);
  }
});

test('queue helpers: runSeq 1 uses raw jobId, runSeq >= 2 namespaces BullMQ ID without colon and clip prefix', () => {
  assert.equal(bullJobIdForRun('job-abc', 1), 'job-abc');
  assert.equal(bullJobIdForRun('job-abc', 2), 'job-abc_r2');
  assert.equal(bullJobIdForRun('job-abc', 5), 'job-abc_r5');
  // BullMQ rejects custom jobId containing ':'
  assert.equal(bullJobIdForRun('job-abc', 2).includes(':'), false);
  const validateOptions = (
    BullJob.prototype as unknown as {
      validateOptions: (this: { name: string; opts: { jobId?: string } }, d: { data: string }) => void;
    }
  ).validateOptions;
  const run2Id = bullJobIdForRun('7232a878-e312-403e-ab57-2d022ce89fef', 2);
  assert.doesNotThrow(() =>
    validateOptions.call({ name: 'clip', opts: { jobId: run2Id } }, { data: '{}' }),
  );
  assert.throws(
    () => validateOptions.call({ name: 'clip', opts: { jobId: '7232a878-e312-403e-ab57-2d022ce89fef:r2' } }, { data: '{}' }),
    /Custom Id cannot contain :/,
  );

  assert.equal(parseDbJobId('job-abc'), 'job-abc');
  assert.equal(parseDbJobId('job-abc_r2'), 'job-abc');
  assert.equal(parseDbJobId('job-abc_r12'), 'job-abc');
  // Backward-compatible parsing for any legacy ':r<n>' identifiers
  assert.equal(parseDbJobId('job-abc:r2'), 'job-abc');

  assert.equal(clipFilePrefixForRun(1), undefined);
  assert.equal(clipFilePrefixForRun(2), 'r2-');
  assert.equal(cancelKey(bullJobIdForRun('job-abc', 2)), 'cancel:job-abc_r2');
});

test('UpdateJobDto validates existingClips and rejects unknown policy', () => {
  for (const existingClips of [undefined, 'replace', 'keep'] as const) {
    const dto = Object.assign(
      new UpdateJobDto(),
      { url, mode: 'auto' },
      existingClips ? { existingClips } : {},
    );
    assert.deepEqual(validateSync(dto, { whitelist: true }), []);
  }

  const invalid = Object.assign(new UpdateJobDto(), {
    url,
    mode: 'auto',
    existingClips: 'merge',
  });
  const errors = validateSync(invalid, { whitelist: true });
  assert.deepEqual(
    errors.map(({ property }) => property),
    ['existingClips'],
  );
});

test('JobsService.cancel transitions to done when >=1 active clip exists, cancelled when 0 active clips', async () => {
  for (const scenario of [
    {
      name: '0 active clips (only soft-deleted)',
      clips: [{ id: 'c1', filePath: 'job-1/clip_01.mp4', deletedAt: new Date(), publications: [] }],
      runSeq: 1,
      expectedStatus: 'cancelled',
      expectedCancelKey: 'cancel:job-1',
    },
    {
      name: '>=1 active clip on edited run',
      clips: [{ id: 'c1', filePath: 'job-1/r2-clip_01.mp4', deletedAt: null, publications: [] }],
      runSeq: 2,
      expectedStatus: 'done',
      expectedCancelKey: 'cancel:job-1_r2',
    },
  ]) {
    const cancelKeys: string[] = [];
    const updatedData: Record<string, unknown>[] = [];
    const published: unknown[] = [];
    const closed: string[] = [];

    let currentStatus = 'running';
    const baseJob = {
      id: 'job-1',
      userId,
      url,
      mode: 'auto',
      runSeq: scenario.runSeq,
      reframe: 'center_crop',
      captions: true,
      hookBanner: false,
      hookTemplate: 'default',
      normalizeAudio: true,
      twoSpeakers: false,
      facecam: false,
      aspectRatio: '9:16',
      captionLanguage: 'id',
      transcriptSource: 'youtube',
      customHashtags: [],
      captionStyle: null,
      clipCount: 3,
      targetDurationSec: 45,
      maxSourceSec: null,
      ranges: [],
      watermark: null,
      outro: null,
      stage: 'render',
      progress: 65,
      message: null,
      error: null,
      clips: scenario.clips,
    };
    const prisma = {
      job: {
        findUnique: async () => ({
          ...baseJob,
          status: currentStatus,
        }),
        update: async ({ data }: { data: Record<string, unknown> }) => {
          updatedData.push(data);
          currentStatus = String(data.status);
          return {
            ...baseJob,
            ...data,
            status: currentStatus,
          };
        },
      },
      clip: {
        count: async () =>
          scenario.clips.filter((c) => c.deletedAt === null).length,
      },
    };
    const queue = {
      client: Promise.resolve({
        set: async (key: string) => {
          cancelKeys.push(key);
        },
      }),
      getJob: async () => null,
    };
    const jobEvents = {
      publish: (snap: unknown) => published.push(snap),
      close: (id: string) => closed.push(id),
    };

    const deps = [
      prisma,
      jobEvents,
      { clipsDir: tmpdir() },
      { resolveSettings: async () => [] },
      { resolveSettings: async () => null },
      { record: async () => {} },
      queue,
      mediaResolver,
    ];
    const service = new JobsService(
      ...(deps as unknown as ConstructorParameters<typeof JobsService>),
    );

    const res = await service.cancel('job-1', userId);
    assert.equal(res.status, scenario.expectedStatus, scenario.name);
    assert.deepEqual(cancelKeys, [scenario.expectedCancelKey], scenario.name);
    assert.equal(updatedData[0].status, scenario.expectedStatus, scenario.name);
    assert.equal(published.length, 1, scenario.name);
    assert.deepEqual(closed, ['job-1'], scenario.name);
  }
});

test('JobsService.update edits same Job ID: bumps runSeq, supports replace vs keep clips, and sets clipFilePrefix', async () => {
  const clipsRoot = await mkdtemp(join(tmpdir(), 'dartclip-edit-test-'));
  try {
    await mkdir(join(clipsRoot, 'job-1'), { recursive: true });
    const oldClipFile = join(clipsRoot, 'job-1', 'clip_01.mp4');
    await writeFile(oldClipFile, 'fake-mp4');

    const queuedCalls: Array<{ data: Record<string, unknown>; opts: Record<string, unknown> }> = [];
    const redisSet: string[] = [];
    const redisDel: string[] = [];
    let deletedClipJobIds: string[] = [];
    let persistedUpdate: Record<string, unknown> | null = null;

    const makeService = (oldStatus: string, oldRunSeq: number) => {
      const oldJob = {
        id: 'job-1',
        userId,
        url,
        mode: 'auto',
        status: oldStatus,
        runSeq: oldRunSeq,
        clips: [{ id: 'clip-1', filePath: 'job-1/clip_01.mp4', deletedAt: null, publications: [] }],
      };
      const prisma = {
        job: {
          findUnique: async () => oldJob,
          findFirst: async () => null,
          update: async ({ data }: { data: Record<string, unknown> }) => {
            persistedUpdate = data;
            return {
              id: 'job-1',
              userId,
              ...data,
              clips: deletedClipJobIds.includes('job-1') ? [] : oldJob.clips,
            };
          },
        },
        clip: {
          deleteMany: async ({ where }: { where: { jobId: string } }) => {
            deletedClipJobIds.push(where.jobId);
            return { count: 1 };
          },
        },
      };
      const queue = {
        client: Promise.resolve({
          set: async (key: string) => {
            redisSet.push(key);
          },
          del: async (key: string) => {
            redisDel.push(key);
          },
        }),
        getJob: async () => null,
        add: async (_name: string, data: Record<string, unknown>, opts: Record<string, unknown>) => {
          queuedCalls.push({ data, opts });
        },
      };
      const deps = [
        prisma,
        { publish: () => {}, close: () => {} },
        { clipsDir: clipsRoot },
        { resolveSettings: async () => [] },
        { resolveSettings: async () => null },
        { record: async () => {} },
        queue,
        mediaResolver,
      ];
      return new JobsService(
        ...(deps as unknown as ConstructorParameters<typeof JobsService>),
      );
    };

    // 1) Keep clips while editing a running job
    const serviceKeep = makeService('running', 1);
    const keepDto = Object.assign(new UpdateJobDto(), {
      url,
      mode: 'auto' as const,
      clipCount: 2,
      targetDurationSec: 45,
      existingClips: 'keep' as const,
    });
    const keepRes = await serviceKeep.update('job-1', keepDto, userId);
    assert.equal(keepRes.id, 'job-1');
    assert.equal(keepRes.status, 'queued');
    assert.equal(keepRes.clips.length, 1);
    assert.deepEqual(deletedClipJobIds, []);
    assert.deepEqual(redisSet, ['cancel:job-1']);
    assert.deepEqual(redisDel, ['cancel:job-1_r2']);
    assert.equal(queuedCalls[0].opts.jobId, 'job-1_r2');
    assert.equal(queuedCalls[0].data.clipFilePrefix, 'r2-');
    assert.equal((persistedUpdate as Record<string, unknown>).runSeq, 2);
    // File still exists on disk
    await stat(oldClipFile);

    // 2) Replace clips while editing a done job
    queuedCalls.length = 0;
    redisSet.length = 0;
    redisDel.length = 0;
    deletedClipJobIds = [];
    const serviceReplace = makeService('done', 2);
    const replaceDto = Object.assign(new UpdateJobDto(), {
      url,
      mode: 'auto' as const,
      clipCount: 3,
      targetDurationSec: 30,
      existingClips: 'replace' as const,
    });
    const replaceRes = await serviceReplace.update('job-1', replaceDto, userId);
    assert.equal(replaceRes.id, 'job-1');
    assert.equal(replaceRes.status, 'queued');
    assert.equal(replaceRes.clips.length, 0);
    assert.deepEqual(deletedClipJobIds, ['job-1']);
    assert.deepEqual(redisDel, ['cancel:job-1_r3']);
    assert.equal(queuedCalls[0].opts.jobId, 'job-1_r3');
    assert.equal(queuedCalls[0].data.clipFilePrefix, 'r3-');
    await assert.rejects(() => stat(oldClipFile));
  } finally {
    await rm(clipsRoot, { recursive: true, force: true });
  }
});

test('JobsService moves the job and its clips before reading and publishing the snapshot', async () => {
  const job = { id: 'job-1', status: 'running', workspaceId: 'original', clips: [
    { id: 'clip-1', workspaceId: 'independent', deletedAt: null, publications: [] },
  ] };
  const calls: string[] = [];
  const tx = {
    job: {
      update: async ({ where, data }: { where: unknown; data: { workspaceId: string } }) => {
        assert.deepEqual(where, { id: job.id, userId });
        calls.push('job');
        job.workspaceId = data.workspaceId;
      },
      findUniqueOrThrow: async () => { calls.push('snapshot'); return job; },
    },
    clip: { updateMany: async ({ where, data }: { where: unknown; data: { workspaceId: string } }) => {
      assert.deepEqual(where, { jobId: job.id });
      calls.push('clips');
      job.clips[0].workspaceId = data.workspaceId;
    } },
  };
  const prisma = {
    job: { findUnique: async () => job },
    workspace: { findUnique: async () => ({ id: 'target' }) },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(tx),
  };
  const events = { publish: () => calls.push('publish') };
  const service = new JobsService(...([prisma, events] as unknown as ConstructorParameters<typeof JobsService>));
  const snapshot = await service.setWorkspace(userId, job.id, 'target');
  assert.deepEqual(calls, ['job', 'clips', 'snapshot', 'publish']);
  assert.equal(snapshot.workspaceId, 'target');
  assert.equal(snapshot.clips[0].workspaceId, 'target');
});

test('QueueListener ignores stale runSeq and already-finished jobs, and maps edited run to dbJobId', async () => {
  const updatedJobs: unknown[] = [];
  const createdClips: Array<Record<string, unknown>> = [];
  const emitted: string[] = [];

  let dbJob: { id: string; status: string; runSeq: number; workspaceId: string; clips: [] } = {
    id: 'job-1',
    status: 'running',
    runSeq: 2,
    workspaceId: 'original',
    clips: [],
  };

  const prisma = {
    job: {
      findUnique: async () => ({
        ...dbJob,
        url,
        mode: 'auto',
        reframe: 'center_crop',
        captions: true,
        hookBanner: false,
        hookTemplate: 'default',
        normalizeAudio: true,
        twoSpeakers: false,
        facecam: false,
        aspectRatio: '9:16',
        captionLanguage: 'id',
        transcriptSource: 'youtube',
        customHashtags: [],
        captionStyle: null,
        clipCount: 3,
        targetDurationSec: 45,
        maxSourceSec: null,
        ranges: [],
        watermark: null,
        outro: null,
        stage: 'render',
        progress: 50,
        message: null,
        error: null,
      }),
      updateMany: async (args: unknown) => {
        updatedJobs.push(args);
        dbJob.workspaceId = 'moved-while-progress-started';
        return { count: 1 };
      },
    },
    clip: {
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        createdClips.push(data);
        return { id: 'c-new', ...data };
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
  };

  const listener = new QueueListener(
    ...([
      {},
      {},
      prisma,
      {
        publish: (snap: { id: string }) => emitted.push(snap.id),
        close: () => {},
      },
    ] as unknown as ConstructorParameters<typeof QueueListener>),
  ) as unknown as {
    onProgress(bullJobId: string, data: unknown): Promise<void>;
    onFailed(bullJobId: string, reason: string): Promise<void>;
  };

  // Stale run 1 event while DB is on run 2 -> ignored completely
  await listener.onProgress('job-1', {
    stage: 'render',
    percent: 90,
    clip: { title: 'Stale', start: 0, end: 10, file: 'clip_01.mp4' },
  });
  await listener.onFailed('job-1', 'cancelled');
  assert.equal(updatedJobs.length, 0);
  assert.equal(createdClips.length, 0);

  // Active run 2 event -> accepted, clip saved under dbJobId ('job-1/r2-clip_01.mp4')
  await listener.onProgress('job-1_r2', {
    stage: 'render',
    percent: 70,
    clip: { title: 'Fresh', start: 5, end: 20, file: 'r2-clip_01.mp4' },
  });
  assert.equal(createdClips.length, 1);
  assert.equal(createdClips[0].jobId, 'job-1');
  assert.equal(createdClips[0].workspaceId, 'moved-while-progress-started');
  assert.equal(createdClips[0].filePath, 'job-1/r2-clip_01.mp4');
  assert.deepEqual(emitted, ['job-1']);

  // Already finished (done) job -> late events ignored
  updatedJobs.length = 0;
  dbJob = { ...dbJob, status: 'done' };
  await listener.onProgress('job-1_r2', { stage: 'render', percent: 95 });
  await listener.onFailed('job-1_r2', 'late failure');
  assert.equal(updatedJobs.length, 0);
});

test('pendingClipsCount counts only clips belonging to current runSeq', () => {
  assert.equal(clipBelongsToRun('job-1/clip_01.mp4', 1), true);
  assert.equal(clipBelongsToRun('job-1/r2-clip_01.mp4', 1), false);
  assert.equal(clipBelongsToRun('job-1/clip_01.mp4', 2), false);
  assert.equal(clipBelongsToRun('job-1/r2-clip_01.mp4', 2), true);
  assert.equal(clipBelongsToRun('job-1/r3-clip_01.mp4', 2), false);

  // Run 1 queued with 1 manual range and no clips -> 1 pending
  assert.equal(
    computePendingClipsCount({
      status: 'queued',
      mode: 'manual',
      runSeq: 1,
      clipCount: 1,
      ranges: [{ start: 10, end: 40 }],
      clips: [],
    }),
    1,
  );

  // Run 2 appending 1 clip while run 1 clip is kept -> still 1 pending until r2- clip arrives
  assert.equal(
    computePendingClipsCount({
      status: 'running',
      mode: 'manual',
      runSeq: 2,
      clipCount: 1,
      ranges: [{ start: 60, end: 90 }],
      clips: [{ filePath: 'job-1/clip_01.mp4' }],
    }),
    1,
  );

  // Once r2- clip is saved during run 2 -> 0 pending
  assert.equal(
    computePendingClipsCount({
      status: 'running',
      mode: 'manual',
      runSeq: 2,
      clipCount: 1,
      ranges: [{ start: 60, end: 90 }],
      clips: [
        { filePath: 'job-1/clip_01.mp4' },
        { filePath: 'job-1/r2-clip_01.mp4' },
      ],
    }),
    0,
  );

  // Terminal statuses always report 0 pending
  assert.equal(
    computePendingClipsCount({
      status: 'done',
      mode: 'manual',
      runSeq: 2,
      clipCount: 2,
      ranges: [{ start: 10, end: 40 }, { start: 60, end: 90 }],
      clips: [],
    }),
    0,
  );
  assert.equal(
    computePendingClipsCount({
      status: 'failed',
      mode: 'manual',
      runSeq: 2,
      clipCount: 1,
      ranges: [{ start: 60, end: 90 }],
      clips: [{ filePath: 'job-1/clip_01.mp4' }],
    }),
    0,
  );
});
