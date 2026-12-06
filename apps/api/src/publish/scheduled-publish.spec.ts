import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ValidationPipe } from '@nestjs/common';
import { loadSource } from '../testing/load-source.ts';
import type { PublishService as Service } from './publish.service';

const resolve = createRequire(import.meta.url).resolve;
const { PublishService, publishJobId } = loadSource<typeof import('./publish.service')>(resolve('./publish.service.ts'));
const { PublishClipDto } = loadSource<typeof import('./dto/publish-clip.dto')>(resolve('./dto/publish-clip.dto.ts'));

function service(prisma: object, queue: object, clipsDir = process.cwd()) {
  return new PublishService(
    prisma as ConstructorParameters<typeof Service>[0],
    queue as ConstructorParameters<typeof Service>[1],
    { clipsDir } as ConstructorParameters<typeof Service>[2],
  );
}

const start = new Date('2026-06-01T12:00:00Z');
const timestampFields = { createdAt: start, updatedAt: start };

test('cancel claims an owned queued or scheduled row before best-effort queue removal', async () => {
  const actions: string[] = [];
  const owner = { id: 'pub', clip: { job: { userId: 'owner' } } };
  const api = service({ publication: {
    findFirst: async ({ where }) => {
      assert.deepEqual(where, owner);
      return { status: 'scheduled' };
    },
    updateMany: async ({ where, data }) => {
      assert.deepEqual(where, { ...owner, status: { in: ['scheduled', 'queued'] } });
      assert.deepEqual(data, { status: 'cancelled', error: null });
      actions.push('cancelled');
      return { count: 1 };
    },
    findUnique: async () => ({ ...timestampFields, status: 'cancelled', error: null, scheduledAt: start }),
  } }, { remove: async (id) => {
    assert.equal(id, publishJobId('pub'));
    actions.push('removed');
    throw new Error('job locked');
  } });
  const response = await api.cancel('pub', 'owner');
  assert.deepEqual(actions, ['cancelled', 'removed']);
  assert.equal(response.status, 'cancelled');
  assert.equal(response.scheduledAt, start.toISOString());
});

test('cancel rejects foreign, ineligible, and just-claimed uploads without removing a job', async () => {
  for (const [status, expected] of [[null, 404], ['uploading', 400], ['queued', 400]] as const) {
    let updates = 0;
    let removals = 0;
    const api = service({ publication: {
      findFirst: async () => status && { status },
      updateMany: async () => { updates++; return { count: 0 }; },
    } }, { remove: async () => { removals++; } });
    await assert.rejects(api.cancel('pub', 'owner'), { status: expected });
    assert.equal(updates, status === 'queued' ? 1 : 0);
    assert.equal(removals, 0);
  }
});

test('retrying a cancelled publication clears its schedule and promotes a leftover delayed job', async () => {
  let reset: Record<string, unknown>;
  let promoted = false;
  const api = service({ publication: {
    findFirst: async ({ where }) => where.id === 'pub'
      ? { id: 'pub', clipId: 'clip', socialAccountId: 'yt', status: 'cancelled', clip: {} }
      : null,
    updateMany: async ({ where, data }) => {
      assert.deepEqual(where, { id: 'pub', status: 'cancelled' });
      reset = data;
      return { count: 1 };
    },
    findUnique: async () => ({ ...timestampFields, ...reset }),
  } }, { getJob: async () => ({ getState: async () => 'delayed', promote: async () => { promoted = true; } }) });
  const response = await api.retry('pub', 'owner');
  assert.equal(promoted, true);
  assert.equal(response.status, 'queued');
  assert.equal(response.scheduledAt, null);
  assert.equal(response.progress, 0);
  assert.equal(response.error, null);
});

