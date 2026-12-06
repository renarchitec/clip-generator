/**
 * Self-check state OAuth, PKCE, dan URL redirect YouTube.
 * Jalankan dari apps/api: node --experimental-strip-types src/social/oauth.spec.ts
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { loadSource } from '../testing/load-source.ts';
import {
  applySocialAppPatch,
  EMPTY_SOCIAL_APPS,
  maskSecret,
  resolveSocialApps,
} from './app-credentials.ts';
import {
  buildSettingsRedirect,
  buildTiktokAuthorizationUrl,
  buildYoutubeAuthorizationUrl,
  createOAuthState,
  createPkceChallenge,
  socialCallbackUrl,
  socialOAuthStateKey,
  TIKTOK_SCOPES,
  type OAuthStatePayload,
  YOUTUBE_SCOPES,
  youtubeCallbackUrl,
} from './oauth.ts';

const resolve = createRequire(import.meta.url).resolve;
const { SocialController } = loadSource<typeof import('./social.controller')>(resolve('./social.controller.ts'));
const { SocialService } = loadSource<typeof import('./social.service')>(resolve('./social.service.ts'));
const { AuthGuard } = loadSource<typeof import('../auth/auth.guard')>(resolve('../auth/auth.guard.ts'));
const workspaceId = '331be617-86be-4dfa-9eab-75220c41bf52';
const foreignId = 'a16ebf51-92f7-4461-82a7-45e3e8505208';

test('social account routes filter exact workspaces and allow owners to assign or unassign', async (t) => {
  const account = {
    id: 'account', userId: 'owner', workspaceId, platform: 'youtube', displayName: 'Channel',
    avatarUrl: null, createdAt: new Date(), expiresAt: null, accessTokenEnc: 'encrypted',
  };
  const rows = [account, { ...account, id: 'unassigned', workspaceId: null },
    { ...account, id: 'foreign', userId: 'other' }];
  const prisma = {
    session: { findUnique: async () => ({ expiresAt: new Date(Date.now() + 60_000), user: { id: 'owner', role: 'member' } }) },
    workspace: { findUnique: async ({ where }) => where.id === workspaceId && where.userId === 'owner' ? { id: workspaceId } : null },
    socialAccount: {
      findMany: async ({ where }) => rows.filter((row) =>
        row.userId === where.userId && (where.workspaceId === undefined || row.workspaceId === where.workspaceId)),
      findUnique: async ({ where }) => rows.find((row) => row.id === where.id && row.userId === where.userId),
      update: async ({ where, data }) => Object.assign(rows.find((row) => row.id === where.id && row.userId === where.userId)!, data),
    },
  };
  const [, credentials, config, demo] = Reflect.getMetadata('design:paramtypes', SocialController);
  const social = new SocialService(prisma as never, {} as never, { platform: 'youtube' } as never,
    { platform: 'tiktok' } as never, { platform: 'instagram' } as never, {} as never, {} as never);
  class SocialTestModule {}
  Module({
    controllers: [SocialController],
    providers: [
      { provide: SocialService, useValue: social },
      { provide: credentials, useValue: {} },
      { provide: config, useValue: {} },
      { provide: demo, useValue: { assertPublishOrSocialAllowed() {} } },
    ],
  })(SocialTestModule);
  const app = await NestFactory.create(SocialTestModule, { logger: false, abortOnError: false });
  t.after(() => app.close());
  app.useGlobalGuards(new AuthGuard(new Reflector(), prisma as never));
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  const url = `${await app.getUrl()}/social`;
  const headers = { authorization: 'Bearer token' };
  const get = (path: string) => fetch(`${url}${path}`, { headers });
  const patch = (id: string, body: object) => fetch(`${url}/accounts/${id}/workspace`, {
    method: 'PATCH',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.deepEqual((await (await get('/accounts')).json()).map(({ id, workspaceId }) => [id, workspaceId]), [
    ['account', workspaceId], ['unassigned', null],
  ]);
  const matched = await (await get(`/accounts?workspaceId=${workspaceId}`)).json();
  assert.deepEqual(matched.map(({ id, workspaceId }) => [id, workspaceId]), [['account', workspaceId]]);
  assert.equal('accessTokenEnc' in matched[0], false);
  assert.deepEqual(await (await get(`/accounts?workspaceId=${foreignId}`)).json(), []);
  assert.equal((await get('/accounts?workspaceId=uncategorized')).status, 400);
  for (const body of [{}, { workspaceId: 'uncategorized' }, { workspaceId: 123 }]) {
    assert.equal((await patch('account', body)).status, 400);
  }
  assert.equal((await patch('account', { workspaceId: foreignId })).status, 404);
  assert.equal((await patch('foreign', { workspaceId })).status, 404);
  assert.equal((await patch('missing', { workspaceId: null })).status, 404);
  assert.equal((await (await patch('account', { workspaceId: null })).json()).workspaceId, null);
  assert.deepEqual(await (await get(`/accounts?workspaceId=${workspaceId}`)).json(), []);
  assert.equal((await (await patch('unassigned', { workspaceId })).json()).workspaceId, workspaceId);
});

test('OAuth scopes pending workspace assignments to the user and preserves assigned reconnects', async () => {
  let account: { id: string; workspaceId: string | null } | undefined;
  const pending = new Map<string, OAuthStatePayload>();
  const workspace = { findUnique: async ({ where }) => where.id !== foreignId && where.userId === 'owner' ? { id: where.id } : null };
  const prisma = {
    workspace,
    $transaction: async (fn) => fn({
      workspace,
      socialAccount: {
        upsert: async ({ create, update }) => {
          assert.equal('workspaceId' in update, false);
          account ??= { id: 'account', workspaceId: create.workspaceId ?? null };
          return account;
        },
        updateMany: async ({ where, data }) => {
          assert.deepEqual(where, { id: 'account', workspaceId: null });
          if (account?.workspaceId === null) account.workspaceId = data.workspaceId;
        },
      },
      publication: { updateMany: async () => {} },
    }),
  };
  const social = new SocialService(
    prisma as never,
    { socialTokenKey: '01'.repeat(32), publicWebUrl: 'https://clipper.test' } as never,
    {
      platform: 'youtube', available: true,
      exchangeCode: async () => ({ accessToken: 'token' }),
      fetchAccount: async () => ({ externalId: 'channel', displayName: 'Channel' }),
    } as never,
    { platform: 'tiktok' } as never,
    { platform: 'instagram' } as never,
    {
      save: async ({ state, payload }) => pending.set(state, payload),
      consume: async (state: string) => {
        const payload = pending.get(state);
        pending.delete(state);
        return payload;
      },
    } as never,
    { resolve: async () => ({ youtube: { clientId: 'client', clientSecret: 'secret' } }) } as never,
  );
  const reconnect = async (id?: string) => {
    const url = new URL(await social.connectUrl('owner', 'youtube', id));
    const state = url.searchParams.get('state')!;
    assert.equal(pending.get(state)?.workspaceId, id);
    await social.completeCallback('owner', 'youtube', 'code', state);
  };
  await assert.rejects(social.connectUrl('owner', 'youtube', foreignId), { status: 404 });
  assert.equal(pending.size, 0);
  await reconnect(workspaceId);
  assert.equal(account?.workspaceId, workspaceId);
  await reconnect('1a214768-6316-4a55-9dac-980b2fd05b69');
  assert.equal(account?.workspaceId, workspaceId);
  account!.workspaceId = null;
  await reconnect(workspaceId);
  assert.equal(account?.workspaceId, workspaceId);
  await reconnect();
  assert.equal(account?.workspaceId, workspaceId);
});

test('state acak membawa user/platform/verifier dan key Redis ber-namespace', () => {
  const pending = createOAuthState('user-1', 'youtube');
  assert.match(pending.state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(pending.payload.codeVerifier, /^[A-Za-z0-9_-]{64}$/);
  assert.equal(pending.payload.userId, 'user-1');
  assert.equal(pending.payload.platform, 'youtube');
  assert.equal(socialOAuthStateKey(pending.state), `social:oauth:${pending.state}`);
  assert.notEqual(createOAuthState('user-1', 'youtube').state, pending.state);
});

test('PKCE memakai S256 sesuai contoh RFC 7636', () => {
  assert.equal(
    createPkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
    'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  );
});

test('authorization URL Google memuat scope, offline consent, state, dan PKCE', () => {
  const url = new URL(
    buildYoutubeAuthorizationUrl({
      clientId: 'client-id',
      redirectUri: 'https://clipper.test/api/social/youtube/callback',
      state: 'state-acak',
      codeChallenge: 'challenge-s256',
    }),
  );

  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('client_id'), 'client-id');
  assert.equal(
    url.searchParams.get('redirect_uri'),
    'https://clipper.test/api/social/youtube/callback',
  );
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), YOUTUBE_SCOPES.join(' '));
  assert.equal(url.searchParams.get('state'), 'state-acak');
  assert.equal(url.searchParams.get('code_challenge'), 'challenge-s256');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('include_granted_scopes'), 'true');
});

test('callback dan redirect settings dibangun tanpa slash ganda', () => {
  assert.equal(
    youtubeCallbackUrl('https://clipper.test/'),
    'https://clipper.test/api/social/youtube/callback',
  );

  const connected = new URL(
    buildSettingsRedirect('https://clipper.test/', { connected: 'youtube' }),
  );
  assert.equal(connected.origin + connected.pathname, 'https://clipper.test/settings');
  assert.equal(connected.searchParams.get('connected'), 'youtube');

  const failed = new URL(
    buildSettingsRedirect('https://clipper.test', {
      social_error: 'not_configured',
    }),
  );
  assert.equal(failed.searchParams.get('social_error'), 'not_configured');
});


test('authorization URL TikTok memakai scope comma-separated dan tanpa PKCE', () => {
  const url = new URL(
    buildTiktokAuthorizationUrl({
      clientKey: 'tt-key',
      redirectUri: 'https://clipper.test/api/social/tiktok/callback',
      state: 'state-acak',
    }),
  );
  assert.equal(url.origin + url.pathname, 'https://www.tiktok.com/v2/auth/authorize/');
  assert.equal(url.searchParams.get('client_key'), 'tt-key');
  assert.equal(url.searchParams.get('scope'), TIKTOK_SCOPES.join(','));
  assert.equal(
    url.searchParams.get('scope'),
    'user.info.basic,video.upload,video.publish',
  );
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(
    url.searchParams.get('redirect_uri'),
    'https://clipper.test/api/social/tiktok/callback',
  );
  assert.equal(url.searchParams.get('state'), 'state-acak');
  assert.equal(url.searchParams.get('code_challenge'), null);
  assert.equal(url.searchParams.get('code_challenge_method'), null);
  const displayApiUrl = new URL(buildTiktokAuthorizationUrl({
    clientKey: 'tt-key',
    redirectUri: 'https://clipper.test/api/social/tiktok/callback',
    state: 'state-acak',
    enableVideoList: true,
  }));
  assert.equal(displayApiUrl.searchParams.get('scope'), [...TIKTOK_SCOPES, 'video.list'].join(','));
  assert.equal(
    socialCallbackUrl('https://clipper.test/', 'tiktok'),
    'https://clipper.test/api/social/tiktok/callback',
  );
});

test('Settings lengkap mengalahkan env, dan rahasia tidak dikembalikan utuh', () => {
  const saved = {
    ...EMPTY_SOCIAL_APPS,
    youtubeClientId: 'yt-user',
    youtubeClientSecret: 'super-secret-value',
    instagramClientId: 'ig-only',
    tiktokClientKey: 'tt-user',
    tiktokClientSecret: 'tt-secret-value',
  };
  const resolved = resolveSocialApps(saved, {
    googleClientId: 'yt-env',
    googleClientSecret: 'env-secret',
    instagramClientId: 'ig-env',
    instagramClientSecret: 'ig-env-secret',
    instagramConfigId: 'cfg-env',
    tiktokClientKey: 'tt-env',
    tiktokClientSecret: 'tt-env-secret',
  });
  assert.equal(resolved.youtube?.clientId, 'yt-user');
  assert.equal(resolved.youtube?.clientSecret, 'super-secret-value');
  assert.equal(resolved.instagram?.clientId, 'ig-env');
  assert.equal(resolved.instagram?.configId, 'cfg-env');
  assert.equal(resolved.tiktok?.clientKey, 'tt-user');
  assert.equal(maskSecret('super-secret-value'), '••••alue');
  assert.notEqual(maskSecret('super-secret-value'), 'super-secret-value');

  const cleared = applySocialAppPatch(saved, { youtube: { clear: true } });
  assert.equal(cleared.youtubeClientId, '');
  assert.equal(cleared.youtubeClientSecret, '');
  assert.equal(cleared.tiktokClientKey, 'tt-user');
  const replaced = applySocialAppPatch(cleared, {
    youtube: { clientId: 'next', clientSecret: '' },
  });
  assert.equal(replaced.youtubeClientId, 'next');
  assert.equal(replaced.youtubeClientSecret, '');
});
