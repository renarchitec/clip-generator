import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { createReadStream } from 'node:fs';
import { rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Response } from 'express';
import { JobStatus, type Clip, type Prisma } from '@prisma/client';
import { normalizeHookMotion } from '@clipper/shared';
import { AppConfig } from '../config/app-config.service';
import { DemoService } from '../demo/demo.service';
import { PrismaService } from '../prisma/prisma.service';
import { latestPerAccount } from '../publish/publish-helpers';
import { sanitizePlatformCaptions } from '../queue/clip-social';
import { findHookThumbnail, hookThumbnailFilePath, resolveClipPath } from './clip-path';
import { CLIP_PUBLICATION_SELECT } from './clip-publications';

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

const CLIP_LIST_SELECT = {
  id: true,
  title: true,
  startSec: true,
  endSec: true,
  caption: true,
  hashtags: true,
  platformCaptions: true,
  viralScore: true,
  hookText: true,
  editorSettings: true,
  createdAt: true,
  job: { select: { id: true, url: true, aspectRatio: true, hookBanner: true, hookMotionEntrance: true, hookMotionExit: true } },
  publications: CLIP_PUBLICATION_SELECT,
} as const;

type ClipListRow = Prisma.ClipGetPayload<{ select: typeof CLIP_LIST_SELECT }>;

function serializeClipListItem({ publications, editorSettings, ...clip }: ClipListRow) {
  const { hookBanner, hookMotionEntrance, hookMotionExit, ...job } = clip.job;
  const settings = (editorSettings as { settings?: { aspectRatio?: string; hookBanner?: boolean; hookMotion?: unknown } } | null)?.settings;
  return {
    ...clip,
    job: { ...job, aspectRatio: settings?.aspectRatio ?? job.aspectRatio },
    hookBanner: settings?.hookBanner ?? hookBanner,
    hookMotion: normalizeHookMotion(settings?.hookMotion ?? { entrance: hookMotionEntrance, exit: hookMotionExit }),
    platformCaptions: sanitizePlatformCaptions(clip.platformCaptions),
    publications: latestPerAccount(publications),
  };
}

@Injectable()
export class ClipsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    @Optional() private readonly demo?: DemoService,
  ) {}

  /**
   * Daftar klip siap milik user dengan pagination & pencarian (judul / URL sumber).
   * Limit di-clamp 1..48 (default 24); page di-clamp 1..totalPages.
   */
  async list(
    userId: string,
    params: { page?: number; limit?: number; search?: string } = {},
  ) {
    const requestedPage = Math.max(1, Math.trunc(params.page || 1));
    const limit = Math.min(Math.max(Math.trunc(params.limit || 24), 1), 48);
    const search = params.search?.trim() || '';

    const where: Prisma.ClipWhereInput = {
      deletedAt: null,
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

    const total = await this.prisma.clip.count({ where });
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(requestedPage, totalPages);

    if (total === 0) {
      return { items: [], total: 0, page: 1, limit, totalPages: 1 };
    }

    const clips = await this.prisma.clip.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
      select: CLIP_LIST_SELECT,
    });

    return {
      items: clips.map(serializeClipListItem),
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
    return serializeClipListItem(clip);
  }

  /**
   * Klip siap terbaru milik user lintas job (job status done) untuk grid beranda.
   * Limit di-clamp 1..24; default 8.
   */
  async recent(userId: string, limit = 8) {
    const take = Math.min(Math.max(Math.trunc(limit) || 8, 1), 24);
    const clips = await this.prisma.clip.findMany({
      where: { deletedAt: null, job: { userId, status: JobStatus.done } },
      orderBy: { createdAt: 'desc' },
      take,
      select: CLIP_LIST_SELECT,
    });
    return clips.map(serializeClipListItem);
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

    try {
      await unlink(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    await this.prisma.clip.deleteMany({ where: { id, job: { userId } } });
    const thumbnail = resolveClipPath(this.config.clipsDir, hookThumbnailFilePath(clip.filePath));
    if (thumbnail) await unlink(thumbnail).catch(() => undefined);
    await rm(path.join(this.config.clipsDir, 'covers', clip.id), { recursive: true, force: true }).catch(() => undefined);
  }

  /** Path selalu dibentuk dari id database, lalu diverifikasi tetap di dalam CLIPS_DIR. */
  private clipPath(clip: Clip): string {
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