test('batch respects clip order, spaces slots, skips active/published pairs and uses platform captions with fallback', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const clipsDir = await mkdtemp(join(tmpdir(), 'batch-cover-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  await writeFile(join(clipsDir, 'second.mp4.hook.png'), Buffer.from('89504e470d0a1a0a00', 'hex'));
  const clips = [
    { id: 'best', title: '<Generic title>', caption: 'Generic #shared', hashtags: ['shared', 'extra'], filePath: 'best.mp4' },
    { id: 'second', title: 'Other', caption: 'Old', hashtags: ['old'], filePath: 'second.mp4', platformCaptions: {
      youtube: { title: 'Specific title', caption: 'Specific caption', hashtags: ['new'] },
      tiktok: { caption: 'a'.repeat(2300), hashtags: [] },
    } },
  ];
  const accounts = [
    { id: 'yt', platform: 'youtube', displayName: 'YouTube', externalId: 'yt-channel', workspaceId: 'workspace' },
    { id: 'tt', platform: 'tiktok', displayName: 'TikTok', externalId: 'tt-channel', workspaceId: 'workspace' },
  ];
  const created = new Map();
  const enqueued = [];
  const prisma = {
    job: { findFirst: async ({ where, select }) => {
      assert.deepEqual(where, { id: 'job', userId: 'owner' });
      assert.deepEqual(select.clips.where, { deletedAt: null, id: { in: ['second', 'best'] } });
      assert.deepEqual(select.clips.orderBy, [{ viralScore: { sort: 'desc', nulls: 'last' } }, { createdAt: 'asc' }]);
      return { clips, workspaceId: 'workspace' };
    } },
    socialAccount: { findMany: async ({ where }) => {
      assert.deepEqual(where, { userId: 'owner', id: { in: ['yt', 'tt'] } });
      return accounts;
    } },
    publication: {
      findMany: async ({ where }) => {
        assert.deepEqual(where.status.in, ['scheduled', 'queued', 'uploading', 'processing', 'published']);
        return [{ clipId: 'best', socialAccountId: 'tt' }];
      },
      create: async ({ data }) => {
        const row = { ...timestampFields, ...data, id: `p${created.size + 1}` };
        created.set(row.id, row);
        return row;
      },
      findUnique: async ({ where }) => created.get(where.id),
    },
    $transaction: async (fn) => fn(prisma),
  };
  const api = service(prisma, {
    getJob: async () => null,
    add: async (name, data, options) => enqueued.push([name, data.publicationId, options.delay]),
  }, clipsDir);
  const { scheduled, skipped } = await api.batchSchedule('job', {
    clipIds: ['second', 'best'], accountIds: ['yt', 'tt'], intervalHours: 0.5,
  }, 'owner');

  assert.deepEqual(skipped, [{ clipId: 'best', accountId: 'tt', reason: 'already_published_or_scheduled' }]);
  assert.deepEqual(scheduled.map(({ clipId, accountId, status, scheduledAt }) => [clipId, accountId, status, scheduledAt]), [
    ['second', 'yt', 'queued', null],
    ['second', 'tt', 'queued', null],
    ['best', 'yt', 'scheduled', new Date(start.getTime() + 1_800_000).toISOString()],
  ]);
  assert.equal(scheduled[0].title, 'Specific title');
  assert.equal(scheduled[0].caption, 'Specific caption\n\n#new');
  assert.equal(scheduled[1].caption.length, 2200);
  assert.equal(scheduled[1].mode, 'inbox');
  assert.equal(scheduled[2].title, 'Generic title');
  assert.equal(scheduled[2].caption, 'Generic #shared\n\n#extra');
  assert.deepEqual([...created.values()].map(({ options }) => options), [
    { coverFilePath: 'second.mp4.hook.png' }, undefined, undefined,
  ]);
  assert.deepEqual(enqueued, [['upload', 'p1', undefined], ['upload', 'p2', undefined], ['upload', 'p3', 1_800_000]]);
});

test('single-clip publish applies target schedules and YouTube category overrides', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const defaultAt = new Date(start.getTime() + 120_000).toISOString();
  const targetAt = new Date(start.getTime() + 60_000).toISOString();
  const accounts = ['default', 'override', 'immediate'].map((id) => ({ id, platform: 'youtube', workspaceId: 'workspace' }));
  const rows = [];
  const delays = [];
  const prisma = {
    clip: { findFirst: async () => ({
      id: 'clip', filePath: 'clip.mp4', workspaceId: 'workspace', workspace: { youtubeCategoryId: '20' }, job: {},
    }) },
    socialAccount: { findMany: async () => accounts },
    publication: {
      findFirst: async () => null,
      create: async ({ data }) => {
        const row = { ...data, ...timestampFields, id: data.socialAccountId };
        rows.push(row);
        return row;
      },
      findMany: async () => rows,
    },
    $transaction: async (fn) => fn(prisma),
  };
  const api = service(prisma, {
    getJob: async () => null,
    add: async (_name, _data, options) => delays.push(options.delay),
  });
  const target = { title: 'Clip', caption: '', privacy: 'public' } as const;
  const pubs = await api.publish('clip', {
    scheduledAt: defaultAt,
    targets: [
      { ...target, accountId: 'default' },
      { ...target, accountId: 'override', scheduledAt: targetAt, youtubeCategoryId: '24' },
      { ...target, accountId: 'immediate', scheduledAt: start.toISOString(), youtubeCategoryId: '  ' },
    ],
  }, 'owner');
  assert.deepEqual(pubs.map(({ status, scheduledAt }) => [status, scheduledAt]), [
    ['scheduled', defaultAt], ['scheduled', targetAt], ['queued', null],
  ]);
  assert.deepEqual(delays, [120_000, 60_000, undefined]);
  assert.deepEqual(rows.map(({ options }) => options.youtubeCategoryId), ['20', '24', '20']);
});

