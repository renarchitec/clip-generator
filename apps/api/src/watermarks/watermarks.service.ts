import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { UserRole } from '@clipper/shared';
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { AppConfig } from '../config/app-config.service';
import { DemoService } from '../demo/demo.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  parseWatermarkList,
  readWatermarkMediaInfo,
  sanitizeWatermarkName,
  serializeWatermarkValue,
  sniffWatermarkMime,
  WATERMARK_EXT,
  WATERMARK_IMAGE_MAX_BYTES,
  WATERMARK_MAX_PER_USER,
  WATERMARK_TEXT_MAX_PER_DEMO_USER,
  WATERMARK_TEXT_MAX_PER_USER,
  WATERMARK_VIDEO_MAX_BYTES,
  WATERMARK_VIDEO_MAX_DURATION_SEC,
  WATERMARK_VIDEO_MIN_DURATION_SEC,
  watermarkKind,
  watermarkUrl,
  type StoredWatermark,
  type WatermarkDefaultValue,
  type WatermarkSettings,
} from './watermark-helpers';

type WatermarkDefaultsResponse = { default: WatermarkDefaultValue | null; defaults: WatermarkSettings[] };

@Injectable()
export class WatermarksService {
  private readonly logger = new Logger(WatermarksService.name);
  private readonly renderRefs = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    @Optional() private readonly demo?: DemoService,
  ) {}

  async upload(
    file: { buffer: Buffer; originalname: string; size: number } | undefined,
    rawName: unknown,
    userId: string,
    role?: UserRole,
    assetKind: unknown = 'image',
  ) {
    if (!file) throw new BadRequestException('Field file wajib diisi.');
    if (assetKind !== 'image' && assetKind !== 'text') throw new BadRequestException('Jenis watermark tidak valid.');
    const mimeType = sniffWatermarkMime(file.buffer);
    if (!mimeType) throw new BadRequestException('File harus berupa gambar (PNG, JPEG, WebP) atau video (MP4, WebM, MOV) yang valid.');
    if (assetKind === 'text' && mimeType !== 'image/png') throw new BadRequestException('Layer teks harus berupa PNG.');
    const kind = watermarkKind(mimeType);
    const maxBytes = kind === 'video' ? WATERMARK_VIDEO_MAX_BYTES : WATERMARK_IMAGE_MAX_BYTES;
    if (file.size > maxBytes) {
      throw new BadRequestException(kind === 'video' ? 'File video watermark maksimal 25 MB.' : 'File watermark maksimal 2 MB.');
    }
    const info = readWatermarkMediaInfo(file.buffer, mimeType);
    if (!info) throw new BadRequestException(`Header ${kind === 'video' ? 'video' : 'gambar'} watermark tidak valid.`);
    if (kind === 'video' && info.durationSec !== null &&
        (info.durationSec < WATERMARK_VIDEO_MIN_DURATION_SEC || info.durationSec > WATERMARK_VIDEO_MAX_DURATION_SEC)) {
      throw new BadRequestException('Durasi video watermark harus antara 0,2 dan 30 detik.');
    }

    const textLimit = role === 'demo' ? WATERMARK_TEXT_MAX_PER_DEMO_USER : WATERMARK_TEXT_MAX_PER_USER;
    const maxWatermarks = assetKind === 'text'
      ? textLimit
      : this.demo?.watermarkLimitForRole(role, WATERMARK_MAX_PER_USER) ?? WATERMARK_MAX_PER_USER;
    const id = randomUUID();
    const filePath = `watermarks/${userId}/${id}.${WATERMARK_EXT[mimeType]}`;
    const absolutePath = this.absolutePath(filePath);
    if (!absolutePath) throw new BadRequestException('Path watermark tidak valid.');
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, file.buffer, { flag: 'wx' });

    const { watermark, reclaimed } = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "users" WHERE id = ${userId} FOR UPDATE`;
      const count = await tx.watermark.count({ where: { userId, kind: assetKind } });
      const needed = Math.max(0, count - maxWatermarks + 1);
      const reclaimed = assetKind === 'text' && needed > 0
        ? await this.reclaimTextAssets(tx, userId, needed)
        : [];
      if (needed > reclaimed.length) {
        const assetLabel = assetKind === 'text' ? 'aset teks' : 'watermark';
        throw new BadRequestException(
          role === 'demo'
            ? `Mode demo maksimal menyimpan ${maxWatermarks} ${assetLabel}.`
            : `Maksimal ${maxWatermarks} ${assetLabel} per pengguna.`,
        );
      }
      const watermark = await tx.watermark.create({
        data: {
          id,
          userId,
          name: sanitizeWatermarkName(rawName, path.parse(file.originalname).name || 'Watermark'),
          filePath,
          mimeType,
          kind: assetKind,
          width: info.width,
          height: info.height,
          durationSec: info.durationSec,
        },
      });
      return { watermark, reclaimed };
    }).catch(async (error) => {
      await unlink(absolutePath).catch(() => undefined);
      throw error;
    });
    for (const candidate of reclaimed) {
      const target = this.absolutePath(candidate.filePath);
      if (target) await unlink(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') this.logger.warn(`Could not remove reclaimed watermark ${candidate.filePath}: ${error.message}`);
      });
    }
    return this.toResponse(watermark);
  }

  private reclaimTextAssets(tx: Prisma.TransactionClient, userId: string, count: number) {
    const activeIds = [...this.renderRefs.keys()];
    return tx.$queryRaw<{ filePath: string }[]>`
      WITH saved(settings) AS (
        SELECT "watermarkDefault" FROM users WHERE id = ${userId}
        UNION ALL SELECT watermark FROM jobs WHERE "userId" = ${userId}
        UNION ALL SELECT c."editorSettings" FROM clips c JOIN jobs j ON j.id = c."jobId" WHERE j."userId" = ${userId}
        UNION ALL SELECT settings FROM workspace_templates WHERE "userId" = ${userId}
        UNION ALL SELECT preset FROM workspaces WHERE "userId" = ${userId}
      ), referenced AS (
        SELECT DISTINCT value #>> '{}' AS id
        FROM saved CROSS JOIN LATERAL jsonb_path_query(settings, '$.**.watermarkId') AS refs(value)
        WHERE jsonb_typeof(value) = 'string'
      )
      DELETE FROM watermarks WHERE id IN (
        SELECT w.id FROM watermarks w
        WHERE w."userId" = ${userId} AND w.kind = 'text'
          AND w."createdAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '24 hours'
          AND NOT EXISTS (SELECT 1 FROM referenced r WHERE r.id = w.id)
          AND w.id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(activeIds)}::jsonb))
        ORDER BY w."createdAt", w.id
        LIMIT ${count}
      )
      RETURNING "filePath"
    `;
  }

  retainForRender(settings: unknown): () => void {
    const parsed = parseWatermarkList(settings);
    const ids = new Set(parsed.ok ? parsed.value.map((layer) => layer.watermarkId) : []);
    for (const id of ids) this.renderRefs.set(id, (this.renderRefs.get(id) ?? 0) + 1);
    return () => {
      for (const id of ids) {
        const remaining = (this.renderRefs.get(id) ?? 1) - 1;
        if (remaining > 0) this.renderRefs.set(id, remaining);
        else this.renderRefs.delete(id);
      }
    };
  }

  async list(userId: string) {
    const watermarks = await this.prisma.watermark.findMany({ where: { userId, kind: 'image' }, orderBy: { createdAt: 'desc' } });
    return watermarks.map((watermark) => this.toResponse(watermark));
  }

  async stream(id: string, userId: string, res: Response): Promise<void> {
    const watermark = await this.findOwned(id, userId);
    const absolutePath = this.absolutePath(watermark.filePath);
    if (!absolutePath) throw new NotFoundException(`Watermark ${id} tidak ditemukan.`);
    try {
      const info = await stat(absolutePath);
      if (!info.isFile()) throw new Error('not a file');
    } catch {
      throw new NotFoundException(`File watermark ${id} tidak tersedia.`);
    }
    res.setHeader('Content-Type', watermark.mimeType);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Accept-Ranges', 'bytes');
    await new Promise<void>((resolve) => {
      res.sendFile(absolutePath, { acceptRanges: true, dotfiles: 'allow' }, (error) => {
        if (error && !res.headersSent) {
          const sendError = error as Error & { statusCode?: number; headers?: Record<string, string> };
          if (sendError.statusCode === 416) {
            const contentRange = sendError.headers?.['Content-Range'];
            if (contentRange) res.setHeader('Content-Range', contentRange);
            res.status(416).end();
          } else {
            res.status(404).end();
          }
        } else if (error) {
          res.destroy();
        }
        resolve();
      });
    });
  }

  async remove(id: string, userId: string): Promise<void> {
    const watermark = await this.findOwned(id, userId);
    const absolutePath = this.absolutePath(watermark.filePath);
    await this.prisma.$transaction(async (tx) => {
      await tx.watermark.delete({ where: { id: watermark.id } });
      const user = await tx.user.findUnique({ where: { id: userId }, select: { watermarkDefault: true } });
      const settings = parseWatermarkList(user?.watermarkDefault);
      if (settings.ok && settings.value.some((item) => item.watermarkId === watermark.id)) {
        const remaining = settings.value.filter((item) => item.watermarkId !== watermark.id);
        await tx.user.update({
          where: { id: userId },
          data: { watermarkDefault: serializeWatermarkValue(remaining) ?? Prisma.DbNull },
        });
      }
    });
    if (absolutePath) await unlink(absolutePath).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  }

  async getDefault(userId: string): Promise<WatermarkDefaultsResponse> {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { watermarkDefault: true } });
    const parsed = parseWatermarkList(user?.watermarkDefault);
    const defaults = parsed.ok ? parsed.value : [];
    return { default: serializeWatermarkValue(defaults), defaults };
  }

  async setDefault(raw: unknown, userId: string): Promise<WatermarkDefaultsResponse> {
    if (raw === null || (Array.isArray(raw) && raw.length === 0)) {
      await this.prisma.user.update({ where: { id: userId }, data: { watermarkDefault: Prisma.DbNull } });
      return { default: null, defaults: [] };
    }
    const parsed = parseWatermarkList(raw);
    if (!parsed.ok) throw new BadRequestException(parsed.message);
    await this.findOwnedLayers(parsed.value, userId);
    const value = serializeWatermarkValue(parsed.value);
    await this.prisma.user.update({ where: { id: userId }, data: { watermarkDefault: value ?? Prisma.DbNull } });
    return { default: value, defaults: parsed.value };
  }

  async resolveSettings(raw: unknown, userId: string): Promise<StoredWatermark[]> {
    if (raw === undefined || raw === null) return [];
    const parsed = parseWatermarkList(raw);
    if (!parsed.ok) throw new BadRequestException(parsed.message);
    const owned = await this.findOwnedLayers(parsed.value, userId);
    return parsed.value.map((item) => ({ ...item, ...owned.get(item.watermarkId)! }));
  }

  private async findOwnedLayers(items: WatermarkSettings[], userId: string) {
    const ids = new Set(items.map((item) => item.watermarkId));
    return new Map(await Promise.all([...ids].map(async (id) => {
      const { filePath, mimeType } = await this.findOwned(id, userId);
      return [id, { filePath, mimeType }] as const;
    })));
  }

  private async findOwned(id: string, userId: string) {
    const watermark = await this.prisma.watermark.findFirst({ where: { id, userId } });
    if (!watermark) throw new NotFoundException(`Watermark ${id} tidak ditemukan.`);
    return watermark;
  }

  private absolutePath(filePath: string): string | null {
    const root = path.resolve(this.config.clipsDir);
    const target = path.resolve(root, filePath);
    return target !== root && target.startsWith(root + path.sep) ? target : null;
  }

  private toResponse(watermark: { id: string; name: string; width: number; height: number; mimeType: string; kind: string; durationSec: number | null; createdAt: Date }) {
    return {
      ...watermark,
      kind: watermark.kind === 'text' ? 'text' : watermarkKind(watermark.mimeType),
      durationSec: watermark.durationSec ?? null,
      url: watermarkUrl(watermark.id),
    };
  }
}
