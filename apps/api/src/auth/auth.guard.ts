import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { DemoService } from '../demo/demo.service';
import { PrismaService } from '../prisma/prisma.service';
import type { AuthUser } from './auth.types';
import { hashToken, isApiTokenFormat } from './crypto';
import { IS_PUBLIC_KEY } from './public.decorator';

export const SESSION_COOKIE = 'clipper_session';

/** `lastUsedAt` token API ditulis paling sering sekali per menit per token. */
export const API_TOKEN_TOUCH_INTERVAL_MS = 60 * 1000;

/** Ambil token dari `Authorization: Bearer` atau cookie sesi. */
export function extractToken(request: Request): string | null {
  const auth = request.headers.authorization;
  if (auth?.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    return token || null;
  }

  return parseCookie(request.headers.cookie, SESSION_COOKIE) ?? null;
}

export function parseCookie(
  header: string | undefined,
  name: string,
): string | undefined {
  if (!header) return undefined;

  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }

  return undefined;
}

export function extractClientIp(request: Request): string {
  const forwarded = request.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded[0]) {
    return forwarded[0].split(',')[0].trim();
  }
  return request.ip || request.socket?.remoteAddress || 'unknown';
}

/** Guard global: semua route butuh sesi valid kecuali yang ditandai @Public(). */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
    @Optional() private readonly demo?: DemoService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<Request>();
    const token = extractToken(request);
    if (!token) throw new UnauthorizedException();

    // Token sesi base64url bisa kebetulan diawali `dc_`; bila tidak ada baris ApiToken, lanjut ke cek sesi.
    if (isApiTokenFormat(token) && (await this.authenticateApiToken(request, token))) {
      return true;
    }

    const session = await this.prisma.session.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: true },
    });

    if (!session || session.expiresAt.getTime() <= Date.now()) {
      throw new UnauthorizedException();
    }

    request.user = toAuthUser(session.user);
    request.authKind = 'session';
    this.demo?.touchLastSeen(session.user.id, session.user.lastSeenAt);
    return true;
  }

  /** true = token API valid; false = bukan token API terdaftar; 401 = dicabut/kedaluwarsa. */
  private async authenticateApiToken(request: Request, token: string): Promise<boolean> {
    const apiToken = await this.prisma.apiToken.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: true },
    });
    if (!apiToken) return false;

    const now = Date.now();
    if (apiToken.revokedAt || (apiToken.expiresAt && apiToken.expiresAt.getTime() <= now)) {
      throw new UnauthorizedException();
    }

    request.user = toAuthUser(apiToken.user);
    request.authKind = 'api_token';
    if (!apiToken.lastUsedAt || now - apiToken.lastUsedAt.getTime() >= API_TOKEN_TOUCH_INTERVAL_MS) {
      void this.prisma.apiToken
        .update({ where: { id: apiToken.id }, data: { lastUsedAt: new Date(now) } })
        .catch(() => undefined);
    }
    this.demo?.touchLastSeen(apiToken.user.id, apiToken.user.lastSeenAt);
    return true;
  }
}

function toAuthUser(user: AuthUser): AuthUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    authProvider: user.authProvider,
    avatarUrl: user.avatarUrl,
  };
}
