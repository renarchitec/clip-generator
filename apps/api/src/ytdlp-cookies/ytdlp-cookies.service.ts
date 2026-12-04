import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AppConfig } from '../config/app-config.service';
import { PrismaService } from '../prisma/prisma.service';
import { encryptSocialToken } from '../social/token-crypto';

export const YTDLP_COOKIES_MAX_BYTES = 256 * 1024;

@Injectable()
export class YtdlpCookiesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  /** Spread into a queue payload; adds nothing when the user has no cookies. */
  async payload(userId: string): Promise<{ ytdlpCookiesEnc?: string }> {
    const enc = await this.encrypted(userId);
    return enc ? { ytdlpCookiesEnc: enc } : {};
  }

  async status(userId: string): Promise<{ saved: boolean }> {
    return { saved: Boolean(await this.encrypted(userId)) };
  }

  /** Ciphertext for the worker bridge; undefined when the user has none. */
  async encrypted(userId: string): Promise<string | undefined> {
    const row = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { ytdlpCookiesEnc: true },
    });
    return row?.ytdlpCookiesEnc || undefined;
  }

  async save(userId: string, body: unknown): Promise<{ saved: boolean }> {
    const text =
      typeof (body as { cookies?: unknown })?.cookies === 'string'
        ? (body as { cookies: string }).cookies.trim()
        : '';
    if (
      !text ||
      Buffer.byteLength(text) > YTDLP_COOKIES_MAX_BYTES ||
      text.includes('\0') ||
      !/^[^\t\n]+(\t[^\t\n]*){6}$/m.test(text)
    ) {
      throw new BadRequestException('Invalid cookies.txt (Netscape format).');
    }
    const key = this.config.socialTokenKey;
    if (!key) {
      throw new ServiceUnavailableException(
        'SOCIAL_TOKEN_KEY is not configured, so cookies cannot be stored.',
      );
    }
    await this.prisma.user.update({
      where: { id: userId },
      data: { ytdlpCookiesEnc: encryptSocialToken(`${text}\n`, key) },
    });
    return { saved: true };
  }

  async clear(userId: string): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: { ytdlpCookiesEnc: null },
    });
  }
}
