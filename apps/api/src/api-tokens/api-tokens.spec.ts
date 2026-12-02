/**
 * Kontrak token API `dc_…`: format/hash, AuthGuard (valid, dicabut, kedaluwarsa, lastUsedAt),
 * dan controller yang hanya menerima sesi login.
 * Jalankan dari apps/api: node --experimental-strip-types src/api-tokens/api-tokens.spec.ts
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { loadSource } from '../testing/load-source.ts';
import { generateApiToken, generateSessionToken, hashToken, isApiTokenFormat } from '../auth/crypto.ts';

const resolve = createRequire(import.meta.url).resolve;
const { AuthGuard, API_TOKEN_TOUCH_INTERVAL_MS } = loadSource<typeof import('../auth/auth.guard')>(
  resolve('../auth/auth.guard.ts'),
);
const { ApiTokensController } = loadSource<typeof import('./api-tokens.controller')>(
  resolve('./api-tokens.controller.ts'),
);
const { ApiTokensService } = loadSource<typeof import('./api-tokens.service')>(
  resolve('./api-tokens.service.ts'),
);

const user = {
  id: 'u1',
  email: 'a@b.c',
  name: 'A',
  role: 'member',
  authProvider: 'password',
  avatarUrl: null,
  lastSeenAt: new Date(),
};

test('generateApiToken: dc_ + 32 byte base64url, hash SHA-256, prefix 8 karakter', () => {
  const { token, tokenHash, prefix } = generateApiToken();
  assert.match(token, /^dc_[A-Za-z0-9_-]{43}$/);
  assert.equal(tokenHash, hashToken(token));
  assert.match(tokenHash, /^[0-9a-f]{64}$/);
  assert.equal(prefix, token.slice(0, 8));
  assert.ok(prefix.startsWith('dc_'));
  assert.notEqual(generateApiToken().token, token);
  assert.equal(isApiTokenFormat(token), true);
  assert.equal(isApiTokenFormat(generateSessionToken()), false);
  assert.equal(isApiTokenFormat('dc_short'), false);
});

function makeGuard(row: unknown, session: unknown = null) {
  const updates: unknown[] = [];
  const prisma = {
    apiToken: {
      findUnique: async () => row,
      update: async (args: unknown) => {
        updates.push(args);
        return row;
      },
    },
    session: { findUnique: async () => session },
  };
  const reflector = { getAllAndOverride: () => false };
  const guard = new AuthGuard(reflector as never, prisma as never);
  return { guard, updates };
}

function ctx(token: string) {
  const request: Record<string, unknown> = { headers: { authorization: `Bearer ${token}` } };
  const context = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => request }),
  };
  return { request, context: context as never };
}

const flush = () => new Promise((r) => setImmediate(r));

test('AuthGuard menerima token API valid, menempel user + authKind, update lastUsedAt', async () => {
  const { token } = generateApiToken();
  const { guard, updates } = makeGuard({
    id: 't1', revokedAt: null, expiresAt: new Date(Date.now() + 60_000), lastUsedAt: null, user,
  });
  const { request, context } = ctx(token);
  assert.equal(await guard.canActivate(context), true);
  assert.equal(request.authKind, 'api_token');
  assert.equal((request.user as { id: string }).id, 'u1');
  assert.equal('lastSeenAt' in (request.user as object), false);
  await flush();
  assert.equal(updates.length, 1);
});

test('AuthGuard: lastUsedAt tidak ditulis ulang dalam satu menit', async () => {
  const { token } = generateApiToken();
  const { guard, updates } = makeGuard({
    id: 't1', revokedAt: null, expiresAt: null,
    lastUsedAt: new Date(Date.now() - API_TOKEN_TOUCH_INTERVAL_MS / 2), user,
  });
  assert.equal(await guard.canActivate(ctx(token).context), true);
  await flush();
  assert.equal(updates.length, 0);
});

test('AuthGuard menolak token API dicabut atau kedaluwarsa (401)', async () => {
  const { token } = generateApiToken();
  for (const row of [
    { id: 't', revokedAt: new Date(), expiresAt: null, lastUsedAt: null, user },
    { id: 't', revokedAt: null, expiresAt: new Date(Date.now() - 1000), lastUsedAt: null, user },
  ]) {
    const { guard } = makeGuard(row);
    await assert.rejects(guard.canActivate(ctx(token).context), UnauthorizedException);
  }
});

test('AuthGuard: token berformat dc_ tanpa baris ApiToken jatuh ke cek sesi', async () => {
  const { token } = generateApiToken();
  const { guard } = makeGuard(null, { expiresAt: new Date(Date.now() + 60_000), user });
  const { request, context } = ctx(token);
  assert.equal(await guard.canActivate(context), true);
  assert.equal(request.authKind, 'session');

  const { guard: none } = makeGuard(null, null);
  await assert.rejects(none.canActivate(ctx(token).context), UnauthorizedException);
});

test('ApiTokensController menolak request yang diautentikasi token API (403)', async () => {
  const calls: string[] = [];
  const service = {
    list: async () => (calls.push('list'), []),
    create: async () => (calls.push('create'), {}),
    revoke: async () => void calls.push('revoke'),
  };
  const controller = new ApiTokensController(service as never);
  const viaToken = { authKind: 'api_token' } as never;
  assert.throws(() => controller.list(viaToken, user as never), ForbiddenException);
  assert.throws(() => controller.create(viaToken, { name: 'x' } as never, user as never), ForbiddenException);
  await assert.rejects(controller.revoke(viaToken, 'id', user as never), ForbiddenException);
  assert.deepEqual(calls, []);

  const viaSession = { authKind: 'session' } as never;
  await controller.list(viaSession, user as never);
  await controller.create(viaSession, { name: 'x' } as never, user as never);
  await controller.revoke(viaSession, 'id', user as never);
  assert.deepEqual(calls, ['list', 'create', 'revoke']);
});

test('ApiTokensService.create: tolak demo, batasi 20 aktif, simpan hash saja', async () => {
  const created: Record<string, unknown>[] = [];
  let active = 0;
  const prisma = {
    apiToken: {
      count: async () => active,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return { id: 'n', name: data.name, prefix: data.prefix, lastUsedAt: null, expiresAt: data.expiresAt, createdAt: new Date() };
      },
    },
  };
  const demo = {
    assertApiTokenAllowed: (role: string) => {
      if (role === 'demo') throw new ForbiddenException('demo');
    },
  };
  const service = new ApiTokensService(prisma as never, demo as never);

  await assert.rejects(service.create({ ...user, role: 'demo' } as never, { name: 'x' }), ForbiddenException);

  const result = await service.create(user as never, { name: 'bot', expiresInDays: 30 });
  assert.match(result.token, /^dc_/);
  assert.equal(created[0].tokenHash, hashToken(result.token));
  assert.equal('token' in created[0], false);
  assert.ok(result.expiresAt);
  const days = (Date.parse(result.expiresAt!) - Date.now()) / 86_400_000;
  assert.ok(days > 29.9 && days <= 30);

  const forever = await service.create(user as never, { name: 'bot' });
  assert.equal(forever.expiresAt, null);

  active = 20;
  await assert.rejects(service.create(user as never, { name: 'x' }), /Maksimal 20/);
});
