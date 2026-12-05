import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, Optional, PayloadTooLargeException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import { JobMode, JobStatus, Prisma, type Clip } from '@prisma/client';
import {
  ASPECT_RATIOS, CLIP_IMPORT_CHUNK_BYTES, CLIP_IMPORT_MAX_BYTES, CLIP_IMPORT_SINGLE_MAX_BYTES,
  DEFAULT_ASPECT, normalizeHookMotion, parseClipSort, rankClips,
  type ClipActiveRenderSummary, type BulkDeleteClipsResponse, type BulkMoveClipsWorkspaceResponse,
  type ClipImportChunkResponse, type ClipImportInitResponse, type ClipImportResponse,
} from '@clipper/shared';
import { AppConfig } from '../config/app-config.service';
import { DemoService } from '../demo/demo.service';
import { ensureMediaDirectory, moveUpload, probeMedia, resolveExistingMediaFile, type UploadedMedia } from '../media/media-helpers';
import { sniffOutroMime } from '../outros/outro-helpers';
import { PrismaService } from '../prisma/prisma.service';
import { latestPerAccount } from '../publish/publish-helpers';
import { platformCaptionsJson, sanitizeClipSocialMetadata, sanitizePlatformCaptions } from '../queue/clip-social';
import { findHookThumbnail, hookThumbnailFilePath, resolveClipPath } from './clip-path';
import type { ClipEditorService } from './clip-editor.service';
import { CLIP_PUBLICATION_SELECT } from './clip-publications';
import type { BulkDeleteClipsDto, BulkMoveClipsWorkspaceDto } from './dto/bulk-clips.dto';
import { workspaceFilter } from '../workspaces/workspace-filter';
import { readClipEngagement, readEngagementSettings } from '../workspaces/engagement-settings';

const MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

interface ResolvedClip {
  clip: Clip;
  absolutePath: string;
  size: number;
  mimeType: string;
}

export const CLIP_EDITOR_RENDER_LOOKUP = Symbol('CLIP_EDITOR_RENDER_LOOKUP');

const CLIP_LIST_SELECT = {
  id: true,
  workspaceId: true,
  title: true,
  startSec: true,
  endSec: true,
  caption: true,
  hashtags: true,
  platformCaptions: true,
  viralScore: true,
  hookText: true,
  engagement: true,
  editorSettings: true,
  editorRevision: true,
  createdAt: true,
  job: { select: { id: true, workspaceId: true, url: true, aspectRatio: true, hookBanner: true, hookMotionEntrance: true, hookMotionExit: true, hookDisplayMode: true, hookOverlayDuration: true, microPrompt: true } },
  publications: CLIP_PUBLICATION_SELECT,
} as const;
const NEWEST_CLIP_ORDER: Prisma.ClipOrderByWithRelationInput[] = [{ createdAt: 'desc' }, { id: 'desc' }];

type ClipListRow = Prisma.ClipGetPayload<{ select: typeof CLIP_LIST_SELECT }>;

function serializeClipListItem({ publications, editorSettings, engagement, ...clip }: ClipListRow, activeRender: ClipActiveRenderSummary | null) {
  const { id, url, workspaceId, aspectRatio, hookBanner, hookMotionEntrance, hookMotionExit } = clip.job;
  const settings = (editorSettings as { settings?: { aspectRatio?: string; hookBanner?: boolean; hookMotion?: unknown } & Parameters<typeof readEngagementSettings>[0] } | null)?.settings;
  return {
    ...clip,
    activeRender,
    ...readEngagementSettings(settings ?? clip.job),
    ...readClipEngagement(engagement),
    job: { id, url, workspaceId, aspectRatio: settings?.aspectRatio ?? aspectRatio },
    hookBanner: settings?.hookBanner ?? hookBanner,
    hookMotion: normalizeHookMotion(settings?.hookMotion ?? { entrance: hookMotionEntrance, exit: hookMotionExit }),
    platformCaptions: sanitizePlatformCaptions(clip.platformCaptions),
    publications: latestPerAccount(publications),
  };
}

function uniqueClipIds(clipIds: string[]): string[] {
  const trimmed = clipIds.map((id) => id.trim());
  if (trimmed.includes('')) throw new BadRequestException('clipIds must contain non-empty strings.');
  return [...new Set(trimmed)];
}