test('batch rejects invalid TikTok direct options before creating publications', async () => {
  const api = service({
    job: { findFirst: async () => ({ clips: [] }) },
    socialAccount: { findMany: async () => [{ id: 'tt', platform: 'tiktok' }] },
  }, {});
  await assert.rejects(api.batchSchedule('job', { accountIds: ['tt'], intervalHours: 1, tiktokMode: 'direct' }, 'owner'), {
    status: 400,
    message: 'tiktok wajib diisi untuk mode direct.',
  });
});

test('single and batch publish both validate workspace scope and resolve the target category and cover', async (t) => {
  const clipsDir = await mkdtemp(join(tmpdir(), 'publish-workspace-'));
  t.after(() => rm(clipsDir, { recursive: true, force: true }));
  await writeFile(join(clipsDir, 'clip.mp4.hook.png'), Buffer.from('89504e470d0a1a0a00', 'hex'));
  const id = '331be617-86be-4dfa-9eab-75220c41bf52';
  const other = '1a214768-6316-4a55-9dac-980b2fd05b69';
  const targets = [
    { accountId: 'yt', title: 'Clip', caption: '', privacy: 'private' as const },
    { accountId: 'ig', caption: '' },
    { accountId: 'tt', caption: '', mode: 'direct' as const, tiktok: {
      privacyLevel: 'SELF_ONLY', disableComment: false, disableDuet: false,
      disableStitch: false, brandContent: false, brandOrganic: false,
    } },
  ];
  const cases = [
    { name: 'single publish uses a clip workspace over the active workspace', scope: 'single', clipId: id, clipCategory: '20', jobId: other, jobCategory: '24', requestedId: other, expectedCategory: '20' },
    { name: 'uncategorized clip can publish to the active workspace despite its job workspace', scope: 'single', jobId: other, jobCategory: '24', requestedId: id, requestedCategory: '27', expectedCategory: '27' },
    { name: 'uncategorized clip needs an active workspace even when its job is assigned', scope: 'single', jobId: other, accountWorkspaceId: null, error: { status: 400, message: 'workspace_required' } },
    { name: 'batch publish uses the job workspace', scope: 'batch', jobId: id, jobCategory: '24', expectedCategory: '24' },
    { name: 'active workspace fallback', requestedId: id, requestedCategory: '27', expectedCategory: '27' },
    { name: 'unset clip category cannot inherit from parent workspace', scope: 'single', clipId: id, jobId: other, jobCategory: '24' },
    { name: 'unset parent workspace category cannot inherit from job', scope: 'batch', jobId: id },
    { name: 'unset active workspace category cannot inherit from job', requestedId: id },
    { name: 'desktop import can use the stored job category', url: 'Desktop upload', accountWorkspaceId: null, expectedCategory: '19' },
    { name: 'tagged desktop import can publish to a locally assigned account', url: 'Desktop upload', clipId: other, jobId: other, accountWorkspaceId: null, override: ' 28 ', expectedCategory: '28' },
    { name: 'request category override', clipId: id, jobId: id, jobCategory: '24', override: ' 28 ', expectedCategory: '28' },
    { name: 'missing workspace', accountWorkspaceId: null, error: { status: 400, message: 'workspace_required' } },
    { name: 'unassigned account', clipId: id, jobId: id, accountWorkspaceId: null, error: { status: 400, message: 'social_account_workspace_mismatch' } },
    { name: 'account in another workspace', clipId: id, jobId: id, accountWorkspaceId: other, error: { status: 400, message: 'social_account_workspace_mismatch' } },
    { name: 'foreign requested workspace is rejected even when the clip has one', clipId: id, requestedId: other, foreign: true, error: { status: 404 } },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const job = {
        url: scenario.url ?? 'https://example.test/video',
        workspaceId: scenario.jobId ?? null,
        workspace: scenario.jobId ? { youtubeCategoryId: scenario.jobCategory ?? null } : null,
        youtubeCategoryId: '19',
        hookBanner: false,
        hookMotionEntrance: 'none',
        hookMotionExit: 'none',
        hookDisplayMode: 'live_overlay',
        hookOverlayDuration: 'full_clip',
      };
      const clip = {
        id: 'clip', title: 'Clip', hashtags: [], filePath: 'clip.mp4', startSec: 0, endSec: 0.5, hookText: 'Hook',
        workspaceId: scenario.clipId ?? null,
        workspace: scenario.clipId ? { youtubeCategoryId: scenario.clipCategory ?? null } : null,
        editorSettings: { settings: { hookBanner: true, hookMotion: { entrance: 'fade', exit: 'none' } } },
      };
      const accounts = ['youtube', 'instagram', 'tiktok'].map((platform, i) => ({
        id: targets[i].accountId, platform,
        workspaceId: scenario.accountWorkspaceId === undefined ? id : scenario.accountWorkspaceId,
      }));
      const created = new Map();
      const prisma = {
        workspace: { findUnique: async ({ where }) => {
          assert.deepEqual(where, { id: scenario.requestedId, userId: 'owner' });
          return scenario.foreign ? null : { youtubeCategoryId: scenario.requestedCategory ?? null };
        } },
        job: { findFirst: async () => ({ ...job, clips: [clip] }) },
        clip: { findFirst: async () => ({ ...clip, job }) },
        socialAccount: { findMany: async () => accounts },
        publication: {
          findFirst: async () => null,
          findMany: async ({ where }) => where.id ? [...created.values()] : [],
          findUnique: async ({ where }) => created.get(where.id),
          create: async ({ data }) => {
            const row = { ...timestampFields, ...data, id: data.socialAccountId };
            created.set(row.id, row);
            return row;
          },
        },
        $transaction: async (fn) => fn(prisma),
      };
      const api = service(prisma, { getJob: async () => null, add: async () => {} }, clipsDir);
      const common = { workspaceId: scenario.requestedId, youtubeCategoryId: scenario.override };
      const publishByScope = {
        single: () => api.publish('clip', { ...common, targets }, 'owner'),
        batch: () => api.batchSchedule('job', {
          ...common, accountIds: targets.map((target) => target.accountId), intervalHours: 1,
          tiktokMode: 'direct', tiktok: targets[2].tiktok,
        }, 'owner'),
      };
      for (const [scope, publish] of Object.entries(publishByScope)) {
        if (scenario.scope && scenario.scope !== scope) continue;
        created.clear();
        if (scenario.error) {
          await assert.rejects(publish, scenario.error);
          assert.equal(created.size, 0);
        } else {
          await publish();
          assert.equal(created.get('yt').options.youtubeCategoryId, scenario.expectedCategory);
          assert.equal(created.get('yt').options.coverFilePath, 'clip.mp4.hook.png');
          assert.equal(created.get('yt').options.coverTimestampMs, undefined);
          assert.equal(created.get('ig').options.coverTimestampMs, 400);
          assert.equal(created.get('tt').options.coverTimestampMs, 400);
        }
      }
    });
  }
});

