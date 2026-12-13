import { BadRequestException, HttpException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { YtdlpCookiesService } from '../ytdlp-cookies/ytdlp-cookies.service';
import { InjectQueue } from '@nestjs/bullmq';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import type { Response } from 'express';
import { Queue } from 'bullmq';
import type { FrameJobData, FrameStatus } from '@clipper/shared';
import { isLayeredFreeCropInput, normalizeCaptionStyle, normalizeFreeCrop } from '@clipper/shared';
import { AppConfig } from '../config/app-config.service';
import { resolveClipPath } from '../clips/clip-path';
import { MediaResolverService } from '../media/media-resolver.service';
import { FRAME_QUEUE_NAME } from '../queue/queue.constants';
import { CreateFrameDto } from './dto/create-frame.dto';

const FRAME_TTL_SECONDS = 3600;

@Injectable()
export class FramesService {
  constructor(
    private readonly config: AppConfig,
    @InjectQueue(FRAME_QUEUE_NAME) private readonly queue: Queue<FrameJobData>,
    private readonly mediaResolver: MediaResolverService,
    @Optional() private readonly ytdlpCookies?: YtdlpCookiesService,
  ) {}

  private async cookiesFor(userId: string): Promise<{ ytdlpCookiesEnc?: string }> {
    return (await this.ytdlpCookies?.payload(userId)) ?? {};
  }

  async create(dto: CreateFrameDto, userId: string) {
    const active = await this.queue.getJobs(['waiting', 'active']);
    if (active.some((job) => job.data?.userId === userId)) {
      throw new HttpException('Frame preview masih sedang diproses.', 429);
    }
    const id = randomUUID();
    const aspectRatio = dto.aspectRatio;
    const twoSpeakers = aspectRatio === '9:16' ? (dto.twoSpeakers ?? false) : false;
    const facecam = aspectRatio === '9:16' && !twoSpeakers ? (dto.facecam ?? false) : false;
    const { url, primarySource } = await this.mediaResolver.resolvePrimarySource(userId, dto.url, dto.primarySource);
    const splitScreen = await this.mediaResolver.resolveSplitScreen(userId, dto.splitScreen, {
      aspectRatio, twoSpeakers: dto.twoSpeakers, facecam: dto.facecam,
    });
    const normalizedFreeCrop = normalizeFreeCrop(dto.freeCrop);
    if (isLayeredFreeCropInput(dto.freeCrop) && normalizedFreeCrop === null) {
      throw new BadRequestException('freeCrop layers must contain 1-4 valid normalized rectangles within [0, 1].');
    }
    const data: FrameJobData = {
      url, primarySource, splitScreen, atSec: dto.atSec, aspectRatio, liveStreamId: dto.liveStreamId,
      reframe: dto.reframe, freeCrop: normalizedFreeCrop, twoSpeakers, facecam, captions: dto.captions ?? true,
      hookBanner: dto.hookBanner ?? false,
      captionSample: 'Sample caption', captionStyle: normalizeCaptionStyle(dto.captionStyle), outPath: `.frames/${id}.jpg`, userId,
    };
    if (dto.sourcePreview) {
      data.sourcePreview = true;
      data.outPath = `.frames/${id}.mp4`;
    }
    Object.assign(data, await this.cookiesFor(userId));
    await this.queue.add('frame', data, { jobId: id, attempts: 1,
      removeOnComplete: { age: FRAME_TTL_SECONDS }, removeOnFail: { age: FRAME_TTL_SECONDS } });
    return { id };
  }

  async findOne(id: string, userId: string) {
    const job = await this.ownedJob(id, userId);
    const state = await job.getState();
    const result = parseResult(job.returnvalue);
    return { id, status: toStatus(state),
      ...(state === 'failed' ? { error: job.failedReason || 'Frame gagal tanpa alasan yang dilaporkan.' } : {}),
      ...(result.width !== undefined ? { width: result.width } : {}),
      ...(result.height !== undefined ? { height: result.height } : {}),
      ...(result.sourceWidth !== undefined ? { sourceWidth: result.sourceWidth } : {}),
      ...(result.sourceHeight !== undefined ? { sourceHeight: result.sourceHeight } : {}),
      atSec: job.data.atSec,
      ...(state === 'completed' ? (job.data.sourcePreview
        ? { videoUrl: `/api/frames/${id}/video` }
        : { imageUrl: `/api/frames/${id}/image` }) : {}),
    };
  }

  async image(id: string, userId: string, res: Response): Promise<void> {
    const job = await this.ownedJob(id, userId);
    if (job.data.sourcePreview) throw new NotFoundException();
    const absolutePath = resolveClipPath(this.config.clipsDir, `.frames/${id}.jpg`);
    if (!absolutePath) throw new NotFoundException(`Frame ${id} tidak ditemukan.`);
    try { await access(absolutePath); } catch { throw new NotFoundException(`Frame ${id} tidak ditemukan.`); }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    createReadStream(absolutePath).pipe(res);
  }

  async video(id: string, userId: string, res: Response): Promise<void> {
    const job = await this.ownedJob(id, userId);
    const path = resolveClipPath(this.config.clipsDir, `.frames/${id}.mp4`);
    if (!job.data.sourcePreview || !path) throw new NotFoundException();
    try { await access(path); } catch { throw new NotFoundException(); }
    res.sendFile(path, {
      dotfiles: 'allow',
      maxAge: FRAME_TTL_SECONDS * 1000,
      headers: { 'Cache-Control': 'private, max-age=3600' },
    });
  }

  private async ownedJob(id: string, userId: string) {
    const job = await this.queue.getJob(id);
    if (!job || job.data?.userId !== userId) throw new NotFoundException(`Frame ${id} tidak ditemukan.`);
    return job;
  }
}
function toStatus(state: string): FrameStatus { if (state === 'completed') return 'done'; if (state === 'failed') return 'failed'; if (state === 'active') return 'running'; return 'queued'; }
function parseResult(value: unknown): { width?: number; height?: number; sourceWidth?: number; sourceHeight?: number } {
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return {}; } }
  if (!value || typeof value !== 'object') return {};
  const { width, height, sourceWidth, sourceHeight } = value as Record<string, unknown>;
  return {
    ...(typeof width === 'number' ? { width } : {}),
    ...(typeof height === 'number' ? { height } : {}),
    ...(typeof sourceWidth === 'number' ? { sourceWidth } : {}),
    ...(typeof sourceHeight === 'number' ? { sourceHeight } : {}),
  };
}
