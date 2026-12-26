import { normalizeHookTemplate } from '@clipper/shared';
import { YtdlpCookiesService } from '../ytdlp-cookies/ytdlp-cookies.service';
import { normalizeBulkJobId } from './dto/set-job-workspace.dto';
import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { JobStatus, Prisma, type Job } from '@prisma/client';
import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type {
  AspectRatio,
  BulkDeleteJobsResponse,
  CaptionLanguage,
  CaptionStyle,
  ClipActiveRenderSummary,
  JobData,
  ManualRange,
  PrimaryMediaSource,
  SplitScreenConfig,
  ReframeMode,
  SourceChannelInfo,
  SourceWatermarkConfig,
  TranscriptSource,
  UserRole,
} from '@clipper/shared';
import {
  DEFAULT_ASPECT,
  DEFAULT_CAPTION_LANGUAGE,
  DEFAULT_HOOK_DISPLAY_MODE,
  DEFAULT_HOOK_OVERLAY_DURATION,
  DEFAULT_REFRAME,
  DEFAULT_TRANSCRIPT_SOURCE,
  LEGACY_HOOK_DISPLAY_MODE,
  editorEffectiveCuts,
  isLayeredFreeCropInput,
  normalizeCaptionStyle,
  normalizeCustomHashtags,
  normalizeFreeCrop,
  normalizeHookMotion,
  normalizeSourceWatermark,
} from '@clipper/shared';
import { BriefHistoryService } from '../briefs/brief-history.service';
import { ClipEditorService } from '../clips/clip-editor.service';
import { workspaceScopeId } from '../clips/clip-editor-source.service';
import { readClipHookSettings } from '../clips/clip-hook-settings';
import { primarySegmentsSchema, splitPartsSchema, validateAndNormalizeSplitParts, validSecondarySourceEnd } from '../clips/clip-editor-settings';
import { hookThumbnailFilePath, removeMergedMasterFile, resolveClipPath } from '../clips/clip-path';
import { CLIP_PUBLICATION_SELECT } from '../clips/clip-publications';
import { demoClipReceipt, lockDemoAccount } from '../demo/demo-clip-quota';
import { isDemoRole } from '../demo/demo-policy';
import { DemoService } from '../demo/demo.service';
import { latestPerAccount } from '../publish/publish-helpers';
import { AppConfig } from '../config/app-config.service';
import { MediaResolverService } from '../media/media-resolver.service';
import { PrismaService } from '../prisma/prisma.service';
import { sanitizePlatformCaptions } from '../queue/clip-social';
import { JobEventsService, JobSnapshot } from '../queue/job-events.service';
import {
  bullJobIdForRun,
  cancelKey,
  clipFilePrefixForRun,
  computePendingClipsCount,
  QUEUE_NAME,
} from '../queue/queue.constants';
import { CreateJobDto } from './dto/create-job.dto';
import { UpdateJobDto } from './dto/update-job.dto';
import { fetchSourceChannelInfo, parseSourceInfoFromUrl, resolveSourceWatermarkForJob } from './source-info';
import { normalizeDescription } from './validation';
import { workspaceFilter } from '../workspaces/workspace-filter';
import { readClipEngagement, readEngagementSettings, readJobEngagement, selectionContext, selectionPayload } from '../workspaces/engagement-settings';
import { WatermarksService } from '../watermarks/watermarks.service';
import { OutrosService } from '../outros/outros.service';
import type { OutroJobPayload, StoredOutro } from '../outros/outro-helpers';
import {
  normalizeStoredWatermarks,
  serializeWatermarkValue,
  type StoredWatermark,
  type StoredWatermarkValue,
  type WatermarkJobPayload,
} from '../watermarks/watermark-helpers';

/** Payload worker memakai filePath + posisi, tanpa ID pustaka. */
type QueuedJobData = JobData & {
  watermark: WatermarkJobPayload | null;
  watermarks: WatermarkJobPayload[];
  outro: OutroJobPayload | null;
};

const includeJobClips = {
  clips: {
    orderBy: { createdAt: 'asc' },
    include: { publications: CLIP_PUBLICATION_SELECT },
  },
} as const;

const workspaceEngagementSelect = {
  hookDisplayMode: true,
  hookOverlayDuration: true,
  microPrompt: true,
  youtubeCategoryId: true,
} as const;

function persistEngagement(settings: ReturnType<typeof readJobEngagement>) {
  return {
    hookDisplayMode: settings.hookDisplayMode ?? null,
    hookOverlayDuration: settings.hookOverlayDuration ?? Prisma.DbNull,
    hookOverlayPosition: settings.hookOverlayPosition ?? null,
    microPrompt: settings.microPrompt ? { ...settings.microPrompt } : Prisma.DbNull,
    clipGoal: settings.clipGoal ?? null,
    workspaceContext: { ...settings.workspaceContext },
    youtubeCategoryId: settings.youtubeCategoryId ?? null,
  };
}

