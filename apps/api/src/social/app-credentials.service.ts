import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { SocialPlatform } from '@clipper/shared';
import { AppConfig } from '../config/app-config.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  applySocialAppPatch,
  EMPTY_SOCIAL_APPS,
  maskSecret,
  resolveSocialApps,
  socialAppsFromUnknown,
  type ResolvedSocialApps,
  type StoredSocialApps,
} from './app-credentials';
import { socialCallbackUrl } from './oauth';
import { decryptSocialToken, encryptSocialToken } from './token-crypto';

export interface SocialAppCredentialView {
  clientId?: string;
  clientKey?: string;
  configId?: string;
  secretConfigured: boolean;
  secretHint: string | null;
  saved: boolean;
  redirectUri: string;
}

@Injectable()
export class SocialAppCredentialsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  async resolve(userId: string): Promise<ResolvedSocialApps> {
    const saved = await this.read(userId);
    return resolveSocialApps(saved, {
      googleClientId: this.config.googleClientId,
      googleClientSecret: this.config.googleClientSecret,
      instagramClientId: this.config.instagramClientId,
      instagramClientSecret: this.config.instagramClientSecret,
      instagramConfigId: this.config.instagramConfigId,
      tiktokClientKey: this.config.tiktokClientKey,
      tiktokClientSecret: this.config.tiktokClientSecret,
    });
  }

  async view(userId: string): Promise<Record<SocialPlatform, SocialAppCredentialView>> {
    const saved = await this.read(userId);
    const resolved = resolveSocialApps(saved, {}, { allowEnvFallback: false });
    return {
      youtube: this.providerView('youtube', saved.youtubeClientId, saved.youtubeClientSecret, resolved.youtube),
      instagram: {
        ...this.providerView(
          'instagram',
          saved.instagramClientId,
          saved.instagramClientSecret,
          resolved.instagram,
        ),
        configId: saved.instagramConfigId,
      },
      tiktok: {
        clientKey: saved.tiktokClientKey,
        secretConfigured: Boolean(saved.tiktokClientSecret),
        secretHint: maskSecret(saved.tiktokClientSecret),
        saved: Boolean(resolved.tiktok),
        redirectUri: socialCallbackUrl(this.config.publicWebUrl, 'tiktok'),
      },
    };
  }

  async save(userId: string, body: unknown): Promise<Record<SocialPlatform, SocialAppCredentialView>> {
    let patch;
    try {
      patch = socialAppsFromUnknown(body);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Invalid credentials.');
    }
    const row = await this.prisma.socialAppCredential.findUnique({ where: { userId } });
    const current = this.decode(row);
    let next: StoredSocialApps;
    try {
      next = applySocialAppPatch(current, patch);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Invalid credentials.');
    }
    const key = this.config.socialTokenKey;
    const youtubeSecret = this.storeSecret(
      next.youtubeClientSecret,
      current.youtubeClientSecret,
      row?.youtubeClientSecretEnc ?? '',
      Boolean(patch.youtube?.clear),
      key,
    );
    const instagramSecret = this.storeSecret(
      next.instagramClientSecret,
      current.instagramClientSecret,
      row?.instagramClientSecretEnc ?? '',
      Boolean(patch.instagram?.clear),
      key,
    );
    const tiktokSecret = this.storeSecret(
      next.tiktokClientSecret,
      current.tiktokClientSecret,
      row?.tiktokClientSecretEnc ?? '',
      Boolean(patch.tiktok?.clear),
      key,
    );
    await this.prisma.socialAppCredential.upsert({
      where: { userId },
      create: {
        userId,
        youtubeClientId: next.youtubeClientId,
        youtubeClientSecretEnc: youtubeSecret,
        instagramClientId: next.instagramClientId,
        instagramClientSecretEnc: instagramSecret,
        instagramConfigId: next.instagramConfigId,
        tiktokClientKey: next.tiktokClientKey,
        tiktokClientSecretEnc: tiktokSecret,
      },
      update: {
        youtubeClientId: next.youtubeClientId,
        youtubeClientSecretEnc: youtubeSecret,
        instagramClientId: next.instagramClientId,
        instagramClientSecretEnc: instagramSecret,
        instagramConfigId: next.instagramConfigId,
        tiktokClientKey: next.tiktokClientKey,
        tiktokClientSecretEnc: tiktokSecret,
      },
    });
    return this.view(userId);
  }

  private providerView(
    platform: SocialPlatform,
    clientId: string,
    secret: string,
    resolved: { clientId: string } | undefined,
  ): SocialAppCredentialView {
    return {
      clientId,
      secretConfigured: Boolean(secret),
      secretHint: maskSecret(secret),
      saved: Boolean(resolved),
      redirectUri: socialCallbackUrl(this.config.publicWebUrl, platform),
    };
  }

  private async read(userId: string): Promise<StoredSocialApps> {
    return this.decode(await this.prisma.socialAppCredential.findUnique({ where: { userId } }));
  }

  private decode(row: {
    youtubeClientId: string;
    youtubeClientSecretEnc: string;
    instagramClientId: string;
    instagramClientSecretEnc: string;
    instagramConfigId: string;
    tiktokClientKey: string;
    tiktokClientSecretEnc: string;
  } | null): StoredSocialApps {
    if (!row) return { ...EMPTY_SOCIAL_APPS };
    const key = this.config.socialTokenKey;
    return {
      youtubeClientId: row.youtubeClientId,
      youtubeClientSecret: open(row.youtubeClientSecretEnc, key),
      instagramClientId: row.instagramClientId,
      instagramClientSecret: open(row.instagramClientSecretEnc, key),
      instagramConfigId: row.instagramConfigId,
      tiktokClientKey: row.tiktokClientKey,
      tiktokClientSecret: open(row.tiktokClientSecretEnc, key),
    };
  }

  private storeSecret(
    next: string,
    previous: string,
    previousEnc: string,
    cleared: boolean,
    key: string | undefined,
  ): string {
    if (cleared || !next) return cleared ? '' : previousEnc;
    if (next === previous && previousEnc) return previousEnc;
    if (!key) {
      throw new ServiceUnavailableException(
        'SOCIAL_TOKEN_KEY is not configured, so secrets cannot be stored.',
      );
    }
    return encryptSocialToken(next, key);
  }
}

function seal(secret: string, key: string | undefined): string {
  if (!secret) return '';
  if (!key) return '';
  return encryptSocialToken(secret, key);
}

function open(encoded: string, key: string | undefined): string {
  if (!encoded || !key) return '';
  try {
    return decryptSocialToken(encoded, key);
  } catch {
    return '';
  }
}
