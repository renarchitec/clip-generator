import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { loadSource } from '../testing/load-source.ts';

const resolve = createRequire(import.meta.url).resolve;
const { DemoService } = loadSource<typeof import('./demo.service')>(resolve('./demo.service.ts'));
const { QueueListener } = loadSource<typeof import('../queue/queue.listener')>(resolve('../queue/queue.listener.ts'));

const request = {
  mode: 'manual', transcriptSource: 'youtube', targetDurationSec: 45,
  ranges: [{ start: 5, end: 50 }],
} as const;
const clip = (file = 'clip_01.mp4') => ({ title: 'Clip', start: 5, end: 50, file });
type Job = { id: string; status: string; runSeq: number };
type Clip = { id: string; jobId: string; filePath: string; deletedAt?: Date };

function fixture(role: 'demo' | 'member' = 'demo') {
  const jobs = new Map<string, Job>();
  const clips = new Map<string, Clip>();
  const account = { id: 'account', role, demoClipFilePath: null as string | null };
  let held = Promise.resolve();
  let locks = 0;
  let clipSeq = 0;
  const db = {
    user: {
      findUnique: async () => account,
      update: async ({ data }: { data: { demoClipFilePath: string } }) => Object.assign(account, data),
    },
    userEvent: { count: async () => 0 },
    job: {
      count: async ({ where }: { where: { status?: { in: string[] } } }) =>
        [...jobs.values()].filter((job) => !where.status || where.status.in.includes(job.status)).length,
      findUnique: async ({ where }: { where: { id: string } }) => {
        const job = jobs.get(where.id);
        return job && { ...job, user: account, clips: [...clips.values()].filter((clip) => clip.jobId === job.id) };
      },
      updateMany: async ({ where, data }: { where: { id: string; runSeq: number; status: { in: string[] }; startedAt?: null }; data: Partial<Job> }) => {
        const job = jobs.get(where.id);
        if (!job || where.runSeq !== job.runSeq || !where.status.in.includes(job.status)) return { count: 0 };
        Object.assign(job, data);
        return { count: 1 };
      },
    },
    clip: {
      findFirst: async ({ where }: { where: { filePath?: string } }) =>
        [...clips.values()].find((clip) => !where.filePath || clip.filePath === where.filePath),
      create: async ({ data }: { data: Omit<Clip, 'id'> }) => {
        const saved = { ...data, id: `clip-${++clipSeq}` };
        clips.set(saved.id, saved);
        return saved;
      },
      update: async () => {},
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
      let release: (() => void) | undefined;
      try {
        return await fn({ ...db, $queryRaw: async () => {
          const previous = held;
          held = new Promise<void>((resolve) => { release = resolve; });
          await previous;
          locks++;
        } });
      } finally {
        release?.();
      }
    },
  };
  // Set only the DB dependency; no Redis is required for quota admission.
  const service = Object.assign(Object.create(DemoService.prototype), { prisma: db }) as InstanceType<typeof DemoService>;
  const listener = new QueueListener(
    ...([{}, {}, db, { close() {} }] as unknown as ConstructorParameters<typeof QueueListener>),
  ) as unknown as {
    emit(jobId: string): Promise<void>;
    onProgress(id: string, data: unknown): Promise<void>;
    onCompleted(id: string, result: unknown): Promise<void>;
    onFailed(id: string, reason: string): Promise<void>;
  };
  listener.emit = async () => {};
  const add = (id: string) => jobs.set(id, { id, status: 'queued', runSeq: 1 });
  const admit = (id: string, editing?: { jobId: string; runSeq: number }) =>
    service.persistRenderJob(account.id, role, { ...request, editing }, async () => add(id));
  const progress = (id: string, file?: string) => listener.onProgress(id, { stage: 'render', percent: 90, clip: clip(file) });
  const complete = (id: string, ...files: string[]) => listener.onCompleted(id, { clips: files.map(clip) });
  return { jobs, clips, account, service, listener, add, admit, progress, complete, locks: () => locks };
}

