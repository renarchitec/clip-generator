import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { ApiTokenResponse, CreatedApiTokenResponse } from '@clipper/shared';
import { API_TOKEN_MAX_ACTIVE } from '@clipper/shared';
import type { AuthUser } from '../auth/auth.types';
import { generateApiToken } from '../auth/crypto';
import { DemoService } from '../demo/demo.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateApiTokenDto } from './dto/create-api-token.dto';

const DAY_MS = 24 * 60 * 60 * 1000;

const TOKEN_SELECT = {
  id: true,
  name: true,
  prefix: true,
  lastUsedAt: true,
  expiresAt: true,
  createdAt: true,
} as const;

type TokenRow = {
  id: string;
  name: string;
  prefix: string;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
};

function toResponse(row: TokenRow): ApiTokenResponse {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

@Injectable()
export class ApiTokensService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly demo: DemoService,
  ) {}

  /** Token yang belum dicabut (termasuk yang sudah kedaluwarsa), terbaru dulu. Hash tidak pernah dikembalikan. */
  async list(userId: string): Promise<ApiTokenResponse[]> {
    const rows = await this.prisma.apiToken.findMany({
      where: { userId, revokedAt: null },
      orderBy: { createdAt: 'desc' },
      select: TOKEN_SELECT,
    });
    return rows.map(toResponse);
  }

  /** Token mentah hanya ada di respons ini; setelahnya hanya prefix yang bisa dilihat. */
  async create(user: AuthUser, dto: CreateApiTokenDto): Promise<CreatedApiTokenResponse> {
    this.demo.assertApiTokenAllowed(user.role);

    const now = new Date();
    const active = await this.prisma.apiToken.count({
      where: {
        userId: user.id,
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
    });
    if (active >= API_TOKEN_MAX_ACTIVE) {
      throw new BadRequestException(
        `Maksimal ${API_TOKEN_MAX_ACTIVE} token API aktif. Cabut token yang tidak dipakai terlebih dahulu.`,
      );
    }

    const { token, tokenHash, prefix } = generateApiToken();
    const row = await this.prisma.apiToken.create({
      data: {
        userId: user.id,
        name: dto.name,
        tokenHash,
        prefix,
        expiresAt: dto.expiresInDays ? new Date(now.getTime() + dto.expiresInDays * DAY_MS) : null,
      },
      select: TOKEN_SELECT,
    });
    return { ...toResponse(row), token };
  }

  /** Idempoten untuk token milik user; token milik user lain diperlakukan tidak ada. */
  async revoke(id: string, userId: string): Promise<void> {
    const existing = await this.prisma.apiToken.findFirst({
      where: { id, userId },
      select: { id: true, revokedAt: true },
    });
    if (!existing) throw new NotFoundException(`Token API ${id} tidak ditemukan.`);
    if (existing.revokedAt) return;

    await this.prisma.apiToken.updateMany({
      where: { id, userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }
}
