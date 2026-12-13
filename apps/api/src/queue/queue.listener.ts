import {
  Inject,
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { JobStatus, Prisma } from '@prisma/client';
import { rm } from 'node:fs/promises';
import { resolveClipPath } from '../clips/clip-path';
import { AppConfig } from '../config/app-config.service';
import { Queue, QueueEvents } from 'bullmq';
import type { ClipResult, JobData, JobProgress, JobResult, TranscriptSource } from '@clipper/shared';
import {
  DEFAULT_TRANSCRIPT_SOURCE,
  normalizeCaptionStyle,
  normalizeHookMotion,
  normalizeFreeCrop, normalizeHookTemplate,
  normalizeSourceWatermark,
} from '@clipper/shared';
import { CLIP_PUBLICATION_SELECT } from '../clips/clip-publications';
import { sanitizeEditorCaptionSource } from '../clips/clip-editor-nle.helpers';
import { backfillSnapshotResolvedSplitTimeline, buildInitialClipEditorSnapshot } from '../clips/clip-editor.service';
import { readClipHookSettings } from '../clips/clip-hook-settings';
import { demoClipReceipt, lockDemoAccount } from '../demo/demo-clip-quota';
import { DEMO_CLIP_QUOTA_EXHAUSTED } from '../demo/demo-policy';
import { PrismaService } from '../prisma/prisma.service';
import { readClipEngagement, readJobEngagement } from '../workspaces/engagement-settings';
import { latestPerAccount } from '../publish/publish-helpers';
import { platformCaptionsJson, sanitizeClipSocialMetadata, sanitizeClipTranscript, sanitizePlatformCaptions } from './clip-social';
import { JobEventsService } from './job-events.service';
import type { StoredWatermarkValue } from '../watermarks/watermark-helpers';
import type { StoredOutro } from '../outros/outro-helpers';
import {
  QUEUE_EVENTS,
  QUEUE_NAME,
  abandonedEditorCompositionKey,
  abandonedEditorRenderKey,
  bullJobIdForRun,
  clipBelongsToRun,
  computePendingClipsCount,
  isClipEditorAuxJobId,
  isClipEditorRenderId,
  isClipMergeJobId,
  parseDbJobId,
} from './queue.constants';

/** Interval pemeriksaan job basi (ms). */
const RECOVERY_INTERVAL_MS = 60_000;
/** Umur minimum job yang hilang dari Redis sebelum ditandai gagal. */
const STALE_JOB_MAX_AGE_MS = 3_600_000;

/**
 * Satu-satunya penulis status job selain endpoint create. Setiap update menulis
 * ke database lalu mem-publish snapshot, jadi kolom DB dan SSE tidak pernah
 * berbeda.
 */
@Injectable()
export class QueueListener implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(QueueListener.name);
  private recoveryTimer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(QUEUE_EVENTS) private readonly events: QueueEvents,
    @InjectQueue(QUEUE_NAME) private readonly queue: Queue<JobData>,
    private readonly prisma: PrismaService,
    private readonly jobEvents: JobEventsService,
    private readonly config: AppConfig,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.events.waitUntilReady();

    this.events.on('progress', ({ jobId, data }) => {
      void this.onProgress(jobId, data).catch((error) =>
        this.logger.error(`progress ${jobId}: ${errorMessage(error)}`),
      );
    });

    this.events.on('completed', ({ jobId, returnvalue }) => {
      void this.onCompleted(jobId, returnvalue).catch((error) =>
        this.logger.error(`completed ${jobId}: ${errorMessage(error)}`),
      );
    });

    this.events.on('failed', ({ jobId, failedReason }) => {
      void this.onFailed(jobId, failedReason).catch((error) =>
        this.logger.error(`failed ${jobId}: ${errorMessage(error)}`),
      );
    });

    this.events.on('error', (error) =>
      this.logger.warn(`queue events: ${errorMessage(error)}`),
    );

    // Pulihkan status job basi: event BullMQ bisa hilang saat Redis/worker restart.
    void this.recoverStaleJobs().catch((error) =>
      this.logger.error(`recovery: ${errorMessage(error)}`),
    );
    this.recoveryTimer = setInterval(() => {
      void this.recoverStaleJobs().catch((error) =>
        this.logger.error(`recovery: ${errorMessage(error)}`),
      );
    }, RECOVERY_INTERVAL_MS);
    this.recoveryTimer.unref?.();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
    await this.events.close();
    await this.queue.close();
  }

  private async onProgress(bullJobId: string, data: unknown): Promise<void> {
    if (isClipEditorRenderId(bullJobId) || isClipEditorAuxJobId(bullJobId) || isClipMergeJobId(bullJobId)) return;
    const active = await this.resolveActiveRun(bullJobId);
    if (!active) return; // jangan hidupkan ulang job selesai/batal atau run lama

    const { jobId, runSeq, demoUserId } = active;
    const progress = parseJobProgress(data);
    if (!progress) return;

    // Worker mengirim payload `clip` tepat setelah file klip selesai dirender.
    // Simpan lebih awal supaya snapshot SSE sudah memuat klip yang sedang jadi.
    if (progress.clip) await this.saveProgressClip(jobId, bullJobId, progress.clip, demoUserId);

    await this.prisma.job.updateMany({
      where: {
        id: jobId,
        runSeq,
        status: { in: [JobStatus.queued, JobStatus.running] },
        startedAt: null,
      },
      data: { startedAt: new Date() },
    });

    const updated = await this.prisma.job.updateMany({
      where: {
        id: jobId,
        runSeq,
        status: { in: [JobStatus.queued, JobStatus.running] },
      },
      data: {
        status: JobStatus.running,
        stage: progress.stage,
        progress: Math.min(100, Math.max(0, Math.round(progress.percent))),
        message: progress.message ?? null,
      },
    });

    if (updated.count === 0) return;

    await this.emit(jobId);
  }

  private async onCompleted(
    bullJobId: string,
    returnvalue: unknown,
  ): Promise<void> {
    if (isClipMergeJobId(bullJobId)) return;
    if (isClipEditorAuxJobId(bullJobId)) return this.cleanAbandonedEditorComposition(bullJobId);
    if (isClipEditorRenderId(bullJobId)) return this.cleanAbandonedEditorRender(bullJobId);
    const active = await this.resolveActiveRun(bullJobId);
    if (!active) return; // abaikan hasil worker setelah selesai/batal atau dari run lama

    const { jobId, runSeq } = active;
    let result = parseJobResult(returnvalue);

    if (!result) {
      const job = await this.queue.getJob(bullJobId);
      result = parseJobResult(job?.returnvalue);
    }

    if (!result) {
      await this.fail(jobId, 'Worker selesai tanpa hasil clip yang valid.', runSeq);
      return;
    }

    const clips = result.clips.flatMap((clip) => {
      const filePath = clipFilePath(jobId, clip.file);
      if (!filePath) return [];
      const editorCaptionSource = sanitizeEditorCaptionSource(clip.editorCaptionSource);

      return [{
        title: clip.title,
        startSec: clip.start,
        endSec: clip.end,
        filePath,
        manualRangeIndex: clip.manualRangeIndex,
        resolvedSplitTimeline: clip.resolvedSplitTimeline,
        ...sanitizeClipSocialMetadata(clip),
        platformCaptions: platformCaptionsJson(sanitizePlatformCaptions(clip.platformCaptions)) ?? Prisma.DbNull,
        ...sanitizeClipRetentionMetadata(clip),
        transcript: sanitizeClipTranscript(clip.transcript),
        ...(editorCaptionSource ? { editorCaptionSource: editorCaptionSource as unknown as Prisma.InputJsonValue } : {}),
      }];
    });

    if (active.demoUserId && clips.length === 0) {
      await this.fail(jobId, 'Worker selesai tanpa hasil clip yang valid.', runSeq);
      return;
    }

    // Idempoten: recovery bisa memanggil ini ulang setelah event `completed`
    // pertama hilang, dan klip bisa sudah dibuat lebih awal lewat progress.
    // Upsert per filePath: buat yang belum ada, perbarui metadata yang sudah
    // ada, dan jangan hidupkan ulang klip yang sudah dihapus pengguna.
    const transitioned = await this.prisma.$transaction(async (tx) => {
      if (active.demoUserId) await lockDemoAccount(tx, active.demoUserId);
      const receipt = active.demoUserId ? await demoClipReceipt(tx, active.demoUserId) : null;
      const exhausted = receipt !== null && (
        !receipt.startsWith(`${jobId}/`) || !clipBelongsToRun(receipt, runSeq)
      );

      // Lock the active run before reading its clips, so progress and completion see each other's writes.
      const updated = await tx.job.updateMany({
        where: {
          id: jobId,
          runSeq,
          status: { in: [JobStatus.queued, JobStatus.running] },
        },
        data: exhausted
          ? { status: JobStatus.failed, error: DEMO_CLIP_QUOTA_EXHAUSTED, finishedAt: new Date() }
          : {
              status: JobStatus.done,
              stage: 'save',
              progress: 100,
              message: null,
              error: null,
              finishedAt: new Date(),
            },
      });
      if (!updated.count) return false;
      if (exhausted) return true;

      const existing = await tx.job.findUnique({
        where: { id: jobId },
        include: { clips: { select: { id: true, filePath: true, deletedAt: true, editorSettings: true } } },
      });
      const byFilePath = new Map(existing?.clips.map((clip) => [clip.filePath, clip]));
      // A demo receipt survives hard deletion, so only update its existing clip.
      const accepted = !active.demoUserId ? clips : receipt === null
        ? clips.slice(0, 1)
        : clips.filter((clip) => clip.filePath === receipt && byFilePath.has(clip.filePath));

      for (const { manualRangeIndex, resolvedSplitTimeline, ...clip } of accepted) {
        const found = byFilePath.get(clip.filePath);

        if (!found) {
          const initialSnapshot = existing
            ? buildInitialClipEditorSnapshot(
                existing,
                {
                  title: clip.title,
                  startSec: clip.startSec,
                  endSec: clip.endSec,
                  hookText: clip.hookText ?? null,
                  engagement: (clip.engagement ?? null) as Prisma.JsonValue,
                },
                manualRangeIndex,
                resolvedSplitTimeline,
              )
            : undefined;
          const created = await tx.clip.create({
            data: {
              ...clip,
              ...(initialSnapshot ? { editorSettings: initialSnapshot as unknown as Prisma.InputJsonValue } : {}),
              jobId,
              workspaceId: existing?.workspaceId ?? null,
            },
          });
          byFilePath.set(clip.filePath, {
            id: created.id,
            filePath: clip.filePath,
            deletedAt: null,
            editorSettings: (initialSnapshot ?? null) as Prisma.JsonValue,
          });
          continue;
        }

        if (found.deletedAt) continue; // klip yang dihapus tidak dibangkitkan

        const backfilledSettings = backfillSnapshotResolvedSplitTimeline(
          found.editorSettings,
          resolvedSplitTimeline,
        );
        await tx.clip.update({
          where: { id: found.id },
          data: {
            caption: clip.caption,
            hashtags: clip.hashtags,
            platformCaptions: clip.platformCaptions,
            transcript: clip.transcript,
            viralScore: clip.viralScore,
            hookText: clip.hookText,
            engagement: clip.engagement,
            ...(clip.editorCaptionSource !== undefined ? { editorCaptionSource: clip.editorCaptionSource } : {}),
            ...(backfilledSettings ? { editorSettings: backfilledSettings as unknown as Prisma.InputJsonValue } : {}),
          },
        });
      }

      if (active.demoUserId && receipt === null) {
        await tx.user.update({
          where: { id: active.demoUserId },
          data: { demoClipFilePath: accepted[0].filePath },
        });
      }
      return true;
    });

    if (!transitioned) return;

    await this.emit(jobId);
    this.jobEvents.close(jobId);
  }

  /**
   * Simpan satu klip dari payload progress worker. Idempoten per jobId+filePath:
   * klip yang sudah ada (mis. event progress terkirim dua kali) tidak
   * diduplikasi. Transaksi mengunci baris job sebelum membaca atau menulis klip.
   */
  private async saveProgressClip(
    jobId: string,
    bullJobId: string,
    clip: ClipResult,
    demoUserId: string | null,
  ): Promise<void> {
    const filePath = clipFilePath(jobId, clip.file);
    if (!filePath) return;
    const editorCaptionSource = sanitizeEditorCaptionSource(clip.editorCaptionSource);

    const data = {
      title: clip.title,
      startSec: clip.start,
      endSec: clip.end,
      filePath,
      ...sanitizeClipSocialMetadata(clip),
      platformCaptions: platformCaptionsJson(sanitizePlatformCaptions(clip.platformCaptions)) ?? Prisma.DbNull,
      ...sanitizeClipRetentionMetadata(clip),
      transcript: sanitizeClipTranscript(clip.transcript),
      ...(editorCaptionSource ? { editorCaptionSource: editorCaptionSource as unknown as Prisma.InputJsonValue } : {}),
    };

    await this.prisma.$transaction(async (tx) => {
      if (demoUserId) await lockDemoAccount(tx, demoUserId);
      const activeJob = await tx.job.findUnique({
        where: { id: jobId },
        select: { status: true, runSeq: true },
      });
      if (
        !activeJob ||
        (activeJob.status !== JobStatus.queued && activeJob.status !== JobStatus.running) ||
        bullJobIdForRun(jobId, activeJob.runSeq) !== bullJobId
      ) {
        return; // job sudah dihapus, selesai/batal, atau sudah masuk run baru
      }

      if (demoUserId && await demoClipReceipt(tx, demoUserId) !== null) return;
      const active = await tx.job.updateMany({
        where: { id: jobId, runSeq: activeJob.runSeq, status: { in: [JobStatus.queued, JobStatus.running] } },
        data: { status: JobStatus.running },
      });
      if (!active.count) return;
      if (demoUserId) {
        await tx.user.update({ where: { id: demoUserId }, data: { demoClipFilePath: filePath } });
      }

      const found = await tx.clip.findFirst({
        where: { jobId, filePath },
        select: { id: true },
      });
      if (found) return;

      const job = await tx.job.findUnique({ where: { id: jobId } });
      if (!job) return;
      const initialSnapshot = buildInitialClipEditorSnapshot(
        job,
        {
          title: data.title,
          startSec: data.startSec,
          endSec: data.endSec,
          hookText: data.hookText ?? null,
          engagement: (data.engagement ?? null) as Prisma.JsonValue,
        },
        clip.manualRangeIndex,
        clip.resolvedSplitTimeline,
      );
      await tx.clip.create({
        data: {
          ...data,
          editorSettings: initialSnapshot as unknown as Prisma.InputJsonValue,
          jobId,
          workspaceId: job.workspaceId ?? null,
        },
      });
    });
  }

  private async cleanAbandonedEditorRender(renderId: string): Promise<void> {
    const client = await this.queue.client;
    if (!(await client.get(abandonedEditorRenderKey(renderId)))) return;
    const path = resolveClipPath(this.config.clipsDir, renderId);
    if (path) await rm(path, { recursive: true, force: true });
    await client.del(abandonedEditorRenderKey(renderId));
  }

  private async cleanAbandonedEditorComposition(jobId: string): Promise<void> {
    const client = await this.queue.client;
    const relPath = await client.get(abandonedEditorCompositionKey(jobId));
    if (!relPath) return;
    if (relPath.startsWith('.editor-composition/') && relPath.endsWith('.mp4')) {
      const target = resolveClipPath(this.config.clipsDir, relPath);
      if (target) await rm(target, { force: true }).catch(() => undefined);
    }
    await client.del(abandonedEditorCompositionKey(jobId));
  }

  private async onFailed(bullJobId: string, failedReason: string): Promise<void> {
    if (isClipMergeJobId(bullJobId)) return;
    if (isClipEditorAuxJobId(bullJobId)) return this.cleanAbandonedEditorComposition(bullJobId);
    if (isClipEditorRenderId(bullJobId)) return this.cleanAbandonedEditorRender(bullJobId);
    const active = await this.resolveActiveRun(bullJobId);
    if (!active) return; // worker berhenti karena selesai/batal atau berasal dari run lama
    await this.fail(active.jobId, humanizeError(failedReason), active.runSeq);
  }

  /**
   * Pulihkan job yang status DB-nya tertinggal (queued/running) padahal BullMQ
   * sudah selesai/gagal — biasanya karena event `completed`/`failed` hilang
   * saat Redis atau worker restart. Dijalankan saat init dan tiap 60 detik.
   */
  private async recoverStaleJobs(): Promise<void> {
    const jobs = await this.prisma.job.findMany({
      where: { status: { in: [JobStatus.queued, JobStatus.running] } },
      select: { id: true, runSeq: true, createdAt: true, queuedAt: true },
    });

    for (const job of jobs) {
      try {
        const bullJobId = bullJobIdForRun(job.id, job.runSeq);
        const bullJob = await this.queue.getJob(bullJobId);

        if (!bullJob) {
          // Job sudah hilang dari Redis; hanya gagalkan yang cukup tua agar
          // job yang baru dibuat/diedit (race dengan queue.add) tidak ikut tersentuh.
          const queuedMs = Math.max(
            job.createdAt.getTime(),
            job.queuedAt.getTime(),
          );
          if (Date.now() - queuedMs > STALE_JOB_MAX_AGE_MS) {
            await this.fail(
              job.id,
              'Job hilang dari antrean (worker/redis restart). Jalankan ulang.',
              job.runSeq,
            );
          }
          continue;
        }

        const state = await bullJob.getState();
        if (state === 'completed') {
          await this.onCompleted(bullJobId, bullJob.returnvalue);
        } else if (state === 'failed') {
          await this.onFailed(
            bullJobId,
            bullJob.failedReason || 'Job gagal tanpa alasan yang dilaporkan.',
          );
        }
      } catch (error) {
        this.logger.warn(`recovery ${job.id}: ${errorMessage(error)}`);
      }
    }
  }

  /**
   * Pastikan event BullMQ milik run aktif terbaru dari job yang masih
   * queued/running. Event terlambat setelah job selesai (done), batal
   * (cancelled), atau sudah diedit ke runSeq baru akan diabaikan.
   */
  private async resolveActiveRun(
    bullJobId: string,
  ): Promise<{ jobId: string; runSeq: number; demoUserId: string | null } | null> {
    const jobId = parseDbJobId(bullJobId);
    const job = await this.prisma.job.findUnique({
      where: { id: jobId },
      select: { status: true, runSeq: true, user: { select: { id: true, role: true } } },
    });
    if (!job) return null;
    if (job.status !== JobStatus.queued && job.status !== JobStatus.running) {
      return null;
    }
    if (bullJobIdForRun(jobId, job.runSeq) !== bullJobId) {
      return null;
    }
    return { jobId, runSeq: job.runSeq, demoUserId: job.user?.role === 'demo' ? job.user.id : null };
  }

  private async fail(
    jobId: string,
    message: string,
    runSeq?: number,
  ): Promise<void> {
    const updated = await this.prisma.job.updateMany({
      // Hanya job yang masih berjalan di run yang sama yang boleh digagalkan;
      // job done/cancelled atau run baru tidak disentuh walau event terlambat.
      where: {
        id: jobId,
        ...(runSeq !== undefined ? { runSeq } : {}),
        status: { in: [JobStatus.queued, JobStatus.running] },
      },
      data: {
        status: JobStatus.failed,
        error: message,
        finishedAt: new Date(),
      },
    });

    if (updated.count === 0) return; // sudah selesai/dibatalkan/diedit: biarkan statusnya

    await this.emit(jobId);
    this.jobEvents.close(jobId);
  }

  private async emit(jobId: string): Promise<void> {
    const job = await this.prisma.job.findUnique({
      where: { id: jobId },
      include: {
        clips: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            workspaceId: true,
            title: true,
            startSec: true,
            endSec: true,
            filePath: true,
            caption: true,
            hashtags: true,
            platformCaptions: true,
            viralScore: true,
            hookText: true,
            editorSettings: true,
            engagement: true,
            editorRevision: true,
            downloadedAt: true,
            deletedAt: true,
            publications: CLIP_PUBLICATION_SELECT,
          },
        },
      },
    });

    if (!job) return;

    this.jobEvents.publish({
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
      clips: job.clips.map(({ publications, filePath: _filePath, engagement, editorSettings, ...clip }) => ({
        ...clip,
        activeRender: null,
        ...readClipEngagement(engagement),
        ...readClipHookSettings(editorSettings, job),
        workspaceId: clip.workspaceId ?? null,
        platformCaptions: sanitizePlatformCaptions(clip.platformCaptions),
        publications: latestPerAccount(publications),
      })),
    }, job.userId ?? undefined);
  }
}

