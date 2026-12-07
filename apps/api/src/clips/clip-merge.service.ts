import {
  BadRequestException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { randomUUID } from 'node:crypto';
import { realpath, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Job, Queue, QueueEvents } from 'bullmq';
import { z } from 'zod';
import {
  ASPECT_RATIOS, CLIP_MERGE_MAX, CLIP_MERGE_MIN, CLIP_MERGE_TITLE_MAX,
  type MergeClipsStartResponse, type MergeClipsStatusResponse, type UserRole,
} from '@clipper/shared';
import { AppConfig } from '../config/app-config.service';
import { PrismaService } from '../prisma/prisma.service';
import { CLIP_MERGE_JOB_PREFIX, QUEUE_EVENTS, QUEUE_NAME } from '../queue/queue.constants';
import { resolveClipPath } from './clip-path';
import { CLIP_LIST_SELECT, serializeClipListItem } from './clips.service';

const MERGE_TTL_MS = 30 * 60 * 1000;
const MERGE_FAILED = 'Tidak dapat menggabungkan klip.';
const mergeRequest = z.object({
  clipIds: z.array(z.string().trim().min(1)).min(CLIP_MERGE_MIN).max(CLIP_MERGE_MAX)
    .refine((ids) => new Set(ids).size === ids.length, 'clipIds must be unique'),
  title: z.string().trim().max(CLIP_MERGE_TITLE_MAX).refine((title) => !title.includes('\0')).optional(),
  workspaceId: z.string().min(1).nullable().optional(),
});

type MergeJob = { inputs: string[]; output: string };
const mergeResult = z.object({
  filePath: z.string(),
  durationSec: z.number().finite().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  aspectRatio: z.enum(ASPECT_RATIOS),
});
type MergeState = { userId: string; updatedAt: number; response: MergeClipsStatusResponse };

@Injectable()
export class ClipMergeService {
  private readonly logger = new Logger(ClipMergeService.name);
  private readonly merges = new Map<string, MergeState>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    @InjectQueue(QUEUE_NAME) private readonly queue: Queue<MergeJob, unknown>,
    @Inject(QUEUE_EVENTS) private readonly events: QueueEvents,
  ) {}

  async start(userId: string, role: UserRole, body: unknown): Promise<MergeClipsStartResponse> {
    if (role === 'demo') throw new ForbiddenException('Penggabungan klip tidak tersedia di mode demo.');
    const request = mergeRequest.safeParse(body);
    if (!request.success) {
      throw new BadRequestException(request.error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`));
    }
    const { clipIds, title, workspaceId } = request.data;
    const sources = await this.prisma.clip.findMany({
      where: { id: { in: clipIds }, deletedAt: null, job: { userId, status: 'done' } },
      select: { id: true, workspaceId: true, filePath: true },
    });
    if (sources.length !== clipIds.length) throw new NotFoundException('Klip tidak ditemukan.');
    const byId = new Map(sources.map((clip) => [clip.id, clip]));
    let targetWorkspace = workspaceId;
    if (workspaceId === undefined) {
      const common = sources[0].workspaceId;
      targetWorkspace = sources.every((clip) => clip.workspaceId === common) ? common : null;
    } else if (workspaceId !== null && !await this.prisma.workspace.findUnique({
      where: { id: workspaceId, userId }, select: { id: true },
    })) {
      throw new NotFoundException('Workspace tidak ditemukan.');
    }
    const inputs = await Promise.all(clipIds.map(async (id) => {
      const source = byId.get(id);
      const absolute = source && await this.clipFile(source.filePath);
      if (!absolute) throw new NotFoundException('File klip tidak ditemukan.');
      return path.relative(this.config.clipsDir, absolute);
    }));

    this.prune();
    const mergeId = randomUUID();
    const jobId = randomUUID();
    const clipId = randomUUID();
    const output = `${jobId}/${clipId}.mp4`;
    const response = { mergeId, status: 'merging' } as const;
    const state: MergeState = { userId, updatedAt: Date.now(), response };
    this.merges.set(mergeId, state);
    try {
      const job = await this.queue.add('merge-clips', { inputs, output }, {
        jobId: `${CLIP_MERGE_JOB_PREFIX}${mergeId}`,
        lifo: true,
        attempts: 1,
        removeOnComplete: { age: 3600 },
        removeOnFail: { age: 3600 },
      });
      void this.finish(job, state, jobId, clipId, targetWorkspace ?? null, title || 'Merged clips');
    } catch (error) {
      this.merges.delete(mergeId);
      this.logger.warn(`Cannot queue merge ${mergeId}: ${String(error)}`);
      throw new ServiceUnavailableException('Tidak dapat memasukkan penggabungan klip ke antrean.');
    }
    return response;
  }

  status(userId: string, mergeId: string): MergeClipsStatusResponse {
    this.prune();
    const state = this.merges.get(mergeId);
    if (state?.userId !== userId) throw new NotFoundException('Penggabungan klip tidak ditemukan.');
    return state.response;
  }

  private prune() {
    const cutoff = Date.now() - MERGE_TTL_MS;
    for (const [id, state] of this.merges) {
      if (state.response.status !== 'merging' && state.updatedAt < cutoff) this.merges.delete(id);
    }
  }

  private async clipFile(file: string): Promise<string | null> {
    const absolute = resolveClipPath(this.config.clipsDir, file);
    if (!absolute) return null;
    try {
      const [root, resolved] = await Promise.all([realpath(this.config.clipsDir), realpath(absolute)]);
      if (resolved === root || !resolveClipPath(root, resolved)) return null;
      const stats = await stat(resolved);
      return stats.isFile() && stats.size > 0 ? absolute : null;
    } catch {
      return null;
    }
  }

  private async finish(
    job: Job<MergeJob, unknown>, state: MergeState, jobId: string, clipId: string, workspaceId: string | null, title: string,
  ) {
    const { userId, response: { mergeId } } = state;
    const filePath = job.data.output;
    let completed = false;
    try {
      const value = await job.waitUntilFinished(this.events);
      completed = true;
      const result = mergeResult.parse(value);
      if (result.filePath !== filePath || !await this.clipFile(filePath)) throw new Error('Invalid merge output');
      const { aspectRatio, durationSec } = result;
      const clip = await this.prisma.$transaction(async (tx) => {
        await tx.job.create({ data: {
          id: jobId, userId, workspaceId, url: 'Merged clips', mode: 'manual', status: 'done', stage: 'save',
          progress: 100, clipCount: 1, targetDurationSec: Math.max(1, Math.round(durationSec)), aspectRatio, finishedAt: new Date(),
        } });
        const { downloadedAt, deletedAt, ...row } = await tx.clip.create({
          data: { id: clipId, jobId, workspaceId, title, startSec: 0, endSec: durationSec, filePath },
          select: { ...CLIP_LIST_SELECT, downloadedAt: true, deletedAt: true },
        });
        const item = serializeClipListItem(row, null);
        return {
          ...item, createdAt: item.createdAt.toISOString(), downloadedAt: downloadedAt?.toISOString() ?? null,
          deletedAt: deletedAt?.toISOString() ?? null, job: { ...item.job, aspectRatio },
          remoteClipId: null, remoteApiBaseUrl: null,
        };
      });
      state.response = { mergeId, status: 'done', clipId, jobId, clip };
    } catch (error) {
      if (completed || await job.getState().catch(() => 'unknown') === 'failed') {
        const output = await this.clipFile(filePath);
        if (output) await unlink(output).catch(() => undefined);
      }
      this.logger.warn(`Merge ${mergeId} failed: ${String(error)}`);
      state.response = { mergeId, status: 'failed', error: MERGE_FAILED };
    }
    state.updatedAt = Date.now();
  }
}
