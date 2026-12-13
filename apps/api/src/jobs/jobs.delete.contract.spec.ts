/**
 * Self-check kontrak DELETE /api/jobs/:id: kepemilikan, sinyal cancel untuk job
 * queued/running, penghapusan file klip yang aman, lalu hard-delete DB (cascade).
 * Jalankan dari apps/api: pnpm test (node --experimental-strip-types).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { JOB_BULK_MAX } from '@clipper/shared';
import { loadSource } from '../testing/load-source.ts';

const root = join(process.cwd(), '../..');
const resolve = createRequire(import.meta.url).resolve;
const { JobsService } = loadSource<typeof import('./jobs.service')>(resolve('./jobs.service.ts'));
const { BulkDeleteJobsDto } = loadSource<typeof import('./dto/set-job-workspace.dto')>(resolve('./dto/set-job-workspace.dto.ts'));

test('endpoint DELETE /api/jobs/:id ada dan mengembalikan 204', async () => {
  const controller = await readFile(
    join(root, 'apps/api/src/jobs/jobs.controller.ts'),
    'utf8',
  );

  assert.match(controller, /@Delete\(':id'\)/);
  assert.match(controller, /@HttpCode\(204\)/);
  assert.match(controller, /await this\.jobs\.remove\(id, user\.id\)/);
});

test('JobsService.remove: cek kepemilikan via findOne(id, userId)', async () => {
  const service = await readFile(
    join(root, 'apps/api/src/jobs/jobs.service.ts'),
    'utf8',
  );

  const body = service.slice(service.indexOf('async remove('));
  assert.ok(body.length > 0, 'method remove tidak ditemukan');
  assert.match(body, /this\.findOne\(id, userId\)/);
});

test('JobsService.remove: batalkan job queued/running lewat cancel key + BullMQ', async () => {
  const service = await readFile(
    join(root, 'apps/api/src/jobs/jobs.service.ts'),
    'utf8',
  );

  const body = service.slice(service.indexOf('async remove('));
  assert.match(body, /bullJobIdForRun\(id, job\.runSeq\)/);
  assert.match(body, /cancelKey\(bullId\)/);
  assert.match(body, /await this\.queue\.getJob\(bullId\)/);
  assert.match(body, /state === 'waiting'/);
  assert.match(body, /await bullJob\.remove\(\)/);
  // Status terminal tidak perlu sinyal cancel.
  assert.match(body, /job\.status !== JobStatus\.done/);
});

test('JobsService.remove: file klip dihapus lewat safe resolver, ENOENT diabaikan', async () => {
  const service = await readFile(
    join(root, 'apps/api/src/jobs/jobs.service.ts'),
    'utf8',
  );

  const body = service.slice(service.indexOf('async remove('));
  assert.match(body, /resolveClipPath\(this\.config\.clipsDir, clip\.filePath\)/);
  assert.match(body, /await unlink\(target\)/);
  assert.match(body, /code !== 'ENOENT'/);
});

test('JobsService.remove: hard-delete job di DB setelah file dibersihkan', async () => {
  const service = await readFile(
    join(root, 'apps/api/src/jobs/jobs.service.ts'),
    'utf8',
  );

  const body = service.slice(service.indexOf('async remove('));
  assert.match(body, /this\.prisma\.job\.delete\(\{\s*where:\s*\{\s*id\s*\}/);
  // File unlink harus terjadi sebelum delete DB.
  assert.ok(
    body.indexOf('unlink(target)') < body.indexOf('prisma.job.delete'),
    'unlink file harus sebelum delete DB',
  );
});

test('schema.prisma: klip terhapus cascade saat job dihapus', async () => {
  const schema = await readFile(
    join(root, 'apps/api/prisma/schema.prisma'),
    'utf8',
  );
  assert.match(schema, /job\s+Job\s+@relation\([^)]*onDelete:\s*Cascade\)/);
});

test('POST /api/jobs/bulk-delete mendahului rute :id dan memvalidasi jobIds', async () => {
  const controller = await readFile(resolve('./jobs.controller.ts'), 'utf8');
  assert.match(controller, /@Post\('bulk-delete'\)\s*@HttpCode\(200\)[\s\S]*@Get\(':id'\)[\s\S]*@Delete\(':id'\)\s*@HttpCode\(204\)/);

  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  const parse = (body: unknown) => pipe.transform(body, { type: 'body', metatype: BulkDeleteJobsDto });
  for (const jobIds of [undefined, [], [''], ['  '], ['\u0085'], ['abc\0def'], ['one', 'abc\0def'], [1], 'one', Array(JOB_BULK_MAX + 1).fill('one')]) {
    await assert.rejects(parse({ jobIds }), BadRequestException);
  }
  assert.equal((await parse({ jobIds: ['one'] })).jobIds.length, 1);
  assert.equal((await parse({ jobIds: Array(JOB_BULK_MAX).fill('one') })).jobIds.length, JOB_BULK_MAX);
});

function bulkFixture(dir: string, user: { demoClipFilePath: string | null }) {
  const jobs = new Map([
    ['done', { userId: 'owner', status: 'done' }],
    ['failed', { userId: 'owner', status: 'failed' }],
    ['running', { userId: 'owner', status: 'running' }],
    ['queued', { userId: 'owner', status: 'queued' }],
    ['foreign', { userId: 'other', status: 'done' }],
  ]);
  const clips = [
    { id: 'c1', jobId: 'done', filePath: 'c1.mp4', createdAt: 1 },
    { id: 'c2', jobId: 'done', filePath: 'missing.mp4', createdAt: 2 },
    { id: 'c3', jobId: 'running', filePath: 'c3.mp4', createdAt: 3 },
  ];
  const locks: string[] = [];
  const closed: string[] = [];
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: string[]) => {
      if (strings.join('?').includes('"users"')) { locks.push(`user:${values[0]}`); return []; }
      const [id, userId] = values;
      const job = jobs.get(id);
      return job && job.userId === userId ? [{ status: job.status }] : [];
    },
    user: {
      findUnique: async () => ({ demoClipFilePath: user.demoClipFilePath }),
      updateMany: async ({ where, data }: { where: { demoClipFilePath: null }; data: { demoClipFilePath: string } }) => {
        assert.equal(where.demoClipFilePath, null);
        if (user.demoClipFilePath !== null) return { count: 0 };
        // Receipt must be stored while the clip evidence still exists.
        assert.ok(clips.some((clip) => clip.filePath === data.demoClipFilePath));
        user.demoClipFilePath = data.demoClipFilePath;
        return { count: 1 };
      },
    },
    clip: {
      findFirst: async () => {
        const owned = clips.filter((clip) => jobs.get(clip.jobId)?.userId === 'owner');
        return owned.sort((a, b) => a.createdAt - b.createdAt)[0] ?? null;
      },
      findMany: async ({ where, select }: { where: { jobId: string }; select: unknown }) => {
        assert.deepEqual(select, { id: true, filePath: true });
        return clips.filter((clip) => clip.jobId === where.jobId).map(({ id, filePath }) => ({ id, filePath }));
      },
    },
    job: {
      delete: async ({ where }: { where: { id: string } }) => {
        jobs.delete(where.id);
        for (let i = clips.length - 1; i >= 0; i--) if (clips[i].jobId === where.id) clips.splice(i, 1);
      },
    },
  };
  const prisma = { $transaction: async <T>(fn: (db: typeof tx) => Promise<T>) => fn(tx) };
  const service = new JobsService(...[
    prisma, { close: (id: string) => closed.push(id) }, { clipsDir: dir },
  ] as unknown as ConstructorParameters<typeof JobsService>);
  return { service, jobs, clips, locks, closed };
}

test('JobsService.bulkDelete: hanya job terminal milik user; aktif/asing/hilang dilewati', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-bulk-delete-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'covers/c1'), { recursive: true });
  await mkdir(join(dir, '.merged-masters'));
  for (const file of ['c1.mp4', 'c1.mp4.hook.png', 'c3.mp4', 'covers/c1/cover.png', '.merged-masters/done.mp4', '.merged-masters/running.mp4']) {
    await writeFile(join(dir, file), 'fixture');
  }
  const f = bulkFixture(dir, { demoClipFilePath: null });

  await assert.rejects(f.service.bulkDelete('owner', [' ']), BadRequestException);
  await assert.rejects(f.service.bulkDelete('owner', ['\u0085']), BadRequestException);
  await assert.rejects(f.service.bulkDelete('owner', ['abc\0def']), BadRequestException);
  await assert.rejects(f.service.bulkDelete('owner', ['done', 'abc\0def']), BadRequestException);
  assert.ok(f.jobs.has('done'), 'malformed late ID must reject before deleting earlier jobs');
  assert.deepEqual(await f.service.bulkDelete('owner', [' done ', 'running', 'queued', 'foreign', 'missing', 'failed', 'done']), {
    deletedCount: 2, jobIds: ['done', 'failed'],
  });
  assert.deepEqual([...f.jobs.keys()].sort(), ['foreign', 'queued', 'running']);
  assert.deepEqual(f.closed, ['done', 'failed']);
  assert.deepEqual(f.locks, [], 'non-demo deletes skip the demo account lock');
  assert.deepEqual((await readdir(dir)).sort(), ['.merged-masters', 'c3.mp4', 'covers']);
  assert.deepEqual(await readdir(join(dir, '.merged-masters')), ['running.mp4']);
  assert.deepEqual(await readdir(join(dir, 'covers')), []);

  assert.deepEqual(await f.service.bulkDelete('owner', ['done', 'foreign']), { deletedCount: 0, jobIds: [] });
});

test('JobsService.bulkDelete: demo menyimpan receipt klip seumur hidup sebelum klip terhapus', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-bulk-demo-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const legacyUser = { demoClipFilePath: null as string | null };
  const legacy = bulkFixture(dir, legacyUser);
  assert.deepEqual(await legacy.service.bulkDelete('owner', ['done'], 'demo'), { deletedCount: 1, jobIds: ['done'] });
  assert.equal(legacyUser.demoClipFilePath, 'c1.mp4');
  assert.deepEqual(legacy.locks, ['user:owner']);

  const recordedUser = { demoClipFilePath: 'first.mp4' as string | null };
  const recorded = bulkFixture(dir, recordedUser);
  assert.deepEqual(await recorded.service.bulkDelete('owner', ['done', 'running'], 'demo'), { deletedCount: 1, jobIds: ['done'] });
  assert.equal(recordedUser.demoClipFilePath, 'first.mp4');
});

test('JobsService.findAll: previewClip ringan tanpa filePath dan clipsCount tetap', async () => {
  const service = new JobsService(...[
    { job: { findMany: async ({ include }: { include: { clips: unknown } }) => {
      assert.deepEqual(include.clips, {
        where: { deletedAt: null },
        orderBy: [{ startSec: 'asc' }, { id: 'asc' }],
        take: 1,
        select: { id: true, editorRevision: true },
      });
      return [
        { id: 'a', _count: { clips: 2 }, clips: [{ id: 'clip-a', editorRevision: 3 }] },
        { id: 'b', _count: { clips: 0 }, clips: [] },
      ];
    } } },
  ] as unknown as ConstructorParameters<typeof JobsService>);
  assert.deepEqual(await service.findAll('owner'), [
    { id: 'a', clipsCount: 2, previewClip: { id: 'clip-a', editorRevision: 3 } },
    { id: 'b', clipsCount: 0, previewClip: null },
  ]);
});

test('JobsService.bulkDelete: kegagalan DB/izin menjaga MP4 tetap utuh, retry berhasil, dan symlink perantara ditolak', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'job-bulk-rollback-'));
  const outside = await mkdtemp(join(tmpdir(), 'job-bulk-outside-'));
  const lockedSubdir = join(dir, 'locked');
  t.after(async () => {
    await chmod(lockedSubdir, 0o755).catch(() => undefined);
    await Promise.all([rm(dir, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]);
  });
  await writeFile(join(dir, 'c1.mp4'), 'primary-mp4');
  await mkdir(lockedSubdir, { recursive: true });
  await writeFile(join(lockedSubdir, 'locked.mp4'), 'locked-mp4');
  const outsideFile = join(outside, 'secret.mp4');
  await writeFile(outsideFile, 'do-not-delete');
  // Intermediate directory symlink: lexical resolveClipPath would have unlinked outside/secret.mp4.
  await symlink(outside, join(dir, 'escapeDir'));
  await mkdir(join(dir, 'covers'), { recursive: true });
  await symlink(outside, join(dir, 'covers', 'c-esc'));

  // 1. Forced DB failure during job.delete must restore staged MP4 back to original path.
  const txFail = {
    $queryRaw: async () => [{ status: 'done' }],
    clip: { findMany: async () => [{ id: 'c1', filePath: 'c1.mp4' }] },
    job: { delete: async () => { throw new Error('forced db failure'); } },
  };
  const failingService = new JobsService(...[
    { $transaction: async <T>(fn: (db: typeof txFail) => Promise<T>) => fn(txFail) },
    { close: () => undefined },
    { clipsDir: dir },
  ] as unknown as ConstructorParameters<typeof JobsService>);
  await assert.rejects(failingService.bulkDelete('owner', ['done']), /forced db failure/);
  assert.equal(await readFile(join(dir, 'c1.mp4'), 'utf8'), 'primary-mp4');

  // 2. Unwritable clip directory must fail before DB commit, preserve row + MP4, and succeed on retry once writable.
  let lockedDeleted = false;
  const txLocked = {
    $queryRaw: async () => (lockedDeleted ? [] : [{ status: 'done' }]),
    clip: { findMany: async () => [{ id: 'c-lock', filePath: 'locked/locked.mp4' }] },
    job: { delete: async () => { lockedDeleted = true; } },
  };
  const lockedService = new JobsService(...[
    { $transaction: async <T>(fn: (db: typeof txLocked) => Promise<T>) => fn(txLocked) },
    { close: () => undefined },
    { clipsDir: dir },
  ] as unknown as ConstructorParameters<typeof JobsService>);
  await chmod(lockedSubdir, 0o555);
  try {
    await assert.rejects(lockedService.bulkDelete('owner', ['done']));
    assert.equal(lockedDeleted, false, 'DB row must remain intact when clip dir is unwritable');
    assert.equal(await readFile(join(lockedSubdir, 'locked.mp4'), 'utf8'), 'locked-mp4');
  } finally {
    await chmod(lockedSubdir, 0o755);
  }
  assert.deepEqual(await lockedService.bulkDelete('owner', ['done']), { deletedCount: 1, jobIds: ['done'] });
  assert.equal(lockedDeleted, true);
  assert.deepEqual(await readdir(lockedSubdir), []);

  // 3. Intermediate symlink escaping clipsDir (clip MP4 and cover dir) must not be unlinked.
  const txEscape = {
    $queryRaw: async () => [{ status: 'done' }],
    clip: { findMany: async () => [{ id: 'c-esc', filePath: 'escapeDir/secret.mp4' }] },
    job: { delete: async () => undefined },
  };
  const escapeService = new JobsService(...[
    { $transaction: async <T>(fn: (db: typeof txEscape) => Promise<T>) => fn(txEscape) },
    { close: () => undefined },
    { clipsDir: dir },
  ] as unknown as ConstructorParameters<typeof JobsService>);
  assert.deepEqual(await escapeService.bulkDelete('owner', ['done']), { deletedCount: 1, jobIds: ['done'] });
  assert.equal(await readFile(outsideFile, 'utf8'), 'do-not-delete');

  // 4. Regular-file guard: directory-valued clip filePath must never be renamed or touch another job's clip.
  const otherJobDir = join(dir, 'other-job');
  await mkdir(otherJobDir, { recursive: true });
  await writeFile(join(otherJobDir, 'valid.mp4'), 'other-job-clip');
  const txDirPath = {
    $queryRaw: async () => [{ status: 'done' }],
    clip: { findMany: async () => [{ id: 'c-dir', filePath: 'other-job' }, { id: 'c-root', filePath: '.' }] },
    job: { delete: async () => undefined },
  };
  const dirService = new JobsService(...[
    { $transaction: async <T>(fn: (db: typeof txDirPath) => Promise<T>) => fn(txDirPath) },
    { close: () => undefined },
    { clipsDir: dir },
  ] as unknown as ConstructorParameters<typeof JobsService>);
  assert.deepEqual(await dirService.bulkDelete('owner', ['done']), { deletedCount: 1, jobIds: ['done'] });
  assert.equal(await readFile(join(otherJobDir, 'valid.mp4'), 'utf8'), 'other-job-clip');

  // 5. Post-staging unwritable dir, EACCES lookup preservation, pre-rename intent, and concurrent in-flight coordination.
  const postDir = join(dir, 'post-stage');
  await mkdir(postDir, { recursive: true });
  await writeFile(join(postDir, 'post.mp4'), 'post-stage-mp4');
  let postDeleted = false;
  let inflightDeleted = false;
  let releaseInflight!: () => void;
  const inflightPaused = new Promise<void>((resolve) => { releaseInflight = resolve; });
  let inflightEntered!: () => void;
  const inflightAtDelete = new Promise<void>((resolve) => { inflightEntered = resolve; });

  const txPost = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: string[]) => {
      const sql = strings.join('?');
      const id = values[0];
      if (sql.includes('FOR UPDATE NOWAIT')) {
        if (id === 'still-present' || (id === 'inflight-job' && !inflightDeleted) || (id === 'post-job' && !postDeleted)) {
          return [{ id }];
        }
        return [];
      }
      if (id === 'post-job' && !postDeleted) return [{ status: 'done' }];
      if (id === 'inflight-job' && !inflightDeleted) return [{ status: 'done' }];
      return [];
    },
    clip: {
      findMany: async ({ where }: { where: { jobId: string } }) =>
        where.jobId === 'post-job'
          ? [{ id: 'c-post', filePath: 'post-stage/post.mp4' }]
          : where.jobId === 'inflight-job'
            ? [{ id: 'c-inflight', filePath: 'post-stage/inflight.mp4' }]
            : [],
    },
    job: {
      delete: async ({ where }: { where: { id: string } }) => {
        if (where.id === 'post-job') {
          postDeleted = true;
          await chmod(postDir, 0o555);
        } else if (where.id === 'inflight-job') {
          inflightEntered();
          await inflightPaused;
          inflightDeleted = true;
        }
      },
    },
  };
  const postPrisma = {
    $transaction: async <T>(fn: (db: typeof txPost) => Promise<T>) => fn(txPost),
  };
  const postService = new JobsService(...[
    postPrisma,
    { close: () => undefined },
    { clipsDir: dir },
  ] as unknown as ConstructorParameters<typeof JobsService>);
  try {
    assert.deepEqual(await postService.bulkDelete('owner', ['post-job']), { deletedCount: 1, jobIds: ['post-job'] });
    const stagedFiles = (await readdir(postDir)).filter((f) => f.includes('.deleting.'));
    assert.equal(stagedFiles.length, 1, 'staged MP4 remains while dir is unwritable');
    assert.ok((await readdir(dir)).includes('.bulk-delete-pending.json'), 'journal must retain pending cleanup entry');
    // Temporarily inaccessible directory (chmod 0o000): lookup EACCES must preserve journal entry, not drop it.
    await chmod(postDir, 0o000);
    assert.deepEqual(await postService.bulkDelete('owner', ['missing']), { deletedCount: 0, jobIds: [] });
    assert.ok((await readdir(dir)).includes('.bulk-delete-pending.json'), 'EACCES lookup must preserve journal entry');
  } finally {
    await chmod(postDir, 0o755);
  }
  // Seed an aborted pre-commit crash entry AND a pre-rename intent entry (stagedPath absent, origPath intact).
  const abortedOrig = join(postDir, 'aborted.mp4');
  const abortedStaged = `${abortedOrig}.deleting.crash`;
  await writeFile(abortedStaged, 'aborted-mp4');
  const intentOrig = join(postDir, 'intent-only.mp4');
  await writeFile(intentOrig, 'intent-only-mp4');
  const currentJournal = JSON.parse(await readFile(join(dir, '.bulk-delete-pending.json'), 'utf8'));
  const realPostDir = await import('node:fs/promises').then((m) => m.realpath(postDir));
  currentJournal.push(
    {
      jobId: 'still-present',
      origPath: join(realPostDir, 'aborted.mp4'),
      stagedPath: join(realPostDir, 'aborted.mp4.deleting.crash'),
    },
    {
      jobId: 'still-present',
      origPath: join(realPostDir, 'intent-only.mp4'),
      stagedPath: join(realPostDir, 'intent-only.mp4.deleting.never-renamed'),
    },
  );
  await writeFile(join(dir, '.bulk-delete-pending.json'), JSON.stringify(currentJournal), 'utf8');

  assert.deepEqual(await postService.bulkDelete('owner', ['missing']), { deletedCount: 0, jobIds: [] });
  assert.deepEqual((await readdir(postDir)).sort(), ['aborted.mp4', 'intent-only.mp4']);
  assert.equal(await readFile(abortedOrig, 'utf8'), 'aborted-mp4');
  assert.equal(await readFile(intentOrig, 'utf8'), 'intent-only-mp4');
  assert.ok(!(await readdir(dir)).includes('.bulk-delete-pending.json'), 'journal removed once fully reconciled');

  // Concurrent second bulkDelete must NOT restore an in-flight delete's staged MP4.
  await writeFile(join(postDir, 'inflight.mp4'), 'inflight-mp4');
  const firstReq = postService.bulkDelete('owner', ['inflight-job']);
  await inflightAtDelete;
  assert.deepEqual(await postService.bulkDelete('owner', ['missing']), { deletedCount: 0, jobIds: [] });
  assert.ok(!(await readdir(postDir)).includes('inflight.mp4'), 'concurrent reconcile must not restore in-flight staged file');
  releaseInflight();
  assert.deepEqual(await firstReq, { deletedCount: 1, jobIds: ['inflight-job'] });
  assert.deepEqual((await readdir(postDir)).sort(), ['aborted.mp4', 'intent-only.mp4']);
  assert.ok(!(await readdir(dir)).includes('.bulk-delete-pending.json'));

  // 6. Competing delete waiting behind recovery must observe the restored file only AFTER recovery's row lock commits.
  const raceDir = join(dir, 'race-recover');
  await mkdir(raceDir, { recursive: true });
  const realRaceDir = await import('node:fs/promises').then((m) => m.realpath(raceDir));
  const raceOrig = join(realRaceDir, 'race.mp4');
  const raceStaged = join(realRaceDir, 'race.mp4.deleting.aborted');
  await writeFile(raceStaged, 'race-mp4');
  await writeFile(
    join(dir, '.bulk-delete-pending.json'),
    JSON.stringify([{ jobId: 'race-job', origPath: raceOrig, stagedPath: raceStaged }]),
    'utf8',
  );
  const events: string[] = [];
  let rowLock: Promise<void> = Promise.resolve();
  let raceDeleted = false;
  const racePrisma = {
    $transaction: async <T>(fn: (db: {
      $queryRaw: (strings: TemplateStringsArray, ...values: string[]) => Promise<Array<{ id?: string; status?: string }>>;
      clip: { findMany: () => Promise<Array<{ id: string; filePath: string }>> };
      job: { delete: () => Promise<void> };
    }) => Promise<T>) => {
      let release!: () => void;
      const prev = rowLock;
      rowLock = new Promise<void>((resolve) => { release = resolve; });
      await prev;
      try {
        const tx = {
          $queryRaw: async (strings: TemplateStringsArray) => {
            const sql = strings.join('?');
            if (sql.includes('FOR UPDATE NOWAIT')) {
              events.push('recover-lock');
              return raceDeleted ? [] : [{ id: 'race-job' }];
            }
            events.push('delete-lock');
            return raceDeleted ? [] : [{ status: 'done' }];
          },
          clip: { findMany: async () => [{ id: 'c-race', filePath: 'race-recover/race.mp4' }] },
          job: {
            delete: async () => {
              events.push('delete-commit');
              raceDeleted = true;
            },
          },
        };
        const res = await fn(tx);
        if (events[events.length - 1] === 'recover-lock') {
          assert.ok((await readdir(raceDir)).includes('race.mp4'), 'restore must complete while holding row lock');
          events.push('recover-release');
        }
        return res;
      } finally {
        release();
      }
    },
  };
  const raceServiceA = new JobsService(...[racePrisma, { close: () => undefined }, { clipsDir: dir }] as unknown as ConstructorParameters<typeof JobsService>);
  const raceServiceB = new JobsService(...[racePrisma, { close: () => undefined }, { clipsDir: dir }] as unknown as ConstructorParameters<typeof JobsService>);
  const [resA, resB] = await Promise.all([
    raceServiceA.reconcilePendingJobDeletes(),
    raceServiceB.bulkDelete('owner', ['race-job']),
  ]);
  void resA;
  assert.deepEqual(resB, { deletedCount: 1, jobIds: ['race-job'] });
  assert.ok(events.indexOf('recover-lock') < events.indexOf('recover-release'));
  assert.ok(events.indexOf('recover-release') < events.indexOf('delete-lock'));
  assert.ok(events.indexOf('delete-lock') < events.indexOf('delete-commit'));
  assert.deepEqual(await readdir(raceDir), [], 'competing delete must remove restored MP4 with no orphan left behind');
  assert.ok(!(await readdir(dir)).includes('.bulk-delete-pending.json'));

  // 7. Unreadable journal file (chmod 0o000) must fail closed without clobbering older pending entries.
  const journalPath = join(dir, '.bulk-delete-pending.json');
  const unreadableStaged = join(realRaceDir, 'unreadable-pending.mp4.deleting.old');
  await writeFile(unreadableStaged, 'pending-mp4');
  await writeFile(
    journalPath,
    JSON.stringify([{ jobId: 'already-gone', origPath: join(realRaceDir, 'unreadable-pending.mp4'), stagedPath: unreadableStaged }]),
    'utf8',
  );
  let unrelatedDeleted = false;
  const txUnrelated = {
    $queryRaw: async (strings: TemplateStringsArray) =>
      strings.join('?').includes('FOR UPDATE NOWAIT') ? [] : (unrelatedDeleted ? [] : [{ status: 'done' }]),
    clip: { findMany: async () => [] },
    job: { delete: async () => { unrelatedDeleted = true; } },
  };
  const unrelatedService = new JobsService(...[
    { $transaction: async <T>(fn: (db: typeof txUnrelated) => Promise<T>) => fn(txUnrelated) },
    { close: () => undefined },
    { clipsDir: dir },
  ] as unknown as ConstructorParameters<typeof JobsService>);
  await chmod(journalPath, 0o000);
  try {
    await assert.rejects(unrelatedService.bulkDelete('owner', ['unrelated-job']));
    assert.equal(unrelatedDeleted, false, 'unrelated delete must fail closed when journal is unreadable');
  } finally {
    await chmod(journalPath, 0o644);
  }
  assert.deepEqual(await unrelatedService.bulkDelete('owner', ['unrelated-job']), { deletedCount: 1, jobIds: ['unrelated-job'] });
  assert.equal(unrelatedDeleted, true);
  assert.deepEqual(await readdir(raceDir), [], 'restoring journal perms reconciles older pending staged MP4');
  assert.ok(!(await readdir(dir)).includes('.bulk-delete-pending.json'));

  // 8. Failed delete followed by a competing delete committing before rollback cleanup must unlink staged MP4, not restore it.
  const rbDir = join(dir, 'rollback-compete');
  await mkdir(rbDir, { recursive: true });
  await writeFile(join(rbDir, 'clip.mp4'), 'rollback-compete-mp4');
  let rbJobExists = true;
  const txRb = {
    $queryRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('FOR UPDATE NOWAIT')) return rbJobExists ? [{ id: 'rb-job' }] : [];
      return rbJobExists ? [{ status: 'done' }] : [];
    },
    clip: { findMany: async () => [{ id: 'c-rb', filePath: 'rollback-compete/clip.mp4' }] },
    job: {
      delete: async () => {
        // Simulate first delete failing and a competing delete committing before rollback cleanup acquires its lock.
        rbJobExists = false;
        throw new Error('forced rollback with competing commit');
      },
    },
  };
  const rbService = new JobsService(...[
    { $transaction: async <T>(fn: (db: typeof txRb) => Promise<T>) => fn(txRb) },
    { close: () => undefined },
    { clipsDir: dir },
  ] as unknown as ConstructorParameters<typeof JobsService>);
  await assert.rejects(rbService.bulkDelete('owner', ['rb-job']), /forced rollback with competing commit/);
  assert.deepEqual(await readdir(rbDir), [], 'rollback cleanup must unlink staged MP4 when competing delete already committed');
  assert.ok(!(await readdir(dir)).includes('.bulk-delete-pending.json'));
});
