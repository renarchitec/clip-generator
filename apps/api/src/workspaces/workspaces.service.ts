import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  WORKSPACE_MAX_PER_USER,
  WORKSPACE_NAME_MAX,
  type WorkspaceColor,
  type WorkspaceIcon,
  type WorkspacePreset,
  type WorkspaceResponse,
} from '@clipper/shared';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { pruneTemplateAssets, sanitizeTemplateSettings } from '../templates/template-helpers';
import { TemplatesService } from '../templates/templates.service';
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

function toResponse(row: WorkspaceRow, preset: WorkspacePreset | null): WorkspaceResponse {
  return {
    id: row.id,
    name: row.name,
    color: row.color as WorkspaceColor | null,
    icon: row.icon as WorkspaceIcon | null,
    preset,
    jobsCount: row._count.jobs,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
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
    const presets = rows.map(({ preset }) => preset === null ? null : sanitizeTemplateSettings(preset));
    const assets = await this.templates.resolveOwnedAssets(userId, presets.filter((preset) => preset !== null));
    return rows.map((row, index) => {
      const preset = presets[index];
      return toResponse(row, preset ? pruneTemplateAssets(preset, assets) : null);
    });
  }

  async create(userId: string, dto: CreateWorkspaceDto): Promise<WorkspaceResponse> {
    const name = workspaceName(dto.name);
    const preset = await this.cleanPreset(userId, dto.preset ?? null);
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
          preset: preset ? (preset as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        },
        include: includeJobsCount,
      });
    });
    return toResponse(row, preset);
  }

  async update(userId: string, id: string, dto: UpdateWorkspaceDto): Promise<WorkspaceResponse> {
    const name = dto.name === undefined ? undefined : workspaceName(dto.name);
    const preset = dto.preset === undefined ? undefined : await this.cleanPreset(userId, dto.preset);
    const row = await this.prisma.workspace.update({
      where: { id, userId },
      data: {
        name,
        color: dto.color,
        icon: dto.icon,
        ...(preset !== undefined && {
          preset: preset ? (preset as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        }),
      },
      include: includeJobsCount,
    }).catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new NotFoundException(`Workspace ${id} tidak ditemukan.`);
      }
      throw error;
    });
    return toResponse(row, preset === undefined ? await this.cleanPreset(userId, row.preset) : preset);
  }

  async remove(userId: string, id: string): Promise<void> {
    const { count } = await this.prisma.workspace.deleteMany({ where: { id, userId } });
    if (!count) throw new NotFoundException(`Workspace ${id} tidak ditemukan.`);
  }

  private async cleanPreset(userId: string, preset: unknown): Promise<WorkspacePreset | null> {
    if (preset === null) return null;
    const settings = sanitizeTemplateSettings(preset);
    const assets = await this.templates.resolveOwnedAssets(userId, [settings]);
    return pruneTemplateAssets(settings, assets);
  }
}
