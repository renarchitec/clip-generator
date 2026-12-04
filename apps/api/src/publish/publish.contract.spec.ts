/**
 * Kontrak publikasi YouTube: rute, antrean `publish`, migrasi, dan tipe shared.
 * Jalankan dari apps/api: node --experimental-strip-types src/publish/publish.contract.spec.ts
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { loadSource } from '../testing/load-source.ts';

const root = join(process.cwd(), '../..');
const read = (path: string) => readFile(join(root, path), 'utf8');

test('rute publish owner-scoped terdaftar', async () => {
  const controller = await read('apps/api/src/publish/publish.controller.ts');
  assert.match(controller, /@Post\('clips\/:id\/publish'\)/);
  assert.match(controller, /@Get\('clips\/:id\/publications'\)/);
  assert.match(controller, /@Post\('publications\/:id\/retry'\)/);
  assert.match(controller, /@Post\('publications\/:id\/cancel'\)\s*@HttpCode\(200\)/);
  assert.match(controller, /@Post\('jobs\/:id\/schedule-publish'\)\s*@HttpCode\(201\)/);
  assert.match(controller, /@CurrentUser\(\) user: (?:\{ id: string \}|AuthUser)/);
  const service = await read('apps/api/src/publish/publish.service.ts');
  assert.match(service, /job: \{ userId \}/);
  assert.match(service, /platform_unavailable/);
  assert.match(service, /ConflictException\('publication_in_progress'\)/);
});

test('publication summaries validate the batch and return the latest statuses for owned clips', async (t) => {
  const resolve = createRequire(import.meta.url).resolve;
  const { PublishController } = loadSource<typeof import('./publish.controller')>(resolve('./publish.controller.ts'));
  const { PublishService } = loadSource<typeof import('./publish.service')>(resolve('./publish.service.ts'));
  const { AuthGuard } = loadSource<typeof import('../auth/auth.guard')>(resolve('../auth/auth.guard.ts'));
  const { hashToken } = loadSource<typeof import('../auth/crypto')>(resolve('../auth/crypto.ts'));
  let lookups = 0;
  const prisma = {
    session: { findUnique: async ({ where }: { where: { tokenHash: string } }) => {
      const role = where.tokenHash === hashToken('demo-token') ? 'demo' : 'member';
      return { expiresAt: new Date(Date.now() + 60_000), user: { id: 'owner', role } };
    } },
    clip: { findMany: async ({ where, select }: { where: unknown; select: unknown }) => {
      lookups++;
      assert.deepEqual(where, { id: { in: ['owned', 'foreign', 'deleted'] }, deletedAt: null, job: { userId: 'owner' } });
      const { CLIP_PUBLICATION_SELECT } = loadSource<typeof import('../clips/clip-publications')>(resolve('../clips/clip-publications.ts'));
      assert.deepEqual(select, { id: true, publications: CLIP_PUBLICATION_SELECT });
      return [{ id: 'owned', publications: [
        { socialAccountId: 'channel', platform: 'youtube', status: 'published', viewCount: 42 },
        { socialAccountId: 'channel', platform: 'youtube', status: 'failed' },
      ] }];
    } },
  };
  const [, metrics, demo] = Reflect.getMetadata('design:paramtypes', PublishController);
  class SummariesTestModule {}
  Module({
    controllers: [PublishController],
    providers: [
      { provide: PublishService, useValue: new PublishService(prisma as never, {} as never, {} as never) },
      { provide: metrics, useValue: {} },
      { provide: demo, useValue: {} },
    ],
  })(SummariesTestModule);
  const app = await NestFactory.create(SummariesTestModule, { logger: false, abortOnError: false });
  t.after(() => app.close());
  app.setGlobalPrefix('api');
  app.useGlobalGuards(new AuthGuard(new Reflector(), prisma as never));
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  const url = `${await app.getUrl()}/api/publications/summaries`;
  const post = (body: object, token = 'member-token') => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  });

  assert.equal((await post({ clipIds: [] }, '')).status, 401);
  for (const body of [{}, { clipIds: [1] }, { clipIds: Array(51).fill('owned') }]) {
    assert.equal((await post(body)).status, 400);
  }
  assert.deepEqual(await (await post({ clipIds: [] })).json(), {});
  assert.deepEqual(await (await post({ clipIds: ['owned'] }, 'demo-token')).json(), {});
  const response = await post({ clipIds: ['owned', 'foreign', 'owned', 'deleted'] });
  assert.equal(response.status, 200);
  const summaries = await response.json();
  assert.deepEqual(Object.keys(summaries), ['owned']);
  assert.deepEqual(summaries.owned.map(({ status, viewCount }: { status: string; viewCount: number }) => ({ status, viewCount })), [
    { status: 'published', viewCount: 42 },
  ]);
  assert.equal(lookups, 1);
});

test('antrean publish sama di API dan shared; processor concurrency 2', async () => {
  const constants = await read('apps/api/src/queue/queue.constants.ts');
  const shared = await read('packages/shared/src/index.ts');
  assert.match(constants, /PUBLISH_QUEUE_NAME = 'publish'/);
  assert.match(shared, /PUBLISH_QUEUE_NAME = 'publish'/);
  assert.match(shared, /export interface PublicationResponse/);
  const processor = await read('apps/api/src/publish/publish.processor.ts');
  assert.match(processor, /@Processor\(PUBLISH_QUEUE_NAME, \{ concurrency: 2 \}\)/);
  const app = await read('apps/api/src/app.module.ts');
  assert.match(app, /PublishModule/);
});

test('migrasi mempertahankan publikasi saat akun sosial diputus', async () => {
  const schema = await read('apps/api/prisma/schema.prisma');
  assert.match(schema, /socialAccountId\s+String\?/);
  assert.match(schema, /socialAccount\s+SocialAccount\?\s+@relation\(fields: \[socialAccountId\], references: \[id\], onDelete: SetNull\)/);
  const migration = await read(
    'apps/api/prisma/migrations/20260204000000_publication_preserve_on_disconnect/migration.sql',
  );
  assert.match(migration, /SET "accountName" = sa\."displayName", "accountExternalId" = sa\."externalId"/);
  assert.match(migration, /ALTER COLUMN "socialAccountId" DROP NOT NULL/);
  assert.match(migration, /ON DELETE SET NULL ON UPDATE CASCADE/);
  const shared = await read('packages/shared/src/index.ts');
  assert.match(shared, /interface PublicationResponse\s*\{[^}]*accountId: string \| null;/);
});

test('migrasi menambah caption per platform dan jadwal publikasi', async () => {
  const migration = await read(
    'apps/api/prisma/migrations/20260205000000_platform_captions_scheduled_publish/migration.sql',
  );
  assert.match(migration, /ALTER TYPE "PublicationStatus" ADD VALUE IF NOT EXISTS 'scheduled'/);
  assert.match(migration, /ALTER TYPE "PublicationStatus" ADD VALUE IF NOT EXISTS 'cancelled'/);
  assert.match(migration, /ALTER TABLE "clips"\s+ADD COLUMN "platformCaptions" JSONB/);
  assert.match(migration, /ALTER TABLE "publications"\s+ADD COLUMN "scheduledAt" TIMESTAMP\(3\)/);
  assert.match(migration, /CREATE INDEX "publications_scheduledAt_idx" ON "publications"\("scheduledAt"\)/);
});

test('migrasi menambah kolom YouTube pada publications', async () => {
  const migration = await read(
    'apps/api/prisma/migrations/20260123000000_publication_youtube_fields/migration.sql',
  );
  for (const column of ['"title"', '"madeForKids"', '"progress"', '"publishedAt"']) {
    assert.ok(migration.includes(column), `kolom ${column} belum ada`);
  }
  const pkg = JSON.parse(await read('apps/api/package.json'));
  assert.ok(pkg.scripts.test.includes('publish-helpers.spec.ts'));
});