test('publish defaults an omitted cover timestamp and honors an explicit null', async () => {
  const clip = {
    id: 'clip', workspaceId: 'workspace', startSec: 0, endSec: 4, hookText: 'Hook',
    job: { hookBanner: true, hookMotionEntrance: 'fade', hookDisplayMode: 'live_overlay' },
  };
  let created;
  const prisma = {
    clip: { findFirst: async () => clip },
    socialAccount: { findMany: async () => [{ id: 'ig', platform: 'instagram', workspaceId: 'workspace' }] },
    publication: {
      findFirst: async () => null,
      findMany: async () => [created],
      create: async ({ data }) => (created = { ...timestampFields, ...data, id: 'pub' }),
    },
    $transaction: async (fn) => fn(prisma),
  };
  const api = service(prisma, { getJob: async () => null, add: async () => {} });
  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  for (const [body, expected] of [
    [{}, 500],
    [{ coverTimestampMs: null }, null],
    [{ coverTimestampMs: 0 }, 0],
  ] as const) {
    const dto = await pipe.transform({ targets: [{ accountId: 'ig', caption: '' }], ...body }, {
      type: 'body', metatype: PublishClipDto,
    });
    const [row] = await api.publish('clip', dto, 'owner');
    assert.equal(row.coverTimestampMs, expected);
  }
});

