import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  DEFAULT_HOOK_DISPLAY_MODE,
  DEFAULT_HOOK_OVERLAY_DURATION,
  normalizeWorkspaceCaptionContext,
  WORKSPACE_CAPTION_TEXT_LIMITS,
  WORKSPACE_MAX_PER_USER,
  WORKSPACE_NAME_MAX,
  type WorkspaceCaptionContext,
  type WorkspaceColor,
  type WorkspaceIcon,
  type WorkspacePreset,
  type WorkspaceResponse,
} from '@clipper/shared';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { pruneTemplateAssets, sanitizeTemplateSettings } from '../templates/template-helpers';
import { TemplatesService } from '../templates/templates.service';
import { engagementSettingsKeys, readEngagementSettings } from './engagement-settings';
import type { CreateWorkspaceDto, UpdateWorkspaceDto } from './dto/workspace.dto';

const includeJobsCount = { _count: { select: { jobs: true } } } as const;
type WorkspaceRow = Prisma.WorkspaceGetPayload<{ include: typeof includeJobsCount }>;

function workspaceName(raw: string): string {
  const name = raw.replace(/[\p{White_Space}\uFEFF]+/gu, ' ').trim();
  if (!name || [...name].length > WORKSPACE_NAME_MAX) {
    throw new BadRequestException(`Nama workspace harus berisi 1–${WORKSPACE_NAME_MAX} karakter.`);
  }
  return name;
}

function captionContextKey(key: string): boolean {
  return key === 'defaultClipGoal' || Object.hasOwn(WORKSPACE_CAPTION_TEXT_LIMITS, key);
}

function readPreset(raw: unknown, strictFreeCropWrite = false) {
  const captionContext = normalizeWorkspaceCaptionContext(raw);
  const keys = raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.keys(raw) : undefined;
  const hasRenderSettings = keys && (!keys.length || keys.some((key) =>
    !captionContextKey(key) && !engagementSettingsKeys.some((setting) => setting === key)));
  return {
    preset: hasRenderSettings ? { ...sanitizeTemplateSettings(raw, { strictFreeCropWrite }), ...captionContext } : null,
    captionContext: Object.keys(captionContext).length ? captionContext : undefined,
  };
}

