import { createHash, randomBytes } from 'node:crypto';
import type { SocialPlatform } from '@clipper/shared';

export const OAUTH_STATE_TTL_SECONDS = 600;
export const YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
] as const;

export const TIKTOK_SCOPES = [
  'user.info.basic',
  'video.upload',
  'video.publish',
] as const;

export const INSTAGRAM_SCOPES = [
  'instagram_business_basic',
  'instagram_business_content_publish',
  'instagram_business_manage_insights',
] as const;

/** Scope Instagram API with Unified Login (Facebook Login for Business). */
export const INSTAGRAM_UNIFIED_SCOPES = [
  'instagram_basic',
  'instagram_content_publish',
  'instagram_manage_insights',
] as const;

export interface OAuthStatePayload {
  userId: string;
  workspaceId?: string;
  platform: SocialPlatform;
  codeVerifier: string;
}

export interface PendingOAuthState {
  state: string;
  payload: OAuthStatePayload;
}

export function socialOAuthStateKey(state: string): string {
  return `social:oauth:${state}`;
}

export function createOAuthState(
  userId: string,
  platform: SocialPlatform,
  workspaceId?: string,
): PendingOAuthState {
  return {
    state: randomBytes(32).toString('base64url'),
    payload: {
      userId,
      ...(workspaceId !== undefined && { workspaceId }),
      platform,
      codeVerifier: randomBytes(48).toString('base64url'),
    },
  };
}

/** PKCE S256: base64url(SHA256(verifier ASCII)). */
export function createPkceChallenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

export function socialCallbackUrl(
  publicWebUrl: string,
  platform: SocialPlatform,
): string {
  return `${publicWebUrl.replace(/\/+$/, '')}/api/social/${platform}/callback`;
}

export function youtubeCallbackUrl(publicWebUrl: string): string {
  return socialCallbackUrl(publicWebUrl, 'youtube');
}

/** TikTok web: tanpa PKCE; scope dipisah koma. */
export function buildTiktokAuthorizationUrl(input: {
  clientKey: string;
  redirectUri: string;
  state: string;
  enableVideoList?: boolean;
}): string {
  const url = new URL('https://www.tiktok.com/v2/auth/authorize/');
  url.searchParams.set('client_key', input.clientKey);
  const scopes = input.enableVideoList ? [...TIKTOK_SCOPES, 'video.list'] : TIKTOK_SCOPES;
  url.searchParams.set('scope', scopes.join(','));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('state', input.state);
  // Selalu tampilkan layar izin supaya akun TikTok kedua bisa disambungkan.
  url.searchParams.set('disable_auto_auth', '1');
  return url.toString();
}

export function buildInstagramAuthorizationUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  configId?: string;
}): string {
  // Unified Login (Facebook Login for Business): config_id menentukan scope,
  // jadi URL tidak memuat `scope` sendiri.
  if (input.configId) {
    const url = new URL('https://www.facebook.com/dialog/oauth');
    url.searchParams.set('client_id', input.clientId);
    url.searchParams.set('config_id', input.configId);
    url.searchParams.set('display', 'popup');
    url.searchParams.set('override_default_response_type', 'true');
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', input.state);
    url.searchParams.set('prompt', 'login');
    return url.toString();
  }

  const url = new URL('https://www.instagram.com/oauth/authorize');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', INSTAGRAM_SCOPES.join(','));
  url.searchParams.set('state', input.state);
  return url.toString();
}

export function buildYoutubeAuthorizationUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', YOUTUBE_SCOPES.join(' '));
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('include_granted_scopes', 'true');
  return url.toString();
}

export function buildSettingsRedirect(
  publicWebUrl: string,
  params: Record<string, string>,
): string {
  const url = new URL(`${publicWebUrl.replace(/\/+$/, '')}/settings`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}