test('batch skips clips moved to another workspace and schedules the eligible clips', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const clips = [
    { id: 'moved', workspaceId: 'other' },
    { id: 'stayed', workspaceId: 'workspace', title: 'Clip', hashtags: [] },
    { id: 'uncategorized', workspaceId: null, title: 'Clip', hashtags: [] },
  ];
  const accountIds = ['ig', 'ig-2'];
  const created = new Map();
  const prisma = {
    job: { findFirst: async () => ({ workspaceId: 'workspace', clips }) },
    socialAccount: { findMany: async () => accountIds.map((id) => ({ id, platform: 'instagram', workspaceId: 'workspace' })) },
    publication: {
      findMany: async ({ where }) => {
        assert.deepEqual(where.clipId.in, ['stayed', 'uncategorized']);
        return [];
      },
      findUnique: async ({ where }) => created.get(where.id),
      create: async ({ data }) => {
        const row = { ...timestampFields, ...data, id: `publication-${created.size}` };
        created.set(row.id, row);
        return row;
      },
    },
    $transaction: async (fn) => fn(prisma),
  };
  const api = service(prisma, { getJob: async () => null, add: async () => {} });
  const dto = { accountIds, intervalHours: 1 };
  const skipped = accountIds.map((accountId) => ({ clipId: 'moved', accountId, reason: 'clip_workspace_mismatch' }));
  const result = await api.batchSchedule('job', dto, 'owner');
  assert.deepEqual(result.skipped, skipped);
  assert.deepEqual(result.scheduled.map(({ clipId, scheduledAt }) => [clipId, scheduledAt]), [
    ['stayed', null], ['stayed', null],
    ['uncategorized', '2026-06-01T13:00:00.000Z'], ['uncategorized', '2026-06-01T13:00:00.000Z'],
  ]);
  assert.deepEqual(await api.batchSchedule('job', { ...dto, clipIds: ['moved'] }, 'owner'), { scheduled: [], skipped });
});
