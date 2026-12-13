import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  WORKSPACE_TEMPLATE_MAX_PER_USER,
  type WorkspaceTemplateResponse,
  type WorkspaceTemplateSettings,
} from '@clipper/shared';
import { PrismaService } from '../prisma/prisma.service';
import { watermarkKind } from '../watermarks/watermark-helpers';
import type {
  CreateWorkspaceTemplateDto,
  UpdateWorkspaceTemplateDto,
} from './dto/template.dto';
import {
  collectTemplateAssetRefs,
  pruneTemplateAssets,
  sanitizeTemplateName,
  sanitizeTemplateSettings,
  type ValidTemplateAssetIds,
} from './template-helpers';

const templateSelect = {
  id: true,
  name: true,
  isDefault: true,
  settings: true,
  createdAt: true,
  updatedAt: true,
} as const;

type TemplateRow = {
  id: string;
  name: string;
  isDefault: boolean;
  settings: Prisma.JsonValue;
  createdAt: Date;
  updatedAt: Date;
};

@Injectable()
export class TemplatesService {
  constructor(private readonly prisma: PrismaService) {}

  async list(userId: string): Promise<WorkspaceTemplateResponse[]> {
    const rows = await this.prisma.workspaceTemplate.findMany({
      where: { userId },
      orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }],
      take: WORKSPACE_TEMPLATE_MAX_PER_USER,
      select: templateSelect,
    });

    if (rows.length === 0) return [];

    const normalized = rows.map((row) => ({
      row,
      settings: sanitizeTemplateSettings(row.settings),
    }));
    const validAssets = await this.resolveOwnedAssets(
      userId,
      normalized.map((entry) => entry.settings),
    );

    return normalized.map(({ row, settings }) =>
      this.toResponse(row, pruneTemplateAssets(settings, validAssets)),
    );
  }

  async create(
    userId: string,
    dto: CreateWorkspaceTemplateDto,
  ): Promise<WorkspaceTemplateResponse> {
    const name = sanitizeTemplateName(dto.name);
    if (!name) {
      throw new BadRequestException('Nama template wajib diisi.');
    }

    const count = await this.prisma.workspaceTemplate.count({ where: { userId } });
    if (count >= WORKSPACE_TEMPLATE_MAX_PER_USER) {
      throw new BadRequestException(
        `Maksimal ${WORKSPACE_TEMPLATE_MAX_PER_USER} template per akun.`,
      );
    }

    const sanitized = sanitizeTemplateSettings(dto.settings, { strictFreeCropWrite: true });
    const validAssets = await this.resolveOwnedAssets(userId, [sanitized]);
    const cleanSettings = pruneTemplateAssets(sanitized, validAssets);
    const makeDefault = Boolean(dto.isDefault);

    const created = await this.prisma.$transaction(async (tx) => {
      if (makeDefault) {
        await tx.workspaceTemplate.updateMany({
          where: { userId, isDefault: true },
          data: { isDefault: false },
        });
      }
      return tx.workspaceTemplate.create({
        data: {
          userId,
          name,
          isDefault: makeDefault,
          settings: cleanSettings as unknown as Prisma.InputJsonValue,
        },
        select: templateSelect,
      });
    });

    return this.toResponse(created, cleanSettings);
  }

  async update(
    id: string,
    userId: string,
    dto: UpdateWorkspaceTemplateDto,
  ): Promise<WorkspaceTemplateResponse> {
    const existing = await this.prisma.workspaceTemplate.findFirst({
      where: { id, userId },
      select: templateSelect,
    });
    if (!existing) {
      throw new NotFoundException(`Template ${id} tidak ditemukan.`);
    }

    const data: Prisma.WorkspaceTemplateUpdateInput = {};
    if (dto.name !== undefined) {
      const name = sanitizeTemplateName(dto.name);
      if (!name) throw new BadRequestException('Nama template tidak valid.');
      data.name = name;
    }

    let nextSettings: WorkspaceTemplateSettings;
    if (dto.settings !== undefined) {
      const sanitized = sanitizeTemplateSettings(dto.settings, { strictFreeCropWrite: true });
      const validAssets = await this.resolveOwnedAssets(userId, [sanitized]);
      nextSettings = pruneTemplateAssets(sanitized, validAssets);
      data.settings = nextSettings as unknown as Prisma.InputJsonValue;
    } else {
      const current = sanitizeTemplateSettings(existing.settings);
      const validAssets = await this.resolveOwnedAssets(userId, [current]);
      nextSettings = pruneTemplateAssets(current, validAssets);
    }

    if (dto.isDefault !== undefined) {
      data.isDefault = dto.isDefault;
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      if (dto.isDefault === true) {
        await tx.workspaceTemplate.updateMany({
          where: { userId, isDefault: true, id: { not: id } },
          data: { isDefault: false },
        });
      }
      return tx.workspaceTemplate.update({
        where: { id },
        data,
        select: templateSelect,
      });
    });

    return this.toResponse(updated, nextSettings);
  }

  async remove(id: string, userId: string): Promise<void> {
    const result = await this.prisma.workspaceTemplate.deleteMany({
      where: { id, userId },
    });
    if (!result.count) {
      throw new NotFoundException(`Template ${id} tidak ditemukan.`);
    }
  }

  /**
   * Template untuk membuat job (MCP): `templateId` bila diberikan (bukan milik user → 404),
   * selain itu template default bila `useDefault`. Mengembalikan pengaturan mentah yang sudah
   * disanitasi plus pustaka watermark/outro user, agar referensi yang terhapus bisa dilaporkan.
   */
  async resolveForJob(
    userId: string,
    opts: { templateId?: string; useDefault: boolean },
  ): Promise<{
    template: { id: string; name: string; settings: WorkspaceTemplateSettings };
    watermarkKinds: Map<string, 'image' | 'video'>;
    outroIds: Set<string>;
  } | null> {
    const row = opts.templateId
      ? await this.prisma.workspaceTemplate.findFirst({
          where: { id: opts.templateId, userId },
          select: templateSelect,
        })
      : opts.useDefault
        ? await this.prisma.workspaceTemplate.findFirst({
            where: { userId, isDefault: true },
            orderBy: { updatedAt: 'desc' },
            select: templateSelect,
          })
        : null;
    if (!row) {
      if (opts.templateId) throw new NotFoundException(`Template ${opts.templateId} tidak ditemukan.`);
      return null;
    }
    const settings = sanitizeTemplateSettings(row.settings);
    const [watermarks, outros, owned] = await Promise.all([
      this.prisma.watermark.findMany({ where: { userId }, select: { id: true, mimeType: true } }),
      this.prisma.outro.findMany({ where: { userId }, select: { id: true } }),
      this.resolveOwnedAssets(userId, [{ ...settings, watermarks: [], outroId: null }]),
    ]);
    // Sumber split screen (media/klip) yang terhapus dibuang agar job tidak gagal 404.
    const splitScreen = pruneTemplateAssets(settings, { ...owned, watermarkIds: new Set(), outroIds: new Set() }).splitScreen;
    return {
      template: { id: row.id, name: row.name, settings: { ...settings, splitScreen } },
      watermarkKinds: new Map(watermarks.map((w) => [w.id, watermarkKind(w.mimeType)])),
      outroIds: new Set(outros.map((o) => o.id)),
    };
  }

  async resolveOwnedAssets(
    userId: string,
    settingsList: readonly WorkspaceTemplateSettings[],
  ): Promise<ValidTemplateAssetIds> {
    const refs = collectTemplateAssetRefs(settingsList);

    const [watermarks, outros, mediaAssets, clips] = await Promise.all([
      refs.watermarkIds.length
        ? this.prisma.watermark.findMany({
            where: { userId, id: { in: refs.watermarkIds } },
            select: { id: true },
          })
        : Promise.resolve([]),
      refs.outroIds.length
        ? this.prisma.outro.findMany({
            where: { userId, id: { in: refs.outroIds } },
            select: { id: true },
          })
        : Promise.resolve([]),
      refs.mediaIds.length
        ? this.prisma.mediaAsset.findMany({
            where: { userId, id: { in: refs.mediaIds } },
            select: { id: true },
          })
        : Promise.resolve([]),
      refs.clipIds.length
        ? this.prisma.clip.findMany({
            where: {
              id: { in: refs.clipIds },
              deletedAt: null,
              job: { userId },
            },
            select: { id: true },
          })
        : Promise.resolve([]),
    ]);

    return {
      watermarkIds: new Set(watermarks.map((w) => w.id)),
      outroIds: new Set(outros.map((o) => o.id)),
      mediaIds: new Set(mediaAssets.map((m) => m.id)),
      clipIds: new Set(clips.map((c) => c.id)),
    };
  }

  private toResponse(
    row: TemplateRow,
    settings: WorkspaceTemplateSettings,
  ): WorkspaceTemplateResponse {
    return {
      id: row.id,
      name: row.name,
      isDefault: row.isDefault,
      settings,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}
