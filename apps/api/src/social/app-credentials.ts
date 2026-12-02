/**
 * Kredensial aplikasi developer per pengguna.
 * Rahasia tidak pernah keluar dari fungsi ini dalam bentuk utuh.
 */

export interface StoredSocialApps {
  youtubeClientId: string;
  youtubeClientSecret: string;
  instagramClientId: string;
  instagramClientSecret: string;
  instagramConfigId: string;
  tiktokClientKey: string;
  tiktokClientSecret: string;
}

export interface EnvSocialApps {
  googleClientId?: string;
  googleClientSecret?: string;
  instagramClientId?: string;
  instagramClientSecret?: string;
  instagramConfigId?: string;
  tiktokClientKey?: string;
  tiktokClientSecret?: string;
}

export interface YoutubeAppCredentials {
  clientId: string;
  clientSecret: string;
}

export interface InstagramAppCredentials {
  clientId: string;
  clientSecret: string;
  configId: string;
}

export interface TiktokAppCredentials {
  clientKey: string;
  clientSecret: string;
}

export interface ResolvedSocialApps {
  youtube?: YoutubeAppCredentials;
  instagram?: InstagramAppCredentials;
  tiktok?: TiktokAppCredentials;
}

export interface SocialAppFieldPatch {
  clear?: boolean;
  clientId?: string;
  clientSecret?: string;
  configId?: string;
  clientKey?: string;
}

export interface SocialAppPatch {
  youtube?: SocialAppFieldPatch;
  instagram?: SocialAppFieldPatch;
  tiktok?: SocialAppFieldPatch;
}

export const EMPTY_SOCIAL_APPS: StoredSocialApps = {
  youtubeClientId: '',
  youtubeClientSecret: '',
  instagramClientId: '',
  instagramClientSecret: '',
  instagramConfigId: '',
  tiktokClientKey: '',
  tiktokClientSecret: '',
};

const MAX_FIELD = 512;

export function maskSecret(secret: string): string | null {
  const value = secret.trim();
  if (!value) return null;
  if (value.length <= 4) return '••••';
  return `••••${value.slice(-4)}`;
}

function clean(value: string | null | undefined): string {
  return value?.trim() ?? '';
}

/** Settings menang bila field wajibnya lengkap. Instagram wajib menyertakan config id. */
export function resolveSocialApps(
  saved: StoredSocialApps | null | undefined,
  env: EnvSocialApps,
  options?: { allowEnvFallback?: boolean },
): ResolvedSocialApps {
  const allowEnv = options?.allowEnvFallback !== false;
  const stored = saved ?? EMPTY_SOCIAL_APPS;
  const youtubeSaved = pair(stored.youtubeClientId, stored.youtubeClientSecret);
  const youtubeEnv = allowEnv
    ? pair(env.googleClientId, env.googleClientSecret)
    : undefined;
  const instagramSaved = triple(
    stored.instagramClientId,
    stored.instagramClientSecret,
    stored.instagramConfigId,
  );
  const instagramEnvId = clean(env.instagramClientId);
  const instagramEnvSecret = clean(env.instagramClientSecret);
  const instagramEnv =
    allowEnv && instagramEnvId && instagramEnvSecret
      ? {
          clientId: instagramEnvId,
          clientSecret: instagramEnvSecret,
          configId: clean(env.instagramConfigId),
        }
      : undefined;
  const tiktokSavedKey = clean(stored.tiktokClientKey);
  const tiktokSavedSecret = clean(stored.tiktokClientSecret);
  const tiktokSaved =
    tiktokSavedKey && tiktokSavedSecret
      ? { clientKey: tiktokSavedKey, clientSecret: tiktokSavedSecret }
      : undefined;
  const tiktokEnvKey = clean(env.tiktokClientKey);
  const tiktokEnvSecret = clean(env.tiktokClientSecret);
  const tiktokEnv =
    allowEnv && tiktokEnvKey && tiktokEnvSecret
      ? { clientKey: tiktokEnvKey, clientSecret: tiktokEnvSecret }
      : undefined;

  return {
    youtube: youtubeSaved ?? youtubeEnv,
    instagram: instagramSaved ?? instagramEnv,
    tiktok: tiktokSaved ?? tiktokEnv,
  };
}

