import {
  BadRequestException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { realpath, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Job, Queue, QueueEvents } from 'bullmq';
import { z } from 'zod';
import {
  ASPECT_RATIOS, CLIP_MERGE_HOOK_TEXT_MAX, CLIP_MERGE_MAX, CLIP_MERGE_MIN, CLIP_MERGE_TITLE_MAX,
  DEFAULT_HOOK_MOTION, DEFAULT_HOOK_TEMPLATE, DEFAULT_MERGE_INTRO_HOOK_MODE, HOOK_INTRO_DURATION_MS,
  HOOK_MOTION_PRESETS, HOOK_TEMPLATES, MERGE_INTRO_HOOK_MODES, normalizeHookTemplate,
  type HookDisplayMode, type HookMotionPair, type HookOverlayDuration, type HookTemplate,
  type MergeClipsStartResponse, type MergeClipsStatusResponse, type UserRole,
} from '@clipper/shared';
import { AppConfig } from '../config/app-config.service';
import { PrismaService } from '../prisma/prisma.service';
import { CLIP_MERGE_JOB_PREFIX, QUEUE_EVENTS, QUEUE_NAME, setCancelFlag } from '../queue/queue.constants';
import { readClipHookSettings } from './clip-hook-settings';
import {
  MERGED_CLIPS_URL,
  buildMergedMasterSource,
  hookThumbnailFilePath,
  publishMergedMasterFile,
  removeMergedMasterFile,
  resolveClipPath,
} from './clip-path';
import { CLIP_LIST_SELECT, serializeClipListItem } from './clips.service';

const MERGE_TTL_MS = 30 * 60 * 1000;
const MERGE_TIMEOUT_MS = 10 * 60 * 1000;
const MERGE_FAILED = 'Tidak dapat menggabungkan klip.';
const MERGE_TIMED_OUT = 'Penggabungan klip melewati batas waktu. Coba lagi.';
const mergeRequest = z.object({
  clipIds: z.array(z.string().trim().min(1)).min(CLIP_MERGE_MIN).max(CLIP_MERGE_MAX)
    .refine((ids) => new Set(ids).size === ids.length, 'clipIds must be unique'),
  title: z.string().trim().max(CLIP_MERGE_TITLE_MAX).refine((title) => !title.includes('\0')).optional(),
  workspaceId: z.string().min(1).nullable().optional(),
  introHookMode: z.enum(MERGE_INTRO_HOOK_MODES).default(DEFAULT_MERGE_INTRO_HOOK_MODE),
  hookText: z.string().trim().max(CLIP_MERGE_HOOK_TEXT_MAX).refine((text) => !text.includes('\0')).nullish(),
  hookTemplate: z.enum(HOOK_TEMPLATES).default(DEFAULT_HOOK_TEMPLATE),
  hookMotion: z.object({ entrance: z.enum(HOOK_MOTION_PRESETS), exit: z.enum(HOOK_MOTION_PRESETS) }).default(DEFAULT_HOOK_MOTION),
});

type IntroHook = { text: string; template: HookTemplate; motion: HookMotionPair };
type OutputHook = IntroHook & { mode: HookDisplayMode; overlayDuration?: HookOverlayDuration };
type MergeJob = {
  inputs: { path: string; trimStartSec: number }[];
  output: string;
  newHook?: IntroHook;
  copyPosterFrom?: string;
};
const mergeResult = z.object({
  filePath: z.string(),
  durationSec: z.number().finite().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  aspectRatio: z.enum(ASPECT_RATIOS),
  firstTrimmed: z.boolean(),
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
    const { clipIds, title, workspaceId, introHookMode, hookText, hookTemplate, hookMotion } = request.data;
    const sources = await this.prisma.clip.findMany({
      where: { id: { in: clipIds }, deletedAt: null, job: { userId, status: 'done' } },
      select: {
        id: true, title: true, workspaceId: true, filePath: true, hookText: true, editorSettings: true,
        job: { select: {
          url: true, hookBanner: true, hookDisplayMode: true, hookTemplate: true, hookMotionEntrance: true,
          hookMotionExit: true, hookOverlayDuration: true,
        } },
      },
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
    const newHook = hookText ? { text: hookText, template: hookTemplate, motion: hookMotion } : undefined;
    const stripAll = Boolean(newHook) || introHookMode === 'strip_all';
    const prepared = await Promise.all(clipIds.map(async (id, index) => {
      const source = byId.get(id);
      if (!source) throw new NotFoundException('Klip tidak ditemukan.');
      const absolute = await this.clipFile(source.filePath);
      if (!absolute) throw new NotFoundException('File klip tidak ditemukan.');
      const rawEditor = source.editorSettings as {
        settings?: { hookTemplate?: unknown; start?: number; primarySegments?: Array<{ startSec?: number }> | null };
      } | null;
      const firstCutStart = rawEditor?.settings?.primarySegments?.[0]?.startSec ?? rawEditor?.settings?.start ?? 0;
      let settings = readClipHookSettings(source.editorSettings, source.job);
      const retainsBakedMergeHook =
        !settings.hookBanner &&
        source.job.url === MERGED_CLIPS_URL &&
        source.job.hookBanner &&
        firstCutStart < 0.05;
      if (retainsBakedMergeHook) {
        settings = readClipHookSettings(null, source.job);
      }
      const explicitText = source.hookText?.trim();
      // NULL hook text rendered the title fallback; empty string is an explicit editor override that suppresses it.
      const fallbackText = source.hookText === null && settings.hookDisplayMode === 'intro_card'
        ? (source.title ?? '').trim()
        : '';
      const text = explicitText || fallbackText;
      const templateSource = retainsBakedMergeHook ? source.job.hookTemplate : (rawEditor?.settings?.hookTemplate ?? source.job.hookTemplate);
      const hook: OutputHook | undefined = settings.hookBanner && text ? {
        text, template: normalizeHookTemplate(templateSource),
        motion: settings.hookMotion, mode: settings.hookDisplayMode, overlayDuration: settings.hookOverlayDuration,
      } : undefined;
      const trimIntro = hook?.mode === 'intro_card' && (stripAll || index > 0);
      return { input: { path: path.relative(this.config.clipsDir, absolute), trimStartSec: trimIntro ? HOOK_INTRO_DURATION_MS / 1000 : 0 }, hook };
    }));
    const plannedHook: OutputHook | undefined = newHook ? { ...newHook, mode: 'intro_card' } : prepared[0].hook;
    const poster = !newHook && plannedHook && await this.clipFile(hookThumbnailFilePath(prepared[0].input.path));
    const copyPosterFrom = poster ? path.relative(this.config.clipsDir, poster) : undefined;

    this.prune();
    const mergeId = randomUUID();
    const jobId = randomUUID();
    const clipId = randomUUID();
    const output = `${jobId}/${clipId}.mp4`;
    const response = { mergeId, status: 'merging' } as const;
    const state: MergeState = { userId, updatedAt: Date.now(), response };
    this.merges.set(mergeId, state);
    try {
      const job = await this.queue.add('merge-clips', { inputs: prepared.map(({ input }) => input), output, newHook, copyPosterFrom }, {
        jobId: `${CLIP_MERGE_JOB_PREFIX}${mergeId}`,
        lifo: true,
        attempts: 1,
        removeOnComplete: { age: 3600 },
        removeOnFail: { age: 3600 },
      });
      void this.finish(job, state, jobId, clipId, targetWorkspace ?? null, title || 'Merged clips', plannedHook);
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
    plannedHook: OutputHook | undefined,
  ) {
    const { userId, response: { mergeId } } = state;
    const filePath = job.data.output;
    let completed = false;
    try {
      const value = await job.waitUntilFinished(this.events, MERGE_TIMEOUT_MS);
      completed = true;
      const result = mergeResult.parse(value);
      if (result.filePath !== filePath || !await this.clipFile(filePath)) throw new Error('Invalid merge output');
      const { aspectRatio, durationSec } = result;
      const hook = result.firstTrimmed && !job.data.newHook ? undefined : plannedHook;
      await publishMergedMasterFile(this.config.clipsDir, jobId, filePath);
      const clip = await this.prisma.$transaction(async (tx) => {
        await tx.job.create({ data: {
          id: jobId, userId, workspaceId, url: MERGED_CLIPS_URL, mode: 'manual', status: 'done', stage: 'save',
          progress: 100, clipCount: 1, targetDurationSec: Math.max(1, Math.round(durationSec)), aspectRatio,
          reframe: 'black_bars', captions: false, normalizeAudio: false,
          primarySource: buildMergedMasterSource(durationSec) as unknown as Prisma.InputJsonValue,
          finishedAt: new Date(),
          hookBanner: !!hook, hookDisplayMode: hook?.mode, hookTemplate: hook?.template,
          hookMotionEntrance: hook?.motion.entrance, hookMotionExit: hook?.motion.exit, hookOverlayDuration: hook?.overlayDuration,
        } });
        const { downloadedAt, deletedAt, ...row } = await tx.clip.create({
          data: { id: clipId, jobId, workspaceId, title, startSec: 0, endSec: durationSec, filePath, hookText: hook?.text ?? null },
          select: { ...CLIP_LIST_SELECT, downloadedAt: true, deletedAt: true },
        });
        const item = serializeClipListItem(row, null);
        return {
          ...item, createdAt: item.createdAt.toISOString(), downloadedAt: downloadedAt?.toISOString() ?? null,
          deletedAt: deletedAt?.toISOString() ?? null, job: { ...item.job, aspectRatio },
          remoteClipId: null, remoteApiBaseUrl: null,
          hookTemplate: hook?.template ?? DEFAULT_HOOK_TEMPLATE,
        };
      });
      state.response = { mergeId, status: 'done', clipId, jobId, clip };
      state.updatedAt = Date.now();
    } catch (error) {
      const timedOut = error instanceof Error && error.message.startsWith('Job wait merge-clips timed out before finishing');
      state.response = { mergeId, status: 'failed', error: timedOut ? MERGE_TIMED_OUT : MERGE_FAILED };
      state.updatedAt = Date.now();
      this.logger.warn(`Merge ${mergeId} failed: ${String(error)}`);
      if (timedOut && job.id) {
        const id = job.id;
        await this.queue.client.then((client) => setCancelFlag(client, id)).catch(() => undefined);
      }
      const jobState = completed ? 'completed' : await job.getState().catch(() => 'unknown');
      if (jobState === 'completed' || jobState === 'failed') {
        await removeMergedMasterFile(this.config.clipsDir, jobId);
        await Promise.all([filePath, hookThumbnailFilePath(filePath)].map(async (file) => {
          const output = await this.clipFile(file);
          if (output) await unlink(output).catch(() => undefined);
        }));
      }
    }
  }
}