test('concurrent demo admissions admit one active job; empty failure releases the slot', async () => {
  const f = fixture();
  const admission = await Promise.allSettled([f.admit('one'), f.admit('two')]);
  assert.deepEqual(admission.map(({ status }) => status), ['fulfilled', 'rejected']);
  assert.equal(f.locks(), 2);
  await f.listener.onFailed('one', 'render failed before saving');
  assert.equal((await f.service.getQuota(f.account.id)).clipsUsed, 0);
  await f.admit('retry');
  assert.equal(f.jobs.get('retry')?.status, 'queued');
});

test('parallel result events consume one slot, and deletion does not allow a retry or replacement', async () => {
  const f = fixture();
  f.add('one');
  f.add('two'); // possible legacy overlap
  await Promise.all([f.progress('one'), f.complete('two', 'clip_01.mp4', 'clip_02.mp4')]);
  assert.equal(f.clips.size, 1);
  const saved = [...f.clips.values()][0];
  assert.equal(f.account.demoClipFilePath, saved.filePath);
  f.clips.clear(); // hard clip deletion
  await f.complete('one', 'clip_01.mp4');
  assert.equal(f.clips.size, 0);
  await assert.rejects(f.admit('one', { jobId: 'one', runSeq: 1 }), /Kuota klip seumur hidup/);
  f.jobs.clear(); // cascade job deletion
  assert.equal((await f.service.getQuota(f.account.id)).clipsUsed, 1);
  await assert.rejects(f.admit('new'), /Kuota klip seumur hidup/);
});

test('a stale edit cannot supersede another edit or persist a clip from the previous run', async () => {
  const f = fixture();
  f.add('job');
  const editing = { jobId: 'job', runSeq: 1 };
  const edit = () => f.service.persistRenderJob(f.account.id, 'demo', { ...request, editing }, async () => {
    const job = f.jobs.get('job')!;
    job.runSeq++;
  });
  const edits = await Promise.allSettled([edit(), edit()]);
  assert.deepEqual(edits.map(({ status }) => status), ['fulfilled', 'rejected']);
  await f.progress('job');
  assert.equal(f.clips.size, 0);
  await f.progress('job_r2', 'r2-clip_01.mp4');
  assert.equal(f.clips.size, 1);
});

test('a saved progress clip consumes allowance even if the rest of the job fails', async () => {
  const f = fixture();
  await f.admit('partial');
  await f.progress('partial');
  await f.listener.onFailed('partial', 'unexpected failure after clip');
  assert.equal(f.jobs.get('partial')?.status, 'failed');
  assert.equal((await f.service.getQuota(f.account.id)).clipsUsed, 1);
  await assert.rejects(f.admit('retry'), /Kuota klip seumur hidup/);
});

test('an invalid completion result does not spend the allowance', async () => {
  const f = fixture();
  await f.admit('invalid');
  await f.complete('invalid', '../bad.mp4');
  assert.equal(f.jobs.get('invalid')?.status, 'failed');
  assert.equal((await f.service.getQuota(f.account.id)).clipsUsed, 0);
  await f.admit('retry');
});

test('existing usage including soft-deleted clips and legacy receipts blocks admission', async () => {
  const f = fixture();
  f.clips.set('old', { id: 'old', jobId: 'old-job', filePath: 'old-job/clip.mp4', deletedAt: new Date() });
  await assert.rejects(f.admit('new'), /Kuota klip seumur hidup/);
  f.clips.clear();
  f.account.demoClipFilePath = '';
  await assert.rejects(f.admit('new'), /Kuota klip seumur hidup/);
});

test('demo completion saves at most one result; non-demo admission and multi-clip rendering are unchanged', async () => {
  const demo = fixture();
  const member = fixture('member');
  for (const f of [demo, member]) {
    await f.admit('job');
    await f.complete('job', 'clip_01.mp4', 'clip_02.mp4');
    assert.equal(f.jobs.get('job')?.status, 'done');
  }
  assert.equal(demo.clips.size, 1);
  assert.equal(member.clips.size, 2);
  assert.equal(member.account.demoClipFilePath, null);
  assert.equal(member.locks(), 0);
  await member.admit('another');
});