function pair(
  id: string | undefined,
  secret: string | undefined,
): { clientId: string; clientSecret: string } | undefined {
  const clientId = clean(id);
  const clientSecret = clean(secret);
  if (!clientId || !clientSecret) return undefined;
  return { clientId, clientSecret };
}

function triple(
  id: string | undefined,
  secret: string | undefined,
  configId: string | undefined,
): InstagramAppCredentials | undefined {
  const clientId = clean(id);
  const clientSecret = clean(secret);
  const config = clean(configId);
  if (!clientId || !clientSecret || !config) return undefined;
  return { clientId, clientSecret, configId: config };
}

export function applySocialAppPatch(
  current: StoredSocialApps,
  patch: SocialAppPatch,
): StoredSocialApps {
  const next = { ...current };
  if (patch.youtube) {
    applyProvider(next, 'youtube', patch.youtube);
  }
  if (patch.instagram) {
    applyProvider(next, 'instagram', patch.instagram);
  }
  if (patch.tiktok) {
    applyProvider(next, 'tiktok', patch.tiktok);
  }
  return next;
}

function applyProvider(
  target: StoredSocialApps,
  platform: 'youtube' | 'instagram' | 'tiktok',
  patch: SocialAppFieldPatch,
): void {
  if (patch.clear) {
    if (platform === 'youtube') {
      target.youtubeClientId = '';
      target.youtubeClientSecret = '';
    } else if (platform === 'instagram') {
      target.instagramClientId = '';
      target.instagramClientSecret = '';
      target.instagramConfigId = '';
    } else {
      target.tiktokClientKey = '';
      target.tiktokClientSecret = '';
    }
    return;
  }
  if (platform === 'youtube') {
    if (patch.clientId !== undefined) target.youtubeClientId = field(patch.clientId, 'YouTube client ID');
    if (filled(patch.clientSecret)) {
      target.youtubeClientSecret = field(patch.clientSecret, 'YouTube client secret');
    }
    return;
  }
  if (platform === 'instagram') {
    if (patch.clientId !== undefined) target.instagramClientId = field(patch.clientId, 'Instagram client ID');
    if (patch.configId !== undefined) target.instagramConfigId = field(patch.configId, 'Instagram config ID');
    if (filled(patch.clientSecret)) {
      target.instagramClientSecret = field(patch.clientSecret, 'Instagram client secret');
    }
    return;
  }
  if (patch.clientKey !== undefined) target.tiktokClientKey = field(patch.clientKey, 'TikTok client key');
  if (filled(patch.clientSecret)) {
    target.tiktokClientSecret = field(patch.clientSecret, 'TikTok client secret');
  }
}

function filled(value: string | undefined): boolean {
  return Boolean(value?.trim());
}

function field(value: string | undefined, label: string): string {
  const trimmed = clean(value);
  if (trimmed.length > MAX_FIELD) {
    throw new Error(`${label} is too long.`);
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error(`${label} contains invalid characters.`);
  }
  return trimmed;
}

export function socialAppsFromUnknown(body: unknown): SocialAppPatch {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Request body must be an object.');
  }
  const record = body as Record<string, unknown>;
  const patch: SocialAppPatch = {};
  for (const platform of ['youtube', 'instagram', 'tiktok'] as const) {
    if (!(platform in record)) continue;
    patch[platform] = providerPatch(record[platform], platform);
  }
  if (!patch.youtube && !patch.instagram && !patch.tiktok) {
    throw new Error('Choose a platform to update.');
  }
  return patch;
}

function providerPatch(value: unknown, platform: string): SocialAppFieldPatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${platform} must be an object.`);
  }
  const record = value as Record<string, unknown>;
  const patch: SocialAppFieldPatch = {};
  if ('clear' in record) {
    if (record.clear !== true) throw new Error(`${platform} clear must be true.`);
    patch.clear = true;
    return patch;
  }
  for (const key of ['clientId', 'clientSecret', 'configId', 'clientKey'] as const) {
    if (!(key in record) || record[key] === undefined || record[key] === null) continue;
    if (typeof record[key] !== 'string') throw new Error(`${platform} ${key} must be a string.`);
    patch[key] = record[key];
  }
  return patch;
}