@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobEvents: JobEventsService,
    private readonly config: AppConfig,
    private readonly watermarks: WatermarksService,
    private readonly outros: OutrosService,
    private readonly briefHistory: BriefHistoryService,
    @InjectQueue(QUEUE_NAME) private readonly queue: Queue<JobData>,
    private readonly mediaResolver: MediaResolverService,
    @Optional() private readonly demo?: DemoService,
    @Optional() private readonly ytdlpCookies?: YtdlpCookiesService,
    @Optional() private readonly editor?: ClipEditorService,
  ) {}

  private async cookiesFor(userId: string): Promise<{ ytdlpCookiesEnc?: string }> {
    return (await this.ytdlpCookies?.payload(userId)) ?? {};
  }

  async create(dto: CreateJobDto, userId: string, role?: UserRole, retryOf?: Job) {
    const workspaceId = dto.workspaceId || null;
    const workspace = workspaceId ? await this.assertWorkspaceOwned(userId, workspaceId) : null;
    const defaultSettings = retryOf ?? workspace ?? await this.prisma.user.findUnique({
      where: { id: userId }, select: workspaceEngagementSelect,
    });
    const defaults = readEngagementSettings(defaultSettings ?? {});
    const workspaceContext = selectionContext(dto, retryOf?.workspaceContext ?? workspace?.preset);
    const engagement = {
      ...readEngagementSettings({
        hookDisplayMode: dto.hookDisplayMode ?? defaults.hookDisplayMode ??
          (retryOf ? LEGACY_HOOK_DISPLAY_MODE : DEFAULT_HOOK_DISPLAY_MODE),
        hookOverlayDuration: dto.hookOverlayDuration ?? defaults.hookOverlayDuration ?? DEFAULT_HOOK_OVERLAY_DURATION,
        hookOverlayPosition: dto.hookOverlayPosition === undefined ? retryOf?.hookOverlayPosition : dto.hookOverlayPosition,
        microPrompt: dto.microPrompt === undefined ? defaults.microPrompt : dto.microPrompt,
        youtubeCategoryId: dto.youtubeCategoryId === undefined ? defaults.youtubeCategoryId : dto.youtubeCategoryId,
      }),
      ...selectionPayload(workspaceContext, retryOf ? retryOf.clipGoal : dto.clipGoal),
    };
    const rawRanges = normalizeRanges(dto);
    const transcriptSource = dto.transcriptSource ?? DEFAULT_TRANSCRIPT_SOURCE;
    const renderClipCount = role === 'demo' ? rawRanges.length : dto.clipCount;

    const demoInput = {
      mode: dto.mode,
      transcriptSource,
      targetDurationSec: dto.targetDurationSec,
      ranges: rawRanges,
    };
    await this.demo?.assertJobAllowed(userId, role, demoInput);

    const description =
      dto.mode === 'auto' ? normalizeDescription(dto.description) : null;
    const reframe = dto.reframe ?? DEFAULT_REFRAME;
    const normalizedFreeCrop = normalizeFreeCrop(dto.freeCrop);
    if (isLayeredFreeCropInput(dto.freeCrop) && normalizedFreeCrop === null) {
      throw new BadRequestException('freeCrop layers must contain 1-4 valid normalized rectangles within [0, 1].');
    }
    const freeCrop = reframe === "free_crop" ? normalizedFreeCrop : null;
    const captions = dto.captions ?? true;
    const hookBanner = Boolean(dto.hookBanner ?? false);
    const hookMotion = normalizeHookMotion(dto.hookMotion);
    const normalizeAudio = dto.normalizeAudio ?? true;
    const captionStyle = captions ? normalizeCaptionStyle(dto.captionStyle) : null;
    const aspectRatio = dto.aspectRatio ?? DEFAULT_ASPECT;
    const { url, primarySource } = await this.mediaResolver.resolvePrimarySource(userId, dto.url, dto.primarySource);
    validateLiveJob(dto, url, primarySource);
    const splitScreen = await this.mediaResolver.resolveSplitScreen(userId, dto.splitScreen, {
      aspectRatio, twoSpeakers: dto.twoSpeakers, facecam: dto.facecam, allowPartialThreePanel: dto.mode === 'manual',
    });
    const validatedRanges = validateRangesSplitParts(rawRanges, splitScreen);
    const ranges = await this.mediaResolver.resolveThreePanelRanges(userId, validatedRanges, splitScreen);
    const captionLanguage = dto.captionLanguage ?? DEFAULT_CAPTION_LANGUAGE;
    const customHashtags = normalizeCustomHashtags(dto.customHashtags);
    // twoSpeakers hanya berlaku untuk 9:16; dinormalisasi false untuk 1:1/16:9.
    const twoSpeakers = aspectRatio === '9:16' ? (dto.twoSpeakers ?? false) : false;
    // facecam eksklusif dengan twoSpeakers; hanya berlaku untuk 9:16.
    const facecam =
      aspectRatio === '9:16' && !twoSpeakers ? (dto.facecam ?? false) : false;
    // Batas pemindaian sumber: null = durasi penuh; hanya dipakai mode auto.
    const maxSourceSec = dto.mode === 'auto' ? (dto.maxSourceSec ?? null) : null;
    // Cek kepemilikan dan simpan snapshot path dalam urutan layer.
    const storedWatermarks = await this.watermarks.resolveSettings(dto.watermark, userId);
    const persistedWatermark = serializeWatermarkValue(storedWatermarks);
    const sourceWatermark = await resolveSourceWatermarkForJob(
      dto.sourceWatermark,
      url,
      primarySource?.kind ?? 'url',
    );

    const storedOutro = await this.outros.resolveSettings(dto.outro, userId);

    const save = (db: Prisma.TransactionClient) => db.job.create({
      data: {
        url,
        workspaceId,
        liveStreamId: dto.liveStreamId ?? null,
        primarySource: primarySource ? (primarySource as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        splitScreen: splitScreen ? (splitScreen as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        description,
        mode: dto.mode,
        reframe,
        freeCrop: freeCrop ? (freeCrop as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        captions,
        twoSpeakers,
        aspectRatio,
        clipCount: renderClipCount,
        targetDurationSec: dto.targetDurationSec,
        maxSourceSec,
        facecam,
        hookBanner,
        hookTemplate: normalizeHookTemplate(dto.hookTemplate),
        hookMotionEntrance: hookMotion.entrance,
        hookMotionExit: hookMotion.exit,
        ...persistEngagement(engagement),
        normalizeAudio,
        captionLanguage,
        transcriptSource,
        customHashtags,
        captionStyle: captionStyle ? (captionStyle as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        ranges: ranges as unknown as Prisma.InputJsonValue,
        watermark: persistedWatermark
          ? (persistedWatermark as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
        sourceWatermark: sourceWatermark
          ? (sourceWatermark as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
        outro: storedOutro
          ? (storedOutro as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
        userId,
      },
    }).catch((error: unknown) => this.handleWorkspaceWriteError(error, workspaceId));

    const job = await (this.demo
      ? this.demo.persistRenderJob(userId, role, demoInput, save)
      : save(this.prisma));

    // Riwayat brief bersifat best-effort: gagal menyimpan tidak boleh menggagalkan job.
    if (description) {
      try {
        await this.briefHistory.record(userId, description);
      } catch (error) {
        this.logger.warn(
          `Gagal menyimpan riwayat brief: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const toPayload = (wm: StoredWatermark): WatermarkJobPayload => ({
      filePath: wm.filePath,
      ...(wm.mimeType ? { mimeType: wm.mimeType } : {}),
      x: wm.x,
      y: wm.y,
      scale: wm.scale,
      opacity: wm.opacity,
      ...(wm.chromaKey ? { chromaKey: wm.chromaKey } : {}),
    });
    const watermarks = storedWatermarks.map(toPayload);
    const watermark = watermarks[0] ?? null;

    const outro: OutroJobPayload | null = storedOutro
      ? {
          filePath: storedOutro.filePath,
          durationSec: storedOutro.durationSec,
        }
      : null;

    const data: QueuedJobData = {
      jobId: job.id,
      url,
      liveStreamId: dto.liveStreamId ?? null,
      primarySource,
      splitScreen,
      mode: dto.mode,
      reframe,
      freeCrop,
      captions,
      twoSpeakers,
      facecam,
      aspectRatio,
      description,
      captionLanguage,
      transcriptSource,
      ...engagement,
      customHashtags,
      captionStyle,
      maxSourceSec,
      params: {
        clipCount: renderClipCount,
        targetDurationSec: dto.targetDurationSec,
      },
      ranges,
      watermark,
      watermarks,
      sourceWatermark,
      outro,
      hookBanner,
      hookTemplate: normalizeHookTemplate(dto.hookTemplate),
      hookMotion,
      normalizeAudio,
    };

    try {
      await this.queue.add('clip', { ...data, editorSourceCacheScope: workspaceScopeId(userId), ...(await this.cookiesFor(userId)) }, {
        jobId: job.id,
        attempts: 1,
        removeOnComplete: false,
        removeOnFail: false,
      });
    } catch (error) {
      await this.markEnqueueFailure(job.id, job.runSeq, role);
      throw new InternalServerErrorException(
        `Gagal memasukkan job ke antrean: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    await this.demo?.recordEvent(userId, 'job_created', {
      jobId: job.id,
      mode: dto.mode,
      clipCount: dto.mode === 'manual' ? ranges.length : dto.clipCount,
    });
    if (role === 'demo') {
      await this.demo?.recordDemoJobCreated();
    }

    return job;
  }

  private async markEnqueueFailure(id: string, runSeq: number, role: UserRole | undefined): Promise<void> {
    const data = {
      status: JobStatus.failed,
      error: 'Gagal memasukkan job ke antrean.',
      finishedAt: new Date(),
    };
    if (role === 'demo') {
      await this.prisma.job.updateMany({
        where: { id, runSeq, status: { in: [JobStatus.queued, JobStatus.running] } },
        data,
      });
    } else {
      await this.prisma.job.update({ where: { id }, data });
    }
  }

  async getSourceInfo(url: string): Promise<SourceChannelInfo> {
    return fetchSourceChannelInfo(url);
  }

  /** `take` opsional membatasi ke N job terbaru (dipakai tool MCP `list_jobs`). */
  async findAll(userId: string, options: { take?: number; workspaceId?: string } = {}) {
    const jobs = await this.prisma.job.findMany({
      where: { userId, ...workspaceFilter(options.workspaceId) },
      orderBy: { createdAt: 'desc' },
      ...(options.take ? { take: options.take } : {}),
      include: {
        _count: { select: { clips: true } },
        clips: {
          where: { deletedAt: null },
          orderBy: [{ startSec: 'asc' }, { id: 'asc' }],
          take: 1,
          select: { id: true, editorRevision: true },
        },
      },
    });

    return jobs.map(({ _count, clips, ...job }) => ({
      ...job,
      clipsCount: _count.clips,
      previewClip: clips[0] ?? null,
    }));
  }

  async findOne(id: string, userId: string) {
    const job = await this.prisma.job.findUnique({
      where: { id, userId },
      include: includeJobClips,
    });

    if (!job) throw new NotFoundException(`Job ${id} tidak ditemukan.`);
    return withPublicationSummaries(job, this.editor?.activeRenderByClipId(userId));
  }

  async setWorkspace(userId: string, id: string, workspaceId: string | null): Promise<JobSnapshot> {
    const job = await this.prisma.job.findUnique({ where: { id, userId }, select: { id: true } });
    if (!job) throw new NotFoundException(`Job ${id} tidak ditemukan.`);
    if (workspaceId !== null) await this.assertWorkspaceOwned(userId, workspaceId);

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.job.update({ where: { id, userId }, data: { workspaceId } });
      await tx.clip.updateMany({ where: { jobId: id }, data: { workspaceId } });
      return tx.job.findUniqueOrThrow({ where: { id, userId }, include: includeJobClips });
    }).catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new NotFoundException(`Job ${id} tidak ditemukan.`);
      }
      return this.handleWorkspaceWriteError(error, workspaceId);
    });
    const snapshot = toSnapshot(withPublicationSummaries(updated));
    if (updated.status === JobStatus.queued || updated.status === JobStatus.running) {
      this.jobEvents.publish(snapshot, userId);
    }
    return snapshot;
  }

  private async assertWorkspaceOwned(userId: string, id: string) {
    const workspace = await this.prisma.workspace.findUnique({
      where: { id, userId }, select: { preset: true, ...workspaceEngagementSelect },
    });
    if (!workspace) throw new NotFoundException(`Workspace ${id} tidak ditemukan.`);
    return workspace;
  }

  private handleWorkspaceWriteError(error: unknown, workspaceId: string | null | undefined): never {
    if (
      workspaceId != null && error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2003' && String(error.meta?.field_name).startsWith('jobs_workspaceId_fkey')
    ) {
      throw new NotFoundException(`Workspace ${workspaceId} tidak ditemukan.`);
    }
    throw error;
  }

  async cancel(id: string, userId: string, role?: UserRole) {
    const job = await this.findOne(id, userId);

    if (
      job.status === JobStatus.done ||
      job.status === JobStatus.failed ||
      job.status === JobStatus.cancelled
    ) {
      return job;
    }

    const activeBullId = bullJobIdForRun(id, job.runSeq);

    // Set sinyal pembatalan di Redis agar worker memeriksa dan berhenti aman.
    try {
      const client = await this.queue.client;
      await client.set(cancelKey(activeBullId), '1', { EX: 86400 });
    } catch {
      // Redis error tidak boleh menggagalkan pembatalan di DB
    }

    // Cabut dari antrean BullMQ bila belum jalan.
    try {
      const bullJob = await this.queue.getJob(activeBullId);
      if (bullJob) {
        const state = await bullJob.getState();
        if (state === 'waiting' || state === 'delayed' || state === 'prioritized') {
          await bullJob.remove();
        }
      }
    } catch {
      // Abaikan bila job sudah selesai/tidak ada di BullMQ
    }

    // Jika sudah ada minimal satu klip aktif yang selesai dirender, selesaikan
    // job (done) alih-alih cancelled agar klip tersebut tetap masuk hasil selesai.
    const saveCancellation = async (db: Prisma.TransactionClient) => {
      const activeClipsCount = await db.clip.count({ where: { jobId: id, deletedAt: null } });
      const finishInstead = activeClipsCount > 0;
      return db.job.update({
        where: { id },
        data: finishInstead
          ? {
              status: JobStatus.done,
              stage: 'save',
              progress: 100,
              message: null,
              error: null,
              finishedAt: new Date(),
            }
          : {
              status: JobStatus.cancelled,
              message: 'Dibatalkan oleh pengguna.',
              finishedAt: new Date(),
            },
        include: {
          clips: {
            orderBy: { createdAt: 'asc' },
            include: { publications: CLIP_PUBLICATION_SELECT },
          },
        },
      });
    };
    const updated = role === 'demo'
      ? await this.prisma.$transaction(async (tx) => {
          await lockDemoAccount(tx, userId);
          const current = await tx.job.findUnique({
            where: { id, userId },
            include: { clips: { orderBy: { createdAt: 'asc' }, include: { publications: CLIP_PUBLICATION_SELECT } } },
          });
          if (!current) throw new NotFoundException(`Job ${id} tidak ditemukan.`);
          if (current.runSeq !== job.runSeq || (current.status !== JobStatus.queued && current.status !== JobStatus.running)) {
            return current;
          }
          return saveCancellation(tx);
        })
      : await saveCancellation(this.prisma);

    const result = withPublicationSummaries(updated);
    if (result.runSeq !== job.runSeq) return result;
    this.jobEvents.publish(toSnapshot(result), userId);
    this.jobEvents.close(id);

    return result;
  }

  /**
   * Edit konfigurasi job yang sudah ada dan jalankan ulang memakai Job ID yang sama.
   * Bila job masih queued/running, run lama dihentikan dulu lewat cancelKey per-run.
   * Klip lama dapat dihapus & dirender ulang ('replace', default) atau dipertahankan ('keep').
   */
  async update(id: string, dto: UpdateJobDto, userId: string, role?: UserRole) {
    const old = await this.findOne(id, userId);
    const { workspaceId } = dto;
    const workspace = workspaceId != null
      ? await this.assertWorkspaceOwned(userId, workspaceId)
      : workspaceId === undefined && old.workspaceId
        ? await this.prisma.workspace.findUnique({ where: { id: old.workspaceId, userId }, select: { preset: true } })
        : null;
    const workspaceContext = selectionContext(dto, workspaceId === undefined || workspaceId === old.workspaceId
      ? old.workspaceContext ?? workspace?.preset
      : workspace?.preset);
    const engagement = {
      ...readEngagementSettings({
        hookDisplayMode: dto.hookDisplayMode ?? old.hookDisplayMode,
        hookOverlayDuration: dto.hookOverlayDuration ?? old.hookOverlayDuration,
        hookOverlayPosition: dto.hookOverlayPosition === undefined ? old.hookOverlayPosition : dto.hookOverlayPosition,
        microPrompt: dto.microPrompt === undefined ? old.microPrompt : dto.microPrompt,
        youtubeCategoryId: dto.youtubeCategoryId === undefined ? old.youtubeCategoryId : dto.youtubeCategoryId,
      }),
      ...selectionPayload(workspaceContext, dto.clipGoal ?? old.clipGoal),
    };
    const existingClips = dto.existingClips ?? 'replace';
    const rawRanges = normalizeRanges(dto);
    const transcriptSource = dto.transcriptSource ?? DEFAULT_TRANSCRIPT_SOURCE;
    const renderClipCount = role === 'demo' ? rawRanges.length : dto.clipCount;
    const isOldActive =
      old.status === JobStatus.queued || old.status === JobStatus.running;
    const demoInput = {
      mode: dto.mode,
      transcriptSource,
      targetDurationSec: dto.targetDurationSec,
      ranges: rawRanges,
      editing: { jobId: id, runSeq: old.runSeq },
    };
    await this.demo?.assertJobAllowed(userId, role, demoInput);

    const description =
      dto.mode === 'auto' ? normalizeDescription(dto.description) : null;
    const reframe = dto.reframe ?? DEFAULT_REFRAME;
    const normalizedFreeCrop = normalizeFreeCrop(dto.freeCrop);
    if (isLayeredFreeCropInput(dto.freeCrop) && normalizedFreeCrop === null) {
      throw new BadRequestException('freeCrop layers must contain 1-4 valid normalized rectangles within [0, 1].');
    }
    const freeCrop = reframe === "free_crop" ? normalizedFreeCrop : null;
    const captions = dto.captions ?? true;
    const hookBanner = Boolean(dto.hookBanner ?? false);
    const hookTemplate = normalizeHookTemplate(dto.hookTemplate);
    const hookMotion = normalizeHookMotion(dto.hookMotion);
    const normalizeAudio = dto.normalizeAudio ?? true;
    const captionStyle = captions ? normalizeCaptionStyle(dto.captionStyle) : null;
    const aspectRatio = dto.aspectRatio ?? DEFAULT_ASPECT;
    const { url, primarySource } = await this.mediaResolver.resolvePrimarySource(
      userId,
      dto.url,
      dto.primarySource,
    );
    validateLiveJob(dto, url, primarySource);
    const splitScreen = await this.mediaResolver.resolveSplitScreen(
      userId,
      dto.splitScreen,
      {
        aspectRatio,
        twoSpeakers: dto.twoSpeakers,
        facecam: dto.facecam,
        allowPartialThreePanel: dto.mode === 'manual',
      },
    );
    const validatedRanges = validateRangesSplitParts(rawRanges, splitScreen);
    const ranges = await this.mediaResolver.resolveThreePanelRanges(userId, validatedRanges, splitScreen);
    const captionLanguage = dto.captionLanguage ?? DEFAULT_CAPTION_LANGUAGE;
    const customHashtags = normalizeCustomHashtags(dto.customHashtags);
    const twoSpeakers =
      aspectRatio === '9:16' ? (dto.twoSpeakers ?? false) : false;
    const facecam =
      aspectRatio === '9:16' && !twoSpeakers ? (dto.facecam ?? false) : false;
    const maxSourceSec = dto.mode === 'auto' ? (dto.maxSourceSec ?? null) : null;
    const storedWatermarks = await this.watermarks.resolveSettings(
      dto.watermark,
      userId,
    );
    const persistedWatermark = serializeWatermarkValue(storedWatermarks);
    const sourceWatermark = await resolveSourceWatermarkForJob(
      dto.sourceWatermark,
      url,
      primarySource?.kind ?? 'url',
    );
    const storedOutro = await this.outros.resolveSettings(dto.outro, userId);

    const oldBullId = bullJobIdForRun(id, old.runSeq);
    const nextRunSeq = old.runSeq + 1;
    const newBullId = bullJobIdForRun(id, nextRunSeq);
    const clipFilePrefix = clipFilePrefixForRun(nextRunSeq);

    const save = (db: Prisma.TransactionClient) => db.job.update({
      where: { id },
      data: {
        url,
        workspaceId,
        liveStreamId: dto.liveStreamId ?? null,
        primarySource: primarySource
          ? (primarySource as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
        splitScreen: splitScreen
          ? (splitScreen as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
        description,
        mode: dto.mode,
        reframe,
        freeCrop: freeCrop ? (freeCrop as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        captions,
        twoSpeakers,
        aspectRatio,
        clipCount: renderClipCount,
        targetDurationSec: dto.targetDurationSec,
        maxSourceSec,
        facecam,
        hookBanner,
        hookTemplate,
        hookMotionEntrance: hookMotion.entrance,
        hookMotionExit: hookMotion.exit,
        ...persistEngagement(engagement),
        normalizeAudio,
        captionLanguage,
        transcriptSource,
        customHashtags,
        captionStyle: captionStyle
          ? (captionStyle as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
        ranges: ranges as unknown as Prisma.InputJsonValue,
        watermark: persistedWatermark
          ? (persistedWatermark as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
        sourceWatermark: sourceWatermark
          ? (sourceWatermark as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
        outro: storedOutro
          ? (storedOutro as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
        runSeq: nextRunSeq,
        status: JobStatus.queued,
        stage: null,
        progress: 0,
        message: null,
        error: null,
        queuedAt: new Date(),
        startedAt: null,
        finishedAt: null,
      },
      include: includeJobClips,
    }).catch((error: unknown) => this.handleWorkspaceWriteError(error, workspaceId));

    // Demo admission must commit before cancelling an old run or deleting any files.
    const updatedBeforeCleanup = this.demo && role === 'demo'
      ? await this.demo.persistRenderJob(userId, role, demoInput, save)
      : null;

    // Hentikan run sebelumnya bila masih aktif/antre sebelum memasukkan run baru.
    if (isOldActive) {
      try {
        const client = await this.queue.client;
        await client.set(cancelKey(oldBullId), '1', { EX: 86400 });
      } catch {
        // Redis error tidak boleh memblokir pembaruan job
      }
      try {
        const bullJob = await this.queue.getJob(oldBullId);
        if (bullJob) {
          const state = await bullJob.getState();
          if (state === 'waiting' || state === 'delayed' || state === 'prioritized') {
            await bullJob.remove();
          }
        }
      } catch {
        // Abaikan bila job sudah tidak ada di BullMQ
      }
    } else {
      try {
        const bullJob = await this.queue.getJob(oldBullId);
        if (bullJob) {
          const state = await bullJob.getState();
          if (state === 'completed' || state === 'failed') {
            await bullJob.remove();
          }
        }
      } catch {
        // Pembersihan best-effort
      }
    }

    if (existingClips === 'replace' && old.clips.length > 0) {
      for (const clip of old.clips) {
        const target = resolveClipPath(this.config.clipsDir, clip.filePath);
        if (target) {
          try {
            await unlink(target);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
          const thumbnail = resolveClipPath(
            this.config.clipsDir,
            hookThumbnailFilePath(clip.filePath),
          );
          if (thumbnail) await unlink(thumbnail).catch(() => undefined);
        }
      }

      await this.prisma.clip.deleteMany({ where: { jobId: id } });

      for (const clip of old.clips) {
        await rm(join(this.config.clipsDir, 'covers', clip.id), {
          recursive: true,
          force: true,
        }).catch(() => undefined);
      }
    }

    const updated = updatedBeforeCleanup ?? await save(this.prisma);

    if (description) {
      try {
        await this.briefHistory.record(userId, description);
      } catch (error) {
        this.logger.warn(
          `Gagal menyimpan riwayat brief: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const toPayload = (wm: StoredWatermark): WatermarkJobPayload => ({
      filePath: wm.filePath,
      ...(wm.mimeType ? { mimeType: wm.mimeType } : {}),
      x: wm.x,
      y: wm.y,
      scale: wm.scale,
      opacity: wm.opacity,
      ...(wm.chromaKey ? { chromaKey: wm.chromaKey } : {}),
    });
    const watermarks = storedWatermarks.map(toPayload);
    const watermark = watermarks[0] ?? null;

    const outro: OutroJobPayload | null = storedOutro
      ? {
          filePath: storedOutro.filePath,
          durationSec: storedOutro.durationSec,
        }
      : null;

    const data: QueuedJobData = {
      jobId: updated.id,
      url,
      liveStreamId: dto.liveStreamId ?? null,
      primarySource,
      splitScreen,
      mode: dto.mode,
      reframe,
      freeCrop,
      captions,
      twoSpeakers,
      facecam,
      aspectRatio,
      description,
      captionLanguage,
      transcriptSource,
      ...engagement,
      customHashtags,
      captionStyle,
      maxSourceSec,
      params: {
        clipCount: renderClipCount,
        targetDurationSec: dto.targetDurationSec,
      },
      ranges,
      watermark,
      watermarks,
      sourceWatermark,
      outro,
      hookBanner,
      hookTemplate,
      hookMotion,
      normalizeAudio,
      ...(clipFilePrefix ? { clipFilePrefix } : {}),
    };

    try {
      const client = await this.queue.client;
      await client.del(cancelKey(newBullId));
    } catch {
      // Best-effort clear cancel key untuk run baru
    }

    try {
      await this.queue.add('clip', { ...data, editorSourceCacheScope: workspaceScopeId(userId), ...(await this.cookiesFor(userId)) }, {
        jobId: newBullId,
        attempts: 1,
        removeOnComplete: false,
        removeOnFail: false,
      });
    } catch (error) {
      await this.markEnqueueFailure(updated.id, updated.runSeq, role);
      throw new InternalServerErrorException(
        `Gagal memasukkan job ke antrean: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const result = withPublicationSummaries(
      updatedBeforeCleanup && existingClips === 'replace' ? { ...updated, clips: [] } : updated,
    );
    this.jobEvents.publish(toSnapshot(result), userId);
    return result;
  }

  /**
   * Buat ulang job dari konfigurasi job lama (failed/cancelled) lewat jalur
   * create yang sama: validasi, normalisasi, dan payload antrean tidak diduplikasi.
   * Job lama tidak diubah.
   */
  async retry(id: string, userId: string, role?: UserRole) {
    const old = await this.findOne(id, userId);

    if (
      old.status !== JobStatus.failed &&
      old.status !== JobStatus.cancelled
    ) {
      throw new BadRequestException(
        `Job ${id} berstatus ${old.status}; hanya job failed atau cancelled yang bisa diulang.`,
      );
    }

    const dto = new CreateJobDto();
    dto.url = old.url;
    dto.workspaceId = old.workspaceId ?? null;
    dto.primarySource = (old.primarySource as unknown as PrimaryMediaSource | null) ?? null;
    dto.splitScreen = (old.splitScreen as unknown as SplitScreenConfig | null) ?? null;
    dto.mode = old.mode;
    dto.clipCount = old.clipCount;
    dto.targetDurationSec = old.targetDurationSec;
    dto.reframe = old.reframe as ReframeMode;
    dto.freeCrop = normalizeFreeCrop(old.freeCrop);
    dto.captions = old.captions;
    dto.hookBanner = old.hookBanner;
    dto.hookTemplate = normalizeHookTemplate(old.hookTemplate);
    dto.hookMotion = normalizeHookMotion({
      entrance: old.hookMotionEntrance,
      exit: old.hookMotionExit,
    });
    dto.normalizeAudio = old.normalizeAudio;
    dto.twoSpeakers = old.twoSpeakers;
    dto.facecam = old.facecam;
    dto.aspectRatio = old.aspectRatio as AspectRatio;
    dto.captionLanguage = old.captionLanguage as CaptionLanguage;
    dto.transcriptSource = (old.transcriptSource ?? DEFAULT_TRANSCRIPT_SOURCE) as TranscriptSource;
    dto.customHashtags = old.customHashtags;
    dto.captionStyle = normalizeCaptionStyle(old.captionStyle);
    dto.description = old.description ?? undefined;
    dto.ranges = stripStoredRangeFilePaths(old.ranges as ManualRange[] | null);
    dto.liveStreamId = old.liveStreamId;
    // maxSourceSec hanya relevan untuk mode auto; null = durasi penuh.
    dto.maxSourceSec = old.mode === 'auto' ? old.maxSourceSec : null;
    // Strip snapshot-only fields; create rechecks ownership and resolves the current path/MIME.
    const oldWatermarks = normalizeStoredWatermarks(old.watermark);
    dto.watermark = serializeWatermarkValue(oldWatermarks.map(({ watermarkId, x, y, scale, opacity, chromaKey, text }) => ({
      watermarkId, x, y, scale, opacity,
      ...(chromaKey !== undefined ? { chromaKey } : {}),
      ...(text !== undefined ? { text } : {}),
    })));
    const existingSourceWatermark: SourceWatermarkConfig | null = normalizeSourceWatermark(
      old.sourceWatermark,
    );
    dto.sourceWatermark = existingSourceWatermark;
    dto.outro = (old.outro as StoredOutro | null) ?? null;

    return this.create(dto, userId, role, old);
  }

  async snapshot(id: string, userId: string): Promise<JobSnapshot> {
    const job = await this.findOne(id, userId);
    return toSnapshot(job);
  }

  /**
   * Hapus job milik user:
   * 1. Ambil job + klip untuk verifikasi kepemilikan.
   * 2. Bila job belum selesai/gagal/batal (masih queued/running), kirim sinyal cancel Redis dan cabut dari BullMQ bila ada.
   * 3. Hapus semua file fisik klip di disk menggunakan safe resolver (abaikan ENOENT).
   * 4. Hapus job dari DB (klip cascade terhapus otomatis di DB).
   * 5. Tutup subscription jobEvents bila ada.
   */
  async remove(id: string, userId: string): Promise<void> {
    const job = await this.findOne(id, userId);

    if (
      job.status !== JobStatus.done &&
      job.status !== JobStatus.failed &&
      job.status !== JobStatus.cancelled
    ) {
      const bullId = bullJobIdForRun(id, job.runSeq);
      try {
        const client = await this.queue.client;
        await client.set(cancelKey(bullId), '1', { EX: 86400 });
      } catch {
        // Redis error tidak boleh menggagalkan penghapusan
      }

      try {
        const bullJob = await this.queue.getJob(bullId);
        if (bullJob) {
          const state = await bullJob.getState();
          if (state === 'waiting' || state === 'delayed' || state === 'prioritized') {
            await bullJob.remove();
          }
        }
      } catch {
        // Abaikan bila job tidak ditemukan di antrean
      }
    }

    for (const clip of job.clips) {
      const target = resolveClipPath(this.config.clipsDir, clip.filePath);
      if (target) {
        try {
          await unlink(target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const thumbnail = resolveClipPath(this.config.clipsDir, hookThumbnailFilePath(clip.filePath));
        if (thumbnail) await unlink(thumbnail).catch(() => undefined);
      }
    }

    await this.prisma.job.delete({
      where: { id },
    });
    await removeMergedMasterFile(this.config.clipsDir, id);

    for (const clip of job.clips) {
      await rm(join(this.config.clipsDir, 'covers', clip.id), { recursive: true, force: true }).catch(() => undefined);
    }
    this.jobEvents.close(id);
  }

  private journalQueue: Promise<unknown> = Promise.resolve();
  private readonly inFlightBulkDeleteJobs = new Set<string>();

  /** Hapus massal job terminal milik user; job aktif, asing, atau hilang dilewati tanpa membedakan. */
  async bulkDelete(userId: string, jobIds: string[], role?: UserRole): Promise<BulkDeleteJobsResponse> {
    if (!Array.isArray(jobIds) || jobIds.length === 0) {
      throw new BadRequestException('jobIds must contain non-empty strings without control characters.');
    }
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const raw of jobIds) {
      const normalized = typeof raw === 'string' ? normalizeBulkJobId(raw) : null;
      if (!normalized) {
        throw new BadRequestException('jobIds must contain non-empty strings without control characters.');
      }
      if (!seen.has(normalized)) {
        seen.add(normalized);
        ids.push(normalized);
      }
    }
    await this.reconcilePendingJobDeletes();
    const deleted: string[] = [];
    for (const id of ids) {
      if (await this.removeTerminal(id, userId, role)) deleted.push(id);
    }
    return { deletedCount: deleted.length, jobIds: deleted };
  }

  private withJournalLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.journalQueue.then(fn, fn);
    this.journalQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async updatePendingJournal(
    updater: (entries: PendingStagedDelete[]) => PendingStagedDelete[],
  ): Promise<void> {
    await this.withJournalLock(async () => {
      const current = await readPendingJournal(this.config.clipsDir);
      const next = updater(current);
      await writePendingJournal(this.config.clipsDir, next);
    });
  }

  /** Reconcile staged MP4 files left behind by post-commit I/O errors or crashes before commit. */
  async reconcilePendingJobDeletes(): Promise<void> {
    const entries = await this.withJournalLock(() => readPendingJournal(this.config.clipsDir));
    if (entries.length === 0) return;

    let realRoot: string;
    try {
      realRoot = await realpath(this.config.clipsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }

    const resolved = new Set<string>();
    for (const entry of entries) {
      if (this.inFlightBulkDeleteJobs.has(entry.jobId)) continue;
      if (!isStrictlyUnder(realRoot, entry.stagedPath) || !isStrictlyUnder(realRoot, entry.origPath)) {
        resolved.add(entry.stagedPath);
        continue;
      }

      this.inFlightBulkDeleteJobs.add(entry.jobId);
      try {
        const done = await this.reconcileSinglePendingEntry(entry);
        if (done) resolved.add(entry.stagedPath);
      } finally {
        this.inFlightBulkDeleteJobs.delete(entry.jobId);
      }
    }

    if (resolved.size > 0) {
      await this.updatePendingJournal((current) => current.filter((item) => !resolved.has(item.stagedPath)));
    }
  }

  /** Hold the job row lock through the filesystem restore/unlink so a competing delete cannot commit in between. */
  private async reconcileSinglePendingEntry(entry: PendingStagedDelete): Promise<boolean> {
    const actOnState = async (exists: boolean): Promise<boolean> => {
      if (!exists) {
        let filePath: string | null;
        try {
          filePath = await resolveRealClipPath(this.config.clipsDir, entry.stagedPath, 'file');
        } catch {
          return false;
        }
        if (!filePath) return true;
        try {
          await unlink(filePath);
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ENOENT';
        }
      }

      let stagedFile: string | null;
      try {
        stagedFile = await resolveRealClipPath(this.config.clipsDir, entry.stagedPath, 'file');
      } catch {
        return false;
      }
      if (!stagedFile) return true;
      let origExists: boolean;
      try {
        await lstat(entry.origPath);
        origExists = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') origExists = false;
        else return false;
      }
      if (origExists) return true;
      try {
        await rename(stagedFile, entry.origPath);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT';
      }
    };

    try {
      if (typeof this.prisma.$transaction === 'function') {
        return await this.prisma.$transaction(async (tx) => {
          const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "jobs" WHERE id = ${entry.jobId} FOR UPDATE NOWAIT`;
          return actOnState(rows.length > 0);
        });
      }
      const found = await this.prisma.job.findUnique({ where: { id: entry.jobId }, select: { id: true } });
      return actOnState(Boolean(found));
    } catch {
      // Lock contention (55P03) or transient DB error: preserve entry for later reconciliation.
      return false;
    }
  }

  /** Satu transaksi per job: kunci baris, catat intent ke jurnal, stage MP4 reversibel, commit DB lalu bersihkan file. */
  private async removeTerminal(id: string, userId: string, role?: UserRole): Promise<boolean> {
    this.inFlightBulkDeleteJobs.add(id);
    const planned: PendingStagedDelete[] = [];
    const staged: PendingStagedDelete[] = [];
    const restoreStaged = async () => {
      const stagedPaths = new Set(staged.map((entry) => entry.stagedPath));
      const cleared = new Set<string>();
      for (const entry of planned) {
        if (!stagedPaths.has(entry.stagedPath)) cleared.add(entry.stagedPath);
      }
      for (const entry of [...staged].reverse()) {
        if (await this.reconcileSinglePendingEntry(entry)) {
          cleared.add(entry.stagedPath);
        }
      }
      if (cleared.size > 0) {
        await this.updatePendingJournal((current) => current.filter((item) => !cleared.has(item.stagedPath))).catch(() => undefined);
      }
    };

    try {
      let clips: Array<{ id: string; filePath: string }> | null;
      try {
        clips = await this.prisma.$transaction(async (tx) => {
          if (isDemoRole(role)) await lockDemoAccount(tx, userId);
          const [job] = await tx.$queryRaw<{ status: JobStatus }[]>`
            SELECT status FROM "jobs" WHERE id = ${id} AND "userId" = ${userId} FOR UPDATE`;
          if (!job || !TERMINAL_STATUSES.includes(job.status)) return null;

          if (isDemoRole(role)) {
            // Legacy demo accounts derive the lifetime receipt from clips; persist it before they disappear.
            const receipt = await demoClipReceipt(tx, userId);
            if (receipt !== null) {
              await tx.user.updateMany({ where: { id: userId, demoClipFilePath: null }, data: { demoClipFilePath: receipt } });
            }
          }

          const jobClips = await tx.clip.findMany({ where: { jobId: id }, select: { id: true, filePath: true } });
          const nonce = randomUUID();
          for (const clip of jobClips) {
            const orig = await resolveRealClipPath(this.config.clipsDir, clip.filePath, 'file');
            if (!orig) continue;
            planned.push({ jobId: id, origPath: orig, stagedPath: `${orig}.deleting.${nonce}` });
          }
          if (planned.length > 0) {
            await this.updatePendingJournal((current) => [...current, ...planned]);
          }
          for (const entry of planned) {
            try {
              await rename(entry.origPath, entry.stagedPath);
              staged.push(entry);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
          }
          await tx.job.delete({ where: { id } });
          return jobClips;
        });
      } catch (error) {
        await restoreStaged();
        throw error;
      }
      if (!clips) return false;

      const stagedPaths = new Set(staged.map((entry) => entry.stagedPath));
      const cleaned = new Set<string>();
      for (const entry of planned) {
        if (!stagedPaths.has(entry.stagedPath)) cleaned.add(entry.stagedPath);
      }
      for (const entry of staged) {
        try {
          await unlink(entry.stagedPath);
          cleaned.add(entry.stagedPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            cleaned.add(entry.stagedPath);
          } else {
            this.logger?.warn?.(`Deferred cleanup for staged clip ${entry.stagedPath}: ${(error as Error).message}`);
          }
        }
      }
      if (cleaned.size > 0) {
        await this.updatePendingJournal((current) => current.filter((item) => !cleaned.has(item.stagedPath))).catch(() => undefined);
      }
      await removeMergedMasterFile(this.config.clipsDir, id);
      for (const clip of clips) {
        const thumbnail = await resolveRealClipPath(this.config.clipsDir, hookThumbnailFilePath(clip.filePath), 'file').catch(() => null);
        if (thumbnail) await unlink(thumbnail).catch(() => undefined);
        const coverDir = await resolveRealClipPath(this.config.clipsDir, join('covers', clip.id), 'dir').catch(() => null);
        if (coverDir) await rm(coverDir, { recursive: true, force: true }).catch(() => undefined);
      }
      this.jobEvents.close(id);
      return true;
    } finally {
      this.inFlightBulkDeleteJobs.delete(id);
    }
  }
}

type PendingStagedDelete = { jobId: string; origPath: string; stagedPath: string };
const PENDING_DELETE_JOURNAL = '.bulk-delete-pending.json';

function isStrictlyUnder(realRoot: string, candidate: string): boolean {
  return candidate.startsWith(realRoot + sep);
}

async function readPendingJournal(clipsDir: string): Promise<PendingStagedDelete[]> {
  let raw: string;
  try {
    raw = await readFile(join(clipsDir, PENDING_DELETE_JOURNAL), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('Corrupt bulk-delete recovery journal');
  }
  return parsed.filter(
    (item): item is PendingStagedDelete =>
      Boolean(item) &&
      typeof item.jobId === 'string' &&
      typeof item.origPath === 'string' &&
      typeof item.stagedPath === 'string',
  );
}

async function writePendingJournal(clipsDir: string, entries: PendingStagedDelete[]): Promise<void> {
  const target = join(clipsDir, PENDING_DELETE_JOURNAL);
  if (entries.length === 0) {
    await unlink(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    return;
  }
  const tmp = `${target}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(entries), 'utf8');
  await rename(tmp, target);
}

async function resolveRealClipPath(clipsDir: string, filePath: string, kind: 'file' | 'dir'): Promise<string | null> {
  let realRoot: string;
  try {
    realRoot = await realpath(clipsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const lexical = resolveClipPath(clipsDir, filePath) ?? resolveClipPath(realRoot, filePath);
  if (!lexical) return null;
  let realTarget: string;
  try {
    realTarget = await realpath(lexical);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!isStrictlyUnder(realRoot, realTarget)) return null;
  let info;
  try {
    info = await lstat(realTarget);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (kind === 'file' ? !info.isFile() : !info.isDirectory()) return null;
  return realTarget;
}

const TERMINAL_STATUSES: JobStatus[] = [JobStatus.done, JobStatus.failed, JobStatus.cancelled];

type JobWithClipPublications = Prisma.JobGetPayload<{
  include: { clips: { include: { publications: typeof CLIP_PUBLICATION_SELECT } } };
}>;

/** Ganti daftar publikasi mentah per klip dengan ringkasan terbaru per akun. */
function withPublicationSummaries(job: JobWithClipPublications, active?: Map<string, ClipActiveRenderSummary>) {
  return {
    ...job,
    pendingClipsCount: computePendingClipsCount(job),
    clips: job.clips.map(({ publications, editorSettings, engagement, ...clip }) => ({
      ...clip,
      activeRender: active?.get(clip.id) ?? null,
      ...readClipEngagement(engagement),
      ...readClipHookSettings(editorSettings, job),
      publications: latestPerAccount(publications),
    })),
  };
}

type JobWithClipSummaries = ReturnType<typeof withPublicationSummaries>;

function toSnapshot(job: JobWithClipSummaries): JobSnapshot {
  return {
    id: job.id,
    workspaceId: job.workspaceId ?? null,
    url: job.url,
    liveStreamId: job.liveStreamId,
    primarySource: job.primarySource ?? null,
    splitScreen: job.splitScreen ?? null,
    description: job.description ?? null,
    mode: job.mode,
    reframe: job.reframe,
    freeCrop: normalizeFreeCrop(job.freeCrop),
    captions: job.captions,
    hookBanner: job.hookBanner,
    ...readJobEngagement(job),
    hookTemplate: normalizeHookTemplate(job.hookTemplate),
    hookMotion: normalizeHookMotion({
      entrance: job.hookMotionEntrance,
      exit: job.hookMotionExit,
    }),
    normalizeAudio: job.normalizeAudio,
    twoSpeakers: job.twoSpeakers,
    facecam: job.facecam,
    aspectRatio: job.aspectRatio,
    captionLanguage: job.captionLanguage,
    transcriptSource: (job.transcriptSource ?? DEFAULT_TRANSCRIPT_SOURCE) as TranscriptSource,
    customHashtags: job.customHashtags,
    captionStyle: normalizeCaptionStyle(job.captionStyle),
    clipCount: job.clipCount,
    targetDurationSec: job.targetDurationSec,
    maxSourceSec: job.maxSourceSec ?? null,
    ranges: job.ranges ?? null,
    watermark: (job.watermark as StoredWatermarkValue | null) ?? null,
    sourceWatermark: normalizeSourceWatermark(job.sourceWatermark),
    outro: (job.outro as StoredOutro | null) ?? null,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    message: job.message,
    error: job.error,
    pendingClipsCount: computePendingClipsCount(job),
    clips: job.clips.map((clip) => ({
      id: clip.id,
      editorRevision: clip.editorRevision,
      activeRender: clip.activeRender,
      workspaceId: clip.workspaceId ?? null,
      title: clip.title,
      startSec: clip.startSec,
      endSec: clip.endSec,
      caption: clip.caption,
      hashtags: clip.hashtags,
      platformCaptions: sanitizePlatformCaptions(clip.platformCaptions),
      viralScore: clip.viralScore,
      hookText: clip.hookText,
      ...readClipEngagement(clip),
      hookBanner: clip.hookBanner,
      hookMotion: clip.hookMotion,
      hookDisplayMode: clip.hookDisplayMode,
      hookOverlayDuration: clip.hookOverlayDuration,
      downloadedAt: clip.downloadedAt,
      deletedAt: clip.deletedAt,
      publications: clip.publications,
    })),
  };
}

function validateLiveJob(dto: CreateJobDto, url: string, primarySource: unknown) {
  if (dto.liveStreamId && (dto.mode !== 'manual' || primarySource || parseSourceInfoFromUrl(url).platform !== 'youtube')) {
    throw new BadRequestException('A YouTube DVR window requires a manual job with a YouTube URL.');
  }
}

function normalizeRanges(dto: CreateJobDto): ManualRange[] {
  const ranges = dto.ranges ?? [];

  if (dto.mode === 'manual') {
    if (ranges.length === 0) {
      throw new BadRequestException(
        'Mode manual butuh minimal satu rentang {start, end}.',
      );
    }
    if (ranges.length > 10) {
      throw new BadRequestException('Maksimal 10 rentang manual.');
    }
  }

  for (const range of ranges) {
    if (!Number.isFinite(range.start) || !Number.isFinite(range.end)) {
      throw new BadRequestException('start dan end harus berupa angka.');
    }
    if (range.start >= range.end) {
      throw new BadRequestException(
        `Rentang tidak valid: start (${range.start}) harus lebih kecil dari end (${range.end}).`,
      );
    }
  }

  return ranges.map((range) => {
    const normalized: ManualRange = { start: range.start, end: range.end, ...readClipEngagement(range) };
    const title = sanitizeMomentText(range.title, 70);
    const reason = sanitizeMomentText(range.reason, 200);
    const hookText = sanitizeMomentText(range.hookText, 80);
    if (title) normalized.title = title;
    if (reason) normalized.reason = reason;
    if (hookText) normalized.hookText = hookText;
    if (typeof range.viralScore === 'number') normalized.viralScore = range.viralScore;
    if (range.primarySegments) {
      const parsed = primarySegmentsSchema.safeParse(range.primarySegments);
      if (!parsed.success) {
        throw new BadRequestException('Potongan sumber utama tidak valid.');
      }
      const cuts = parsed.data;
      normalized.start = cuts[0].startSec;
      normalized.end = cuts[cuts.length - 1].endSec;
      if (cuts.length > 1) normalized.primarySegments = cuts;
    }
    if (range.splitTimeline) {
      if (range.splitTimeline.some((segment) => segment.atEnd <= segment.atStart)) {
        throw new BadRequestException('atEnd pada timeline split screen harus lebih besar dari atStart.');
      }
      if (!range.splitTimeline.every(validSecondarySourceEnd)) {
        throw new BadRequestException('sourceEndSec pada timeline split screen harus lebih dari 0,05 detik setelah sourceStartSec.');
      }
      normalized.splitTimeline = range.splitTimeline.map(({ atStart, atEnd, clipId, sourceStartSec, sourceEndSec, reason }) => ({
        atStart, atEnd, clipId,
        ...(sourceStartSec != null ? { sourceStartSec } : {}),
        ...(sourceEndSec != null ? { sourceEndSec } : {}),
        ...(reason != null ? { reason } : {}),
      }));
    }
    if (range.panelImages) {
      const top = sanitizePanelImageSource(range.panelImages.top);
      const bottom = sanitizePanelImageSource(range.panelImages.bottom);
      if (top || bottom) {
        normalized.panelImages = {
          ...(top ? { top } : {}),
          ...(bottom ? { bottom } : {}),
        };
      }
    }
    if ((range as { splitParts?: unknown }).splitParts !== undefined) {
      const rawSplitParts = (range as { splitParts?: unknown }).splitParts;
      if (rawSplitParts === null) {
        throw new BadRequestException('splitParts tidak boleh null pada pembuatan job.');
      }
      if (normalized.splitTimeline || normalized.panelImages) {
        throw new BadRequestException('splitParts tidak dapat digabung dengan splitTimeline atau panelImages.');
      }
      const parsed = splitPartsSchema.safeParse(rawSplitParts);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new BadRequestException(`splitParts.${issue.path.join('.')}: ${issue.message}`);
      }
      normalized.splitParts = parsed.data;
    }
    return normalized;
  });
}

function validateRangesSplitParts(
  ranges: ManualRange[],
  splitScreen: SplitScreenConfig | null,
): ManualRange[] {
  return ranges.map((range) => {
    if (range.splitParts == null) return range;
    const cuts = editorEffectiveCuts(range.start, range.end, range.primarySegments);
    return {
      ...range,
      splitParts: validateAndNormalizeSplitParts(range.splitParts, cuts, splitScreen),
    };
  });
}

function stripStoredRangeFilePaths(ranges: ManualRange[] | null): CreateJobDto['ranges'] {
  if (!ranges) return undefined;
  const stripImg = (img?: { kind: 'upload'; mediaType: 'image'; mediaId: string; filePath?: string; label?: string }) => {
    if (!img) return undefined;
    const { filePath: _path, ...rest } = img;
    return rest;
  };
  return ranges.map(({ splitParts, panelImages, ...range }) => ({
    ...range,
    ...(panelImages ? {
      panelImages: {
        ...(panelImages.top ? { top: stripImg(panelImages.top) } : {}),
        ...(panelImages.bottom ? { bottom: stripImg(panelImages.bottom) } : {}),
      },
    } : {}),
    ...(splitParts ? {
      splitParts: splitParts.map((part) => {
        if (part.kind !== 'banners' || !part.panelImages) return part;
        return {
          ...part,
          panelImages: {
            ...(part.panelImages.top ? { top: stripImg(part.panelImages.top) } : {}),
            ...(part.panelImages.bottom ? { bottom: stripImg(part.panelImages.bottom) } : {}),
          },
        };
      }),
    } : {}),
  }));
}

function sanitizePanelImageSource(
  raw: { mediaId?: string; label?: string } | null | undefined,
) {
  if (!raw || typeof raw !== 'object') return undefined;
  const mediaId = typeof raw.mediaId === 'string' ? raw.mediaId.trim() : '';
  if (!mediaId) return undefined;
  const label = sanitizeMomentText(raw.label, 200);
  return {
    kind: 'upload' as const,
    mediaType: 'image' as const,
    mediaId,
    ...(label ? { label } : {}),
  };
}

/** trim + batas panjang; kosong -> undefined agar field opsional tidak ikut terkirim. */
function sanitizeMomentText(
  raw: string | undefined,
  max: number,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return Array.from(trimmed).slice(0, max).join('').trimEnd();
}