function toResponse(row: WorkspaceRow, preset: WorkspacePreset | null, captionContext?: WorkspaceCaptionContext): WorkspaceResponse {
  const engagement = readEngagementSettings(row);
  return {
    id: row.id,
    name: row.name,
    color: row.color as WorkspaceColor | null,
    icon: row.icon as WorkspaceIcon | null,
    ...engagement,
    preset: preset ? { ...preset, ...engagement } : null,
    ...(!preset && captionContext ? { captionContext } : {}),
    jobsCount: row._count.jobs,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function engagementWrite(dto: CreateWorkspaceDto | UpdateWorkspaceDto) {
  const raw = {
    ...dto.preset,
    ...Object.fromEntries(engagementSettingsKeys.filter((key) => dto[key] !== undefined).map((key) => [key, dto[key]])),
  };
  const settings = readEngagementSettings(raw);
  return {
    hookDisplayMode: raw.hookDisplayMode === undefined ? undefined : settings.hookDisplayMode ?? null,
    hookOverlayDuration: raw.hookOverlayDuration === undefined ? undefined : settings.hookOverlayDuration ?? Prisma.DbNull,
    microPrompt: raw.microPrompt === undefined ? undefined : settings.microPrompt ? { ...settings.microPrompt } : Prisma.DbNull,
    youtubeCategoryId: raw.youtubeCategoryId === undefined ? undefined : settings.youtubeCategoryId ?? null,
  };
}

function presetJson({ preset, captionContext }: ReturnType<typeof readPreset>) {
  return ((preset ?? captionContext) as unknown as Prisma.InputJsonObject | undefined) ?? Prisma.DbNull;
}

@Injectable()
export class WorkspacesService {
  constructor(private readonly prisma: PrismaService, private readonly templates: TemplatesService) {}

  async list(userId: string): Promise<WorkspaceResponse[]> {
    const rows = await this.prisma.workspace.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: includeJobsCount,
    });
    const presets = rows.map(({ preset }) => readPreset(preset));
    const assets = await this.templates.resolveOwnedAssets(userId, presets.flatMap(({ preset }) => preset ? [preset] : []));
    return rows.map((row, index) => {
      const { preset, captionContext } = presets[index];
      return toResponse(row, preset ? pruneTemplateAssets(preset, assets) : null, captionContext);
    });
  }

  async create(userId: string, dto: CreateWorkspaceDto): Promise<WorkspaceResponse> {
    const name = workspaceName(dto.name);
    const settings = await this.cleanPreset(userId, dto.preset ?? null, true);
    const engagement = engagementWrite(dto);
    const row = await this.prisma.$transaction(async (tx) => {
      // Serialize the cap check across API replicas for the same account.
      await tx.$queryRaw`SELECT id FROM "users" WHERE id = ${userId} FOR NO KEY UPDATE`;
      const count = await tx.workspace.count({ where: { userId } });
      if (count >= WORKSPACE_MAX_PER_USER) {
        throw new BadRequestException(`Maksimal ${WORKSPACE_MAX_PER_USER} workspace per akun.`);
      }
      return tx.workspace.create({
        data: {
          userId,
          name,
          color: dto.color,
          icon: dto.icon,
          preset: presetJson(settings),
          ...engagement,
          hookDisplayMode: engagement.hookDisplayMode ?? DEFAULT_HOOK_DISPLAY_MODE,
          hookOverlayDuration: engagement.hookOverlayDuration ?? DEFAULT_HOOK_OVERLAY_DURATION,
        },
        include: includeJobsCount,
      });
    });
    return toResponse(row, settings.preset, settings.captionContext);
  }

  async update(userId: string, id: string, dto: UpdateWorkspaceDto): Promise<WorkspaceResponse> {
    const name = dto.name === undefined ? undefined : workspaceName(dto.name);
    const presetKeys = Object.keys(dto.preset ?? {});
    const engagementOnly = presetKeys.length > 0 && presetKeys.every((key) => engagementSettingsKeys.some((setting) => setting === key));
    const next = dto.preset === undefined || engagementOnly ? undefined : await this.cleanPreset(userId, dto.preset, true);
    const args = {
      where: { id, userId },
      data: {
        name,
        color: dto.color,
        icon: dto.icon,
        ...engagementWrite(dto),
        ...(next && {
          preset: presetJson(next),
        }),
      },
      include: includeJobsCount,
    };
    const renderOnly = next?.preset && !Object.keys(dto.preset ?? {}).some(captionContextKey)
      ? next.preset
      : null;
    const update = renderOnly ? this.prisma.$transaction(async (tx) => {
      // A render preset saved from the dashboard must retain the latest caption defaults.
      const [current] = await tx.$queryRaw<{ preset: Prisma.JsonValue }[]>`
        SELECT preset FROM "workspaces" WHERE id = ${id} AND "userId" = ${userId} FOR UPDATE
      `;
      if (!current) throw new NotFoundException(`Workspace ${id} tidak ditemukan.`);
      return tx.workspace.update({
        ...args,
        data: { ...args.data, preset: presetJson(readPreset({ ...renderOnly, ...normalizeWorkspaceCaptionContext(current.preset) })) },
      });
    }) : this.prisma.workspace.update(args);
    const row = await update.catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new NotFoundException(`Workspace ${id} tidak ditemukan.`);
      }
      throw error;
    });
    const { preset, captionContext } = next ? readPreset(row.preset) : await this.cleanPreset(userId, row.preset);
    return toResponse(row, preset, captionContext);
  }

  async remove(userId: string, id: string): Promise<void> {
    const { count } = await this.prisma.workspace.deleteMany({ where: { id, userId } });
    if (!count) throw new NotFoundException(`Workspace ${id} tidak ditemukan.`);
  }

  private async cleanPreset(userId: string, raw: unknown, strictFreeCropWrite = false) {
    const { preset, captionContext } = readPreset(raw, strictFreeCropWrite);
    if (!preset) return { preset, captionContext };
    const assets = await this.templates.resolveOwnedAssets(userId, [preset]);
    return { preset: { ...pruneTemplateAssets(preset, assets), ...captionContext }, captionContext };
  }
}