function sanitizeClipRetentionMetadata(clip: ClipResult) {
  const { viralScore, hookText } = clip;
  const engagement = readClipEngagement(clip);
  return {
    engagement: Object.keys(engagement).length ? engagement : Prisma.DbNull,
    viralScore: typeof viralScore === 'number' && Number.isFinite(viralScore)
      ? Math.min(100, Math.max(0, Math.round(viralScore)))
      : null,
    hookText: typeof hookText === 'string'
      ? Array.from(hookText.trim()).slice(0, 80).join('').trimEnd() || null
      : null,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;

  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function parseJobProgress(data: unknown): JobProgress | null {
  const parsed = parseJson(data);
  if (!parsed || typeof parsed !== 'object') return null;

  const candidate = parsed as Partial<JobProgress>;
  if (typeof candidate.stage !== 'string') return null;
  if (typeof candidate.percent !== 'number') return null;

  const clip = parseClipResult(candidate.clip);

  return {
    stage: candidate.stage,
    percent: candidate.percent,
    message: typeof candidate.message === 'string' ? candidate.message : undefined,
    // Klip yang tidak valid diabaikan; progress-nya tetap dipakai.
    ...(clip ? { clip } : {}),
  };
}

/** Validasi minimal satu klip hasil worker (dipakai progress & returnvalue). */
function parseClipResult(value: unknown): ClipResult | null {
  if (!value || typeof value !== 'object') return null;

  const clip = value as Partial<ClipResult>;
  if (
    typeof clip.title !== 'string' ||
    typeof clip.start !== 'number' ||
    typeof clip.end !== 'number' ||
    typeof clip.file !== 'string'
  ) {
    return null;
  }

  return clip as ClipResult;
}

function parseJobResult(value: unknown): JobResult | null {
  const parsed = parseJson(value);
  if (!parsed || typeof parsed !== 'object') return null;

  const clips = (parsed as Partial<JobResult>).clips;
  if (!Array.isArray(clips)) return null;

  const valid = clips.flatMap((clip) => {
    const parsedClip = parseClipResult(clip);
    return parsedClip ? [parsedClip] : [];
  });

  if (valid.length === 0) return null;

  return { clips: valid };
}

/** Path disimpan relatif terhadap CLIPS_DIR: <jobId>/<file>. */
function clipFilePath(jobId: string, file: string): string | null {
  const relative = file.replace(/^[/\\]+/, '');
  const normalized = relative.split(/[/\\]+/).filter((part) => part && part !== '.');

  if (normalized.length === 0 || normalized.includes('..')) return null;

  return [jobId, ...normalized].join('/');
}

/** failedReason BullMQ bisa berupa stack trace atau JSON; ambil bagian yang terbaca. */
function humanizeError(failedReason: string): string {
  const parsed = parseJson(failedReason);
  if (parsed && typeof parsed === 'object' && 'message' in parsed) {
    const message = (parsed as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) {
      return message.trim().slice(0, 1000);
    }
  }

  const firstLine = failedReason.split('\n')[0]?.trim();
  return (firstLine || 'Job gagal tanpa alasan yang dilaporkan.').slice(0, 1000);
}