function parseImportField(value: unknown): unknown {
  if (typeof value !== 'string') return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function sanitizeImportMetadata(body: Record<string, unknown>) {
  const aspectRatio = ASPECT_RATIOS.find((ratio) => ratio === body.aspectRatio) ?? DEFAULT_ASPECT;
  const rawTitle = typeof body.title === 'string' ? body.title.replace(/\p{Cc}/gu, '').trim() : '';
  const title = Array.from(rawTitle).slice(0, 100).join('').trimEnd() || 'Desktop clip';
  const social = sanitizeClipSocialMetadata({ caption: body.caption, hashtags: body.hashtags });
  return { title, aspectRatio, ...social, platformCaptions: sanitizePlatformCaptions(body.platformCaptions) };
}

type ImportMetadata = ReturnType<typeof sanitizeImportMetadata>;
type ImportSession = ImportMetadata & {
  userId: string;
  totalSize: number;
  chunkCount: number;
  chunkSize: number;
  createdAt: number;
};

const IMPORT_SESSION_TTL_MS = 60 * 60 * 1000;
const IMPORT_UPLOAD_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function expectedChunkSize(meta: ImportSession, index: number): number {
  return Math.min(meta.chunkSize, meta.totalSize - index * meta.chunkSize);
}

async function sweepExpiredImports(root: string): Promise<void> {
  const cutoff = Date.now() - IMPORT_SESSION_TTL_MS;
  for (const owner of await readdir(root, { withFileTypes: true })) {
    if (!owner.isDirectory()) continue;
    const ownerDir = path.join(root, owner.name);
    for (const entry of await readdir(ownerDir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !IMPORT_UPLOAD_ID.test(entry.name)) continue;
      const sessionDir = path.join(ownerDir, entry.name);
      const stats = await stat(path.join(sessionDir, 'meta.json')).catch(() => stat(sessionDir).catch(() => null));
      if (stats && stats.mtimeMs < cutoff) {
        await rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
}

async function* readImportChunks(parts: string[]) {
  for (const part of parts) yield* createReadStream(part);
}

@Injectable()
export class ClipsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    @Optional() private readonly demo?: DemoService,
    @Optional() @Inject(CLIP_EDITOR_RENDER_LOOKUP) private readonly editor?: Pick<ClipEditorService, 'activeRenderByClipId'>,
  ) {}

  async importClip(file: UploadedMedia, body: Record<string, unknown>, userId: string): Promise<ClipImportResponse> {
    const stats = await stat(file.path).catch(() => null);
    if (!stats?.isFile() || stats.size === 0) throw new BadRequestException('A video file is required.');
    if (stats.size > CLIP_IMPORT_SINGLE_MAX_BYTES) throw new PayloadTooLargeException('The video exceeds 95 MiB.');
    return this.persistImport(file.path, sanitizeImportMetadata({
      ...body,
      hashtags: parseImportField(body.hashtags),
      platformCaptions: parseImportField(body.platformCaptions),
    }), userId);
  }

  async initImport(body: Record<string, unknown>, userId: string): Promise<ClipImportInitResponse> {
    const { totalSize, chunkCount } = body ?? {};
    if (typeof totalSize !== 'number' || !Number.isInteger(totalSize) || totalSize <= 0) {
      throw new BadRequestException('Invalid video size.');
    }
    if (totalSize > CLIP_IMPORT_MAX_BYTES) throw new PayloadTooLargeException('The video exceeds 250 MiB.');
    const chunkSize = CLIP_IMPORT_CHUNK_BYTES;
    if (chunkCount !== Math.ceil(totalSize / chunkSize)) throw new BadRequestException('Invalid chunk count.');

    const metadata = sanitizeImportMetadata(body);
    const ownerDir = await ensureMediaDirectory(this.config.clipsDir, 0o700, '.tmp-uploads', 'chunks', userId);
    await sweepExpiredImports(path.dirname(ownerDir)).catch(() => undefined);
    const uploadId = randomUUID();
    const sessionDir = path.join(ownerDir, uploadId);
    await mkdir(sessionDir, { mode: 0o700 });
    try {
      const meta: ImportSession = { ...metadata, userId, totalSize, chunkCount, chunkSize, createdAt: Date.now() };
      await writeFile(path.join(sessionDir, 'meta.json'), JSON.stringify(meta), { mode: 0o600 });
    } catch (error) {
      await rm(sessionDir, { recursive: true, force: true });
      throw error;
    }
    return { uploadId, chunkSize };
  }

  async uploadImportChunk(uploadId: string, index: number, file: UploadedMedia, userId: string): Promise<ClipImportChunkResponse> {
    const { sessionDir, meta } = await this.importSession(uploadId, userId);
    if (!Number.isInteger(index) || index < 0 || index >= meta.chunkCount) {
      throw new BadRequestException('Invalid chunk index.');
    }
    if (file.size !== expectedChunkSize(meta, index)) throw new BadRequestException('Invalid chunk size.');
    await rename(file.path, path.join(sessionDir, `${index}.part`)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new NotFoundException('Upload session not found.');
      throw error;
    });
    return { uploadId, index, receivedBytes: file.size };
  }

  async completeImport(uploadId: string, userId: string): Promise<ClipImportResponse> {
    const { sessionDir, meta } = await this.importSession(uploadId, userId);
    const assembled = path.join(sessionDir, 'assembled.mp4');
    // Claim completion once across processes sharing the upload directory.
    const output = await open(assembled, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') throw new ConflictException('Upload completion is already in progress.');
      if (error.code === 'ENOENT') throw new NotFoundException('Upload session not found.');
      throw error;
    });
    try {
      const parts = Array.from({ length: meta.chunkCount }, (_, index) => path.join(sessionDir, `${index}.part`));
      const sizes = await Promise.all(parts.map(async (part) => {
        const stats = await stat(part).catch(() => null);
        return stats?.isFile() ? stats.size : 0;
      }));
      if (sizes.some((size, index) => size !== expectedChunkSize(meta, index)) ||
          sizes.reduce((total, size) => total + size, 0) !== meta.totalSize) {
        throw new BadRequestException('The uploaded chunks are incomplete or invalid.');
      }
      await pipeline(readImportChunks(parts), output.createWriteStream());
      return await this.persistImport(assembled, meta, userId);
    } finally {
      try {
        await output.close();
      } finally {
        await rm(sessionDir, { recursive: true, force: true });
      }
    }
  }

  private async importSession(uploadId: string, userId: string) {
    if (!IMPORT_UPLOAD_ID.test(uploadId)) throw new BadRequestException('Invalid upload ID.');
    const metadataPath = await resolveExistingMediaFile(this.config.clipsDir, `.tmp-uploads/chunks/${userId}/${uploadId}/meta.json`);
    const raw = metadataPath && await readFile(metadataPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!metadataPath || !raw) throw new NotFoundException('Upload session not found.');
    const meta = JSON.parse(raw) as ImportSession;
    if (meta.userId !== userId || Date.now() - meta.createdAt > IMPORT_SESSION_TTL_MS) {
      throw new NotFoundException('Upload session not found.');
    }
    return { sessionDir: path.dirname(metadataPath), meta };
  }

  private async persistImport(sourcePath: string, metadata: ImportMetadata, userId: string): Promise<ClipImportResponse> {
    const source = await open(sourcePath, 'r');
    try {
      const { buffer, bytesRead } = await source.read(Buffer.alloc(16), 0, 16, 0);
      if (!sniffOutroMime(buffer.subarray(0, bytesRead))) {
        throw new BadRequestException('Upload a valid MP4 or MOV video.');
      }
    } finally {
      await source.close();
    }
    const info = await probeMedia(sourcePath).catch(() => null);
    if (!info || (info.mimeType !== 'video/mp4' && info.mimeType !== 'video/quicktime') || info.durationSec > 3600) {
      throw new BadRequestException('Upload a valid MP4 or MOV video up to 60 minutes long.');
    }

    const clipId = randomUUID();
    const filePath = `imports/${userId}/${clipId}.mp4`;
    const absolutePath = resolveClipPath(this.config.clipsDir, filePath);
    if (!absolutePath) throw new Error('Invalid clip import path');
    await ensureMediaDirectory(this.config.clipsDir, 0o755, 'imports', userId);

    const { aspectRatio, title, caption, hashtags, platformCaptions } = metadata;
    try {
      await moveUpload(sourcePath, absolutePath);
      await chmod(absolutePath, 0o644);
      const jobId = await this.prisma.$transaction(async (tx) => {
        // Serialize bucket creation when the same user imports clips concurrently.
        await tx.$queryRaw`SELECT id FROM "users" WHERE id = ${userId} FOR UPDATE`;
        const bucket = { userId, url: 'Desktop upload', aspectRatio, mode: JobMode.manual, status: JobStatus.done };
        const job = (await tx.job.findFirst({ where: bucket, select: { id: true, workspaceId: true } })) ??
          (await tx.job.create({
            data: {
              ...bucket, stage: 'save', progress: 100, clipCount: 1,
              targetDurationSec: Math.max(1, Math.round(info.durationSec)), finishedAt: new Date(),
            },
            select: { id: true, workspaceId: true },
          }));
        await tx.clip.create({
          data: {
            id: clipId, jobId: job.id, workspaceId: job.workspaceId ?? null,
            title, filePath, startSec: 0, endSec: info.durationSec, caption, hashtags,
            platformCaptions: platformCaptionsJson(platformCaptions) ?? Prisma.DbNull,
          },
        });
        return job.id;
      });
      return { clipId, jobId, durationSec: info.durationSec };
    } catch (error) {
      await unlink(absolutePath).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Daftar klip siap milik user dengan pagination & pencarian (judul / URL sumber).
   * Limit di-clamp 1..48 (default 24); page di-clamp 1..totalPages.
   */
  async list(
    userId: string,
    params: { page?: number; limit?: number; search?: string; workspaceId?: string; sort?: string } = {},
  ) {
    const requestedPage = Math.max(1, Math.trunc(params.page || 1));
    const limit = Math.min(Math.max(Math.trunc(params.limit || 24), 1), 48);
    const search = params.search?.trim() || '';
    const sort = parseClipSort(params.sort);

    const where: Prisma.ClipWhereInput = {
      deletedAt: null,
      ...workspaceFilter(params.workspaceId),
      job: { userId, status: JobStatus.done },
      ...(search
        ? {
            OR: [
              { title: { contains: search, mode: 'insensitive' } },
              { job: { url: { contains: search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };

    if (sort !== 'newest') {
      return this.prisma.$transaction(async ({ clip }) => {
        const candidates = await clip.findMany({
          where, orderBy: NEWEST_CLIP_ORDER, select: { id: true, publications: CLIP_PUBLICATION_SELECT },
        });
        const total = candidates.length;
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const page = Math.min(requestedPage, totalPages);
        const ranked = rankClips(candidates, sort, (candidate) => latestPerAccount(candidate.publications));
        const ids = ranked.slice((page - 1) * limit, page * limit).map(({ id }) => id);
        const clips = ids.length ? await clip.findMany({
          where: { id: { in: ids } }, select: CLIP_LIST_SELECT,
        }) : [];
        const active = this.editor?.activeRenderByClipId(userId);
        const byId = new Map(clips.map((row) => [row.id, serializeClipListItem(row, active?.get(row.id) ?? null)]));
        const items = ids.map((id) => byId.get(id)!);
        return { items, total, page, limit, totalPages };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    }

    const total = await this.prisma.clip.count({ where });
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(requestedPage, totalPages);

    if (total === 0) {
      return { items: [], total: 0, page: 1, limit, totalPages: 1 };
    }

    const clips = await this.prisma.clip.findMany({
      where,
      orderBy: NEWEST_CLIP_ORDER,
      skip: (page - 1) * limit,
      take: limit,
      select: CLIP_LIST_SELECT,
    });

    const active = this.editor?.activeRenderByClipId(userId);
    return {
      items: clips.map((clip) => serializeClipListItem(clip, active?.get(clip.id) ?? null)),
      total,
      page,
      limit,
      totalPages,
    };
  }

  /** Satu klip siap milik user dengan bentuk yang sama seperti item `list()`; 404 bila tidak ada. */
  async get(id: string, userId: string) {
    const clip = await this.prisma.clip.findFirst({
      where: { id, deletedAt: null, job: { userId, status: JobStatus.done } },
      select: CLIP_LIST_SELECT,
    });
    if (!clip) throw new NotFoundException(`Clip ${id} tidak ditemukan.`);
    return serializeClipListItem(clip, this.editor?.activeRenderByClipId(userId).get(id) ?? null);
  }

  /**
   * Klip siap terbaru milik user lintas job (job status done) untuk grid beranda.
   * Limit di-clamp 1..24; default 8.
   */
  async recent(userId: string, limit = 8, workspaceId?: string) {
    const take = Math.min(Math.max(Math.trunc(limit) || 8, 1), 24);
    const clips = await this.prisma.clip.findMany({
      where: { deletedAt: null, ...workspaceFilter(workspaceId), job: { userId, status: JobStatus.done } },
      orderBy: { createdAt: 'desc' },
      take,
      select: CLIP_LIST_SELECT,
    });
    const active = this.editor?.activeRenderByClipId(userId);
    return clips.map((clip) => serializeClipListItem(clip, active?.get(clip.id) ?? null));
  }

  async bulkMoveWorkspace(userId: string, dto: BulkMoveClipsWorkspaceDto): Promise<BulkMoveClipsWorkspaceResponse> {
    const ids = uniqueClipIds(dto.clipIds);
    const { workspaceId } = dto;
    const missingWorkspace = () => new NotFoundException(`Workspace ${workspaceId} tidak ditemukan.`);
    if (workspaceId !== null) {
      const workspace = await this.prisma.workspace.findUnique({ where: { id: workspaceId, userId }, select: { id: true } });
      if (!workspace) throw missingWorkspace();
    }

    const where = { id: { in: ids }, deletedAt: null, job: { userId } };
    const owned = await this.prisma.clip.findMany({ where, select: { id: true } });
    const ownedIds = new Set(owned.map((clip) => clip.id));
    const clipIds = ids.filter((id) => ownedIds.has(id));
    if (clipIds.length) {
      await this.prisma.clip.updateMany({ where: { ...where, id: { in: clipIds } }, data: { workspaceId } }).catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003' &&
          String(error.meta?.field_name).startsWith('clips_workspaceId_fkey')) {
          throw missingWorkspace();
        }
        throw error;
      });
    }
    return { updatedCount: clipIds.length, clipIds, workspaceId };
  }

  async bulkDelete(userId: string, dto: BulkDeleteClipsDto): Promise<BulkDeleteClipsResponse> {
    const ids = uniqueClipIds(dto.clipIds);
    const clips = await this.prisma.clip.findMany({
      where: { id: { in: ids }, job: { userId } },
      select: { id: true, filePath: true },
    });
    const ownedIds = new Set(clips.map((clip) => clip.id));
    const clipIds = ids.filter((id) => ownedIds.has(id));
    const paths = clips.map((clip) => this.clipPath(clip));
    for (const absolutePath of paths) await this.unlinkVideo(absolutePath);
    if (clipIds.length) {
      await this.prisma.clip.deleteMany({ where: { id: { in: clipIds }, job: { userId } } });
      await Promise.all(clips.map((clip) => this.removeClipArtwork(clip)));
    }
    return { deletedCount: clipIds.length, clipIds };
  }

  async stream(
    id: string,
    rangeHeader: string | undefined,
    res: Response,
    userId: string,
  ): Promise<void> {
    const { absolutePath, size, mimeType } = await this.resolve(id, userId);

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('Content-Type', mimeType);

    if (!rangeHeader) {
      res.setHeader('Content-Length', size);
      this.send(absolutePath, res);
      return;
    }

    const range = parseRange(rangeHeader, size);

    if (range === 'invalid') {
      res.setHeader('Content-Range', `bytes */${size}`);
      res.status(416).end();
      return;
    }

    if (!range) {
      // Range yang tidak didukung (mis. multi-range) diabaikan; kirim file utuh.
      res.setHeader('Content-Length', size);
      this.send(absolutePath, res);
      return;
    }

    res.status(206);
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    res.setHeader('Content-Length', range.end - range.start + 1);
    this.send(absolutePath, res, range.start, range.end);
  }

  async thumbnail(id: string, res: Response, userId: string): Promise<void> {
    const clip = await this.prisma.clip.findFirst({
      where: { id, deletedAt: null, job: { userId } },
      select: { filePath: true },
    });
    const thumbnail = clip && await findHookThumbnail(this.config.clipsDir, clip.filePath);
    if (!thumbnail) throw new NotFoundException(`Thumbnail clip ${id} tidak tersedia.`);

    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Content-Length', thumbnail.size);
    res.setHeader('Cache-Control', 'private, no-cache');
    this.send(thumbnail.absolutePath, res);
  }

  async download(id: string, res: Response, userId: string): Promise<void> {
    const { clip, absolutePath, size, mimeType } = await this.resolve(
      id,
      userId,
    );

    if (!clip.downloadedAt) {
      await this.prisma.clip.updateMany({
        where: { id, downloadedAt: null },
        data: { downloadedAt: new Date() },
      });
    }

    await this.demo?.recordEvent(userId, 'clip_downloaded', { clipId: id });

    const filename = buildFilename(clip);

    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Length', size);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    this.send(absolutePath, res);
  }

  /** Hapus clip milik user: file di CLIPS_DIR (ENOENT diabaikan) lalu baris DB. */
  async remove(id: string, userId: string): Promise<void> {
    const clip = await this.prisma.clip.findFirst({
      where: { id, job: { userId } },
    });
    if (!clip) throw new NotFoundException(`Clip ${id} tidak ditemukan.`);

    const absolutePath = this.clipPath(clip);
    await this.unlinkVideo(absolutePath);
    await this.prisma.clip.deleteMany({ where: { id, job: { userId } } });
    await this.removeClipArtwork(clip);
  }

  private async unlinkVideo(absolutePath: string): Promise<void> {
    try {
      await unlink(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private async removeClipArtwork(clip: Pick<Clip, 'id' | 'filePath'>): Promise<void> {
    const thumbnail = resolveClipPath(this.config.clipsDir, hookThumbnailFilePath(clip.filePath));
    if (thumbnail) await unlink(thumbnail).catch(() => undefined);
    await rm(path.join(this.config.clipsDir, 'covers', clip.id), { recursive: true, force: true }).catch(() => undefined);
  }

  /** Path selalu dibentuk dari id database, lalu diverifikasi tetap di dalam CLIPS_DIR. */
  private clipPath(clip: Pick<Clip, 'id' | 'filePath'>): string {
    const target = resolveClipPath(this.config.clipsDir, clip.filePath);
    if (!target) {
      throw new NotFoundException(`Clip ${clip.id} tidak ditemukan.`);
    }
    return target;
  }

  private send(
    absolutePath: string,
    res: Response,
    start?: number,
    end?: number,
  ): void {
    const file = createReadStream(
      absolutePath,
      start === undefined ? undefined : { start, end },
    );

    res.on('close', () => file.destroy());
    file.on('error', () => {
      if (!res.headersSent) res.status(404).end();
      else res.destroy();
    });
    file.pipe(res);
  }

  /** Path selalu dibentuk dari id database, lalu diverifikasi tetap di dalam CLIPS_DIR. */
  private async resolve(id: string, userId: string): Promise<ResolvedClip> {
    const clip = await this.prisma.clip.findFirst({
      where: { id, job: { userId } },
    });
    if (!clip || clip.deletedAt) {
      throw new NotFoundException(`Clip ${id} tidak ditemukan.`);
    }

    const absolutePath = this.clipPath(clip);

    let size: number;
    try {
      const stats = await stat(absolutePath);
      if (!stats.isFile()) throw new Error('not a file');
      size = stats.size;
    } catch {
      throw new NotFoundException(`File clip ${id} tidak tersedia.`);
    }

    return {
      clip,
      absolutePath,
      size,
      mimeType: MIME_BY_EXT[path.extname(absolutePath).toLowerCase()] ?? 'application/octet-stream',
    };
  }
}

interface ByteRange {
  start: number;
  end: number;
}

/** `bytes=0-99`, `bytes=100-`, `bytes=-500`. Range ganda diabaikan (null). */
export function parseRange(header: string, size: number): ByteRange | 'invalid' | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return null;

  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return 'invalid';

  let start: number;
  let end: number;

  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (suffix === 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1);
  }

  if (start >= size || start > end) return 'invalid';

  return { start, end };
}

/** Nama file dari judul clip; semua karakter di luar ASCII aman diganti '-'. */
function buildFilename(clip: Clip): string {
  const ext = path.extname(clip.filePath).toLowerCase() || '.mp4';
  const base = clip.title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9._ -]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[-. ]+|[-. ]+$/g, '')
    .slice(0, 80);

  return `${base || clip.id}${ext}`;
}
