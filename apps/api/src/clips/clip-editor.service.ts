import {
  BadGatewayException, BadRequestException, ConflictException, ForbiddenException, GatewayTimeoutException,
  HttpException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException,
  Optional,
} from '@nestjs/common';
import { YtdlpCookiesService } from '../ytdlp-cookies/ytdlp-cookies.service';
import { InjectQueue } from '@nestjs/bullmq';
import { JobStatus, Prisma } from '@prisma/client';
import type { Job, Queue, QueueEvents } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { lstat, rm, unlink } from 'node:fs/promises';
import { extname } from 'node:path';
import {
  ASPECT_RATIOS, CAPTION_LANGUAGES, DEFAULT_ASPECT, DEFAULT_CAPTION_LANGUAGE, DEFAULT_REFRAME,
  DEFAULT_TRANSCRIPT_SOURCE, REFRAME_MODES, TRANSCRIPT_SOURCES, normalizeCaptionStyle,
  normalizeFreeCrop, normalizeSplitSyncOffset, normalizeHookMotion, normalizeHookTemplate, normalizeSourceWatermark, normalizeWorkspaceCaptionContext,
} from '@clipper/shared';
import type {
  ClipActiveRenderSummary, ClipEditorActiveRendersResponse, ClipEditorRenderMode, ClipEditorRenderProgress, ClipEditorRenderStatus, ClipEditorResponse, ClipEditorSettings, ClipResult, JobData, JobResult, ManualRange,
  ClipEditorSourcePrep, SplitScreenClipSource, PrimaryMediaSource, SaveClipEditorRequest, SaveClipEditorResponse, SplitScreenConfig, ThreePanelImageSource, UserRole,
} from '@clipper/shared';
import { AppConfig } from '../config/app-config.service';
import { DemoService } from '../demo/demo.service';
import { resolveSourceWatermarkForJob } from '../jobs/source-info';
import { resolveExistingMediaFile } from '../media/media-helpers';
import { MediaResolverService } from '../media/media-resolver.service';
import { OutrosService } from '../outros/outros.service';
import { PrismaService } from '../prisma/prisma.service';
import { platformCaptionsJson, sanitizeClipSocialMetadata, sanitizeClipTranscript, sanitizePlatformCaptions } from '../queue/clip-social';
import { JobEventsService } from '../queue/job-events.service';
import { QUEUE_EVENTS, QUEUE_NAME, abandonedEditorRenderKey, cancelKey, isClipEditorRenderId } from '../queue/queue.constants';
import { normalizeStoredWatermarks, serializeWatermarkValue, type WatermarkJobPayload } from '../watermarks/watermark-helpers';
import { WatermarksService } from '../watermarks/watermarks.service';
import { readClipEngagement, readEngagementSettings, selectionPayload } from '../workspaces/engagement-settings';
import { parseClipEditorRequest } from './clip-editor-settings';
import { ClipEditorSourceService, MAX_SECONDARY_EDITOR_SPAN_SEC, workspaceScopeId } from './clip-editor-source.service';
import { hookThumbnailFilePath, resolveClipPath } from './clip-path';

/** Render budget, counted from the moment the worker picks the job up. */
const WAIT_MS = 10 * 60 * 1000;
/** Max time a render may sit in the queue before it starts. */
const QUEUE_WAIT_MS = 20 * 60 * 1000;
const QUEUE_POLL_MS = 2000;
const QUEUED_STATES = new Set(['waiting', 'prioritized', 'delayed', 'waiting-children']);
/** A save lock never outlives the queue wait plus the render wait plus this margin, even if the finish promise never settles. */
const LOCK_MARGIN_MS = 30 * 1000;
const RENDER_STATE_TTL_MS = 60 * 60 * 1000;
const RENDER_STATE_CAP = 500;
const GENERIC_FAILURE = 'Render klip gagal. Klip asli tidak berubah.';
const CANCELLED_FAILURE = 'Render dibatalkan.';
class QueueWaitTimeout extends Error {}
class RenderCancelled extends Error {}
type RenderState = ClipEditorRenderStatus & {
  userId: string;
  sourceClipId: string;
  jobId: string;
  workspaceId: string | null;
  title: string;
  mode: ClipEditorRenderMode;
  pendingSettings: ClipEditorSettings;
  startedAt: number;
  updatedAt: number;
  cancelled?: boolean;
  committing?: boolean;
};
/** How long a finished render stays reportable through the active/finished endpoints. */
const FINISHED_WINDOW_MS = 15 * 60 * 1000;
type EditorClip = Prisma.ClipGetPayload<{ include: { job: true } }>;
type EditorSource = Pick<ClipEditorResponse['clip'], 'url' | 'primarySource'>;
type EditorSnapshot = { settings: ClipEditorSettings; source: EditorSource; range: Pick<ManualRange, 'panelImages' | 'splitTimeline' | 'primarySegments'> };
type SecondaryRange = { clipId: string; start: number; end: number };
type EditorJob = JobData & { watermarks: WatermarkJobPayload[]; watermark: WatermarkJobPayload | null; outro: { filePath: string; durationSec: number } | null };

@Injectable()
export class ClipEditorService {
  private readonly logger = new Logger(ClipEditorService.name);
  /** In-memory render state; lost on API restart (the status endpoint then answers 404). */
  private readonly renders = new Map<string, RenderState>();
  /** Source clips with a save in flight, so double submits cannot race. Each lock carries a safety timer. */
  private readonly savingClips = new Map<string, { timer: ReturnType<typeof setTimeout> }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly media: MediaResolverService,
    private readonly watermarks: WatermarksService,
    private readonly outros: OutrosService,
    private readonly demo: DemoService,
    private readonly editorSource: ClipEditorSourceService,
    @InjectQueue(QUEUE_NAME) private readonly queue: Queue<EditorJob, JobResult>,
    @Inject(QUEUE_EVENTS) private readonly events: QueueEvents,
    @Optional() private readonly ytdlpCookies?: YtdlpCookiesService,
    @Optional() jobEvents?: JobEventsService,
  ) {
    // Editor renders are not DB jobs, so the queue listener skips them; keep their latest worker progress here.
    jobEvents?.setEditorRenderLookup((userId) => this.activeRenderByClipId(userId));
    this.events.on?.('progress', ({ jobId, data }) => this.recordProgress(jobId, data));
  }

  private recordProgress(renderId: string, data: unknown) {
    const render = this.renders.get(renderId);
    const progress = data as Partial<ClipEditorRenderProgress> | null;
    if (render?.status !== 'rendering' || typeof progress?.stage !== 'string' || typeof progress.percent !== 'number' || !Number.isFinite(progress.percent)) return;
    render.progress = {
      stage: progress.stage,
      percent: Math.min(100, Math.max(0, Math.round(progress.percent))),
      ...(typeof progress.message === 'string' ? { message: progress.message } : {}),
    };
  }

  async get(
    id: string,
    userId: string,
    sourceRange?: { start: number; end: number },
    secondaryRange?: SecondaryRange,
  ): Promise<ClipEditorResponse> {
    const clip = await this.findOwned(id, userId);
    const { source, settings, range } = snapshot(clip);
    if (secondaryRange) {
      const { clipId } = secondaryRange;
      const secondary = secondaryVideos(settings).find((clip) =>
        clip.id === clipId && clip.kind === 'url' && clip.url);
      if (!secondary) throw new NotFoundException('Video sekunder editor tidak tersedia.');
      secondaryRange = { clipId: secondary.id, ...clampSecondaryRange(secondary, secondaryRange) };
    }
    const directSourceUrl = await this.browserSourceUrl(source, userId);
    const needsOriginal = needsPreparedOriginalSource(source);
    const prepRange = resolveSourcePrepRange(settings, sourceRange);
    const prepared = !directSourceUrl && needsOriginal
      ? await this.editorSource.resolveForGet(id, userId, source.url, prepRange.start, prepRange.end)
      : null;
    const sourceUrl = directSourceUrl ?? prepared?.sourceUrl ?? null;
    const sourceTimelineOffset = directSourceUrl
      ? 0
      : prepared?.sourceTimelineOffset;
    const sourcePrep = directSourceUrl ? null : prepared?.sourcePrep ?? (needsOriginal
      ? { status: 'unavailable' as const, rangeKey: formatEditorRangeKey(prepRange.start, prepRange.end) }
      : null);
    const secondarySources = await this.secondarySources(id, userId, settings, range?.splitTimeline, secondaryRange);
    return {
      clip: { id: clip.id, jobId: clip.jobId, title: clip.title, startSec: clip.startSec, endSec: clip.endSec, editorRevision: clip.editorRevision, ...source },
      settings,
      sourceUrl,
      ...(sourceTimelineOffset !== undefined ? { sourceTimelineOffset } : {}),
      ...(sourcePrep ? { sourcePrep } : {}),
      ...(secondarySources ? { secondarySources } : {}),
      ...(settings.splitScreen?.enabled && settings.splitScreen.layout !== 'three_panel' && range?.splitTimeline?.length
        ? { splitTimeline: range.splitTimeline } : {}),
      activeRender: this.activeRender(id, userId),
      lastRender: this.lastFailure(id, userId),
    };
  }

  private async secondarySources(
    id: string, userId: string, settings: ClipEditorSettings, timeline: ManualRange['splitTimeline'],
    requested?: SecondaryRange,
  ): Promise<ClipEditorResponse['secondarySources']> {
    const clips = secondaryVideos(settings);
    if (!clips.length) return undefined;
    const entries = await Promise.all(clips.map(async (clip) => {
      if (clip.kind === 'url' && clip.url) {
        const { start, end } = requested?.clipId === clip.id ? requested : secondaryPrepRange(settings, clip, timeline);
        const prepared = await this.editorSource.resolveForGet(id, userId, clip.url, start, end, clip.id);
        return [clip.id, {
          url: prepared.sourceUrl ? `/api${prepared.sourceUrl}` : null,
          timelineOffset: prepared.sourceTimelineOffset,
          prep: prepared.sourcePrep,
        }] as const;
      }
      const url = clip.kind === 'url' || clip.clipId === id
        ? null : await this.browserSourceUrl({ url: '', primarySource: clip }, userId);
      return [clip.id, { url, timelineOffset: clip.startSec ?? 0, prep: null }] as const;
    }));
    return Object.fromEntries(entries);
  }

  async retrySource(id: string, userId: string, range?: { start: number; end: number }, secondaryClipId?: string): Promise<ClipEditorSourcePrep> {
    const { settings, source, range: savedRange } = snapshot(await this.findOwned(id, userId));
    if (secondaryClipId !== undefined) {
      const clip = secondaryVideos(settings).find((clip) => clip.id === secondaryClipId);
      if (clip?.kind !== 'url' || !clip.url) throw new NotFoundException('Video sekunder editor tidak tersedia.');
      const { start, end } = range ? clampSecondaryRange(clip, range) : secondaryPrepRange(settings, clip, savedRange?.splitTimeline);
      return this.editorSource.retryPrepare(id, userId, clip.url, start, end, clip.id);
    }
    if (!needsPreparedOriginalSource(source)) throw new NotFoundException('Video sumber editor tidak tersedia.');
    const { start, end } = resolveSourcePrepRange(settings, range);
    return this.editorSource.retryPrepare(id, userId, source.url, start, end);
  }

  private lastFailure(id: string, userId: string): ClipEditorResponse['lastRender'] {
    this.pruneRenders();
    const latestTerminal = Array.from(this.renders).reverse()
      .filter(([, render]) => render.status !== 'rendering' && render.userId === userId && render.sourceClipId === id)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)[0];
    if (!latestTerminal || latestTerminal[1].status !== 'failed' || latestTerminal[1].cancelled) return null;
    const [renderId, { mode, error, pendingSettings }] = latestTerminal;
    return { renderId, mode, status: 'failed', error: error ?? GENERIC_FAILURE, pendingSettings };
  }

  private activeRender(id: string, userId: string): ClipEditorResponse['activeRender'] {
    const active = Array.from(this.renders).find(([, render]) =>
      render.status === 'rendering' && render.userId === userId && render.sourceClipId === id);
    if (!active) return null;
    const [renderId, render] = active;
    const progress = this.progressWithElapsed(render);
    return { renderId, mode: render.mode, status: 'rendering', pendingSettings: render.pendingSettings,
      ...(progress ? { progress } : {}) };
  }

  private progressWithElapsed(render: RenderState): ClipEditorRenderProgress | undefined {
    if (render.status !== 'rendering' || !render.progress) return undefined;
    return {
      ...render.progress,
      elapsedSec: Math.max(0, Math.round((Date.now() - render.startedAt) / 1000)),
    };
  }

  /** Source clip ids the user is re-rendering right now (status 'rendering' only). */
  activeClipIds(userId: string): string[] {
    return this.activeRenders(userId).map((render) => render.clipId);
  }

  activeRenderByClipId(userId: string): Map<string, ClipActiveRenderSummary> {
    return new Map(this.activeRenders(userId).map((render) => [render.clipId, render]));
  }

  /** Active render details for progress badges outside the editor page. */
  activeRenders(userId: string): ClipEditorActiveRendersResponse['active'] {
    return Array.from(this.renders)
      .filter(([, render]) => render.status === 'rendering' && render.userId === userId)
      .map(([renderId, render]) => {
        const progress = this.progressWithElapsed(render);
        return {
          renderId,
          clipId: render.sourceClipId,
          jobId: render.jobId, workspaceId: render.workspaceId, title: render.title, mode: render.mode, status: 'rendering' as const,
          ...(progress ? { progress } : {}),
        };
      });
  }

  /** Renders of the user that ended within the last 15 minutes. */
  finishedRenders(userId: string): ClipEditorActiveRendersResponse['finished'] {
    const cutoff = Date.now() - FINISHED_WINDOW_MS;
    return Array.from(this.renders)
      .filter(([, render]) => render.userId === userId && render.status !== 'rendering' && !render.cancelled && render.updatedAt >= cutoff)
      .map(([renderId, render]) => ({
        renderId, clipId: render.clipId ?? render.sourceClipId, sourceClipId: render.sourceClipId,
        jobId: render.jobId, mode: render.mode, status: render.status as 'done' | 'failed',
        ...(render.error ? { error: render.error } : {}),
      }));
  }

  /** Stops a running render: the worker sees the cancel flag, the user sees the result at once. */
  async cancelRender(id: string, userId: string, renderId: string): Promise<ClipEditorRenderStatus> {
    const render = this.renders.get(renderId);
    if (!render || render.userId !== userId || render.sourceClipId !== id) throw new NotFoundException('Status render tidak ditemukan.');
    if (render.status !== 'rendering') return this.getRenderStatus(id, userId, renderId);
    if (render.committing) {
      const terminal = await this.waitTerminalRender(renderId, 1500);
      if (terminal) return this.getRenderStatus(id, userId, renderId);
      throw new ConflictException('Render sudah memasuki tahap akhir dan tidak bisa dibatalkan.');
    }
    await this.queue.client
      .then((client) => client.set(cancelKey(renderId), '1', { EX: 3600 }))
      .catch(() => {
        throw new ServiceUnavailableException('Tidak dapat membatalkan render sekarang. Coba lagi.');
      });
    render.cancelled = true;
    render.updatedAt = Date.now();
    await this.queue.getJob(renderId).then(async (job) => {
      if (!job) return;
      const state = await job.getState().catch(() => 'unknown');
      if (QUEUED_STATES.has(state)) await job.remove().catch(() => undefined);
    }).catch(() => undefined);
    this.setRender(renderId, { status: 'failed', error: CANCELLED_FAILURE });
    return this.getRenderStatus(id, userId, renderId);
  }

  private async waitTerminalRender(renderId: string, timeoutMs: number): Promise<RenderState | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const render = this.renders.get(renderId);
      if (!render || render.status !== 'rendering') return render ?? null;
      await new Promise((done) => setTimeout(done, 50));
    }
    return null;
  }

  /** Reserves the save lock; the safety timer frees it (and fails a stuck render) if the render never settles. */
  private lock(id: string): () => void {
    const entry = {
      timer: setTimeout(() => {
        if (this.savingClips.get(id) !== entry) return;
        this.logger.warn(`Kunci simpan klip ${id} dilepas oleh timer pengaman.`);
        Array.from(this.renders).forEach(([renderId, render]) => {
          if (render.sourceClipId === id && render.status === 'rendering') {
            this.setRender(renderId, { status: 'failed', error: 'Render klip belum selesai. Klip asli tidak berubah.' });
          }
        });
        this.savingClips.delete(id);
      }, QUEUE_WAIT_MS + WAIT_MS + LOCK_MARGIN_MS),
    };
    entry.timer.unref?.();
    this.savingClips.set(id, entry);
    return () => {
      clearTimeout(entry.timer);
      if (this.savingClips.get(id) === entry) this.savingClips.delete(id);
    };
  }

  private async browserSourceUrl(source: EditorSource, userId: string): Promise<string | null> {
    const primary = source.primarySource;
    if (!primary || primary.kind === 'url') return null;
    const route = primary.kind === 'upload' && primary.mediaId ? `/api/media/${encodeURIComponent(primary.mediaId)}/file`
      : primary.kind === 'clip' && primary.clipId ? `/api/clips/${encodeURIComponent(primary.clipId)}/stream` : null;
    if (!route) return null;
    try {
      const { primarySource } = await this.media.resolvePrimarySource(userId, source.url, primary);
      const filePath = primarySource?.filePath;
      if (!filePath || !['.mp4', '.m4v', '.webm'].includes(extname(filePath).toLowerCase())) return null;
      const existing = await resolveExistingMediaFile(this.config.clipsDir, filePath);
      return existing && (await lstat(existing)).size > 0 ? route : null;
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof BadRequestException ||
          (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async getRenderStatus(id: string, userId: string, renderId: string): Promise<ClipEditorRenderStatus> {
    this.pruneRenders();
    const render = this.renders.get(renderId);
    if (!render || render.userId !== userId || render.sourceClipId !== id) throw new NotFoundException('Status render tidak ditemukan.');
    const { status, mode, pendingSettings, clipId, error } = render;
    const progress = this.progressWithElapsed(render);
    return { status, mode, pendingSettings, ...(clipId ? { clipId } : {}), ...(error ? { error } : {}), ...(status === 'rendering' && progress ? { progress } : {}) };
  }

  /** Validates and enqueues the render, then finishes it in the background. Responds as soon as the job is queued. */
  async save(id: string, userId: string, role: UserRole | undefined, body: unknown): Promise<SaveClipEditorResponse> {
    const clip = await this.findOwned(id, userId);
    const { settings: changes, mode } = parseClipEditorRequest(body);
    if (clip.job.status !== JobStatus.done) throw new ConflictException('Tunggu job selesai sebelum menyimpan edit.');
    // Reserve synchronously (no await since findOwned) so concurrent saves for the same clip are rejected.
    if (this.savingClips.has(id)) {
      const active = this.activeRender(id, userId);
      throw new ConflictException({
        statusCode: 409, message: 'Klip ini sedang dirender. Tunggu sampai selesai.', error: 'Conflict',
        ...(active ? { renderId: active.renderId } : {}),
      });
    }
    const release = this.lock(id);
    let started = false;
    try {
      const prepared = await this.prepare(clip, id, userId, role, changes, mode);
      const render = await this.enqueue({ ...prepared.data, ...((await this.ytdlpCookies?.payload(userId)) ?? {}) });
      const renderId = prepared.data.jobId;
      this.pruneRenders();
      const pendingSettings = JSON.parse(JSON.stringify({
        ...prepared.settings, splitScreen: publicSplit(prepared.splitScreen),
      }, (key, value) => key === 'filePath' || key === 'file_path' ? undefined : value)) as ClipEditorSettings;
      const now = Date.now();
      this.renders.set(renderId, {
        status: 'rendering', userId, sourceClipId: id, jobId: clip.jobId,
        workspaceId: clip.workspaceId ?? clip.job.workspaceId ?? null, title: clip.title, mode,
        pendingSettings, startedAt: now, updatedAt: now,
      });
      started = true;
      void this.finish(render, renderId, clip, userId, mode, prepared)
        .then((clipId) => { this.setRender(renderId, { status: 'done', clipId }); })
        .catch((error: unknown) => {
          if (this.renders.get(renderId)?.cancelled) return;
          this.logger.warn(`Render ${renderId} gagal: ${String(error)}`);
          this.setRender(renderId, { status: 'failed', error: error instanceof HttpException ? error.message : GENERIC_FAILURE });
        })
        .catch((error: unknown) => this.logger.error(`Render ${renderId}: ${String(error)}`))
        .finally(release);
      return { renderId, status: 'rendering' };
    } finally {
      if (!started) release();
    }
  }

  private setRender(renderId: string, next: Pick<RenderState, 'status' | 'clipId' | 'error'>) {
    const current = this.renders.get(renderId);
    if (!current) return;
    this.renders.set(renderId, {
      ...current,
      ...next,
      ...(next.status === 'done' ? { cancelled: false } : {}),
      ...(next.status !== 'rendering' ? { committing: false } : {}),
      updatedAt: Date.now(),
    });
  }

  private pruneRenders() {
    const now = Date.now();
    for (const [renderId, render] of this.renders) {
      if (render.status !== 'rendering' && now - render.updatedAt > RENDER_STATE_TTL_MS) this.renders.delete(renderId);
    }
    for (const [renderId, render] of this.renders) {
      if (this.renders.size < RENDER_STATE_CAP) break;
      if (render.status !== 'rendering') this.renders.delete(renderId);
    }
  }

  private async prepare(
    clip: EditorClip, id: string, userId: string, role: UserRole | undefined,
    changes: SaveClipEditorRequest['settings'], mode: 'overwrite' | 'new',
  ) {
    const current = snapshot(clip);
    const settings = { ...current.settings, ...changes };
    if (settings.aspectRatio !== '9:16') {
      settings.twoSpeakers = false;
      settings.facecam = false;
    }
    if (settings.twoSpeakers) settings.facecam = false;
    if (!settings.facecam) settings.facecamLayout = null;
    if (!settings.splitScreen?.enabled) settings.splitScreen = null;
    if (!settings.captions) settings.captionStyle = null;
    settings.hookText = settings.hookText?.trim() || null;
    if (changes.primarySegments === undefined
      && (changes.start !== current.settings.start || changes.end !== current.settings.end)) {
      settings.primarySegments = null;
    }
    const primarySegments = settings.primarySegments;
    if (primarySegments?.length) {
      settings.start = primarySegments[0].startSec;
      settings.end = primarySegments[primarySegments.length - 1].endSec;
      if (primarySegments.length === 1) settings.primarySegments = null;
    }
    const length = settings.primarySegments?.reduce((sum, cut) => sum + cut.endSec - cut.startSec, 0)
      ?? settings.end - settings.start;
    if (role === 'demo') throw new ForbiddenException('Editor klip tidak tersedia di mode demo. Unduh aplikasi desktop atau self-host untuk akses tanpa batas.');

    const { url, primarySource } = await this.media.resolvePrimarySource(userId, current.source.url, current.source.primarySource);
    if (primarySource?.durationSec != null && settings.end > primarySource.durationSec + 0.001) {
      throw new BadRequestException('Rentang klip melebihi durasi sumber.');
    }
    if (settings.splitScreen && (settings.aspectRatio !== '9:16' || settings.facecam || settings.twoSpeakers)) {
      // Changing the main layout through the editor implicitly turns off the previous split layout.
      if (changes.splitScreen?.enabled) throw new BadRequestException('Split screen tidak cocok dengan tata letak yang dipilih.');
      settings.splitScreen = null;
    }
    const splitScreen = await this.media.resolveSplitScreen(userId, settings.splitScreen, {
      aspectRatio: settings.aspectRatio, facecam: settings.facecam, twoSpeakers: settings.twoSpeakers, allowPartialThreePanel: true,
    });
    if (primarySource?.clipId === id || splitScreen?.clips.some((source) => source.clipId === id)) {
      throw new BadRequestException('Klip tidak dapat menggunakan hasil render sendiri sebagai sumber.');
    }
    const preserved = current.range;
    const sameTrim = current.settings.start === settings.start && current.settings.end === settings.end;
    const validTimeline = (timeline: NonNullable<ManualRange['splitTimeline']>) =>
      splitScreen?.enabled && splitScreen.layout !== 'three_panel' &&
      timeline.every((cut) => splitScreen.clips.some((source) => source.id === cut.clipId));
    if (changes.splitTimeline && !validTimeline(changes.splitTimeline)) {
      throw new BadRequestException('Timeline split screen membutuhkan dua panel dan sumber sekunder yang valid.');
    }
    const splitTimeline = changes.splitTimeline !== undefined ? changes.splitTimeline
      : sameTrim && preserved.splitTimeline?.length && validTimeline(preserved.splitTimeline)
        ? preserved.splitTimeline : undefined;
    settings.splitTimeline = splitTimeline;
    const [ranges, watermarks, outro, sourceWatermark, workspace] = await Promise.all([
      this.media.resolveThreePanelRanges(userId, [{
        start: settings.start, end: settings.end, title: Array.from(clip.title).slice(0, 70).join(''),
        ...(settings.hookText ? { hookText: settings.hookText } : {}),
        ...(splitScreen?.layout === 'three_panel' && preserved.panelImages ? { panelImages: preserved.panelImages } : {}),
        ...(settings.primarySegments ? { primarySegments: settings.primarySegments } : {}),
        ...(splitTimeline ? { splitTimeline } : {}),
      }], splitScreen),
      this.watermarks.resolveSettings(settings.watermark, userId),
      this.outros.resolveSettings(settings.outro, userId),
      resolveSourceWatermarkForJob(settings.sourceWatermark, url, primarySource?.kind ?? 'url'),
      clip.job.workspaceContext == null && clip.workspaceId ? this.prisma.workspace.findUnique({
        where: { id: clip.workspaceId, userId }, select: { preset: true },
      }) : null,
    ]);
    const workspaceContext = normalizeWorkspaceCaptionContext(clip.job.workspaceContext ?? workspace?.preset);
    const renderId = `clip-editor-${randomUUID()}`;
    const layers = watermarks.map(({ watermarkId: _id, ...layer }) => layer);
    const data: EditorJob = {
      jobId: renderId, editorSourceCacheScope: workspaceScopeId(userId), url, primarySource, splitScreen, mode: 'manual',
      reframe: settings.reframe, freeCrop: settings.freeCrop, captions: settings.captions, captionStyle: settings.captionStyle,
      hookBanner: settings.hookBanner, hookTemplate: settings.hookTemplate,
      ...readEngagementSettings({ ...settings, youtubeCategoryId: clip.job.youtubeCategoryId }),
      hookMotion: normalizeHookMotion(settings.hookMotion), hookText: settings.hookText ?? '',
      normalizeAudio: settings.normalizeAudio,
      twoSpeakers: settings.twoSpeakers, facecam: settings.facecam, facecamLayout: settings.facecamLayout,
      aspectRatio: settings.aspectRatio, captionLanguage: settings.captionLanguage,
      ...selectionPayload(workspaceContext, clip.job.clipGoal),
      transcriptSource: settings.transcriptSource, customHashtags: settings.customHashtags,
      sourceWatermark, watermarks: layers, watermark: layers[0] ?? null,
      outro: outro && { filePath: outro.filePath, durationSec: outro.durationSec },
      params: { clipCount: 1, targetDurationSec: length }, ranges,
      renderBudgetMs: WAIT_MS,
    };

    return { data, settings, url, primarySource, splitScreen, ranges, sourceWatermark };
  }

  private async finish(
    render: Job<EditorJob, JobResult>, renderId: string, clip: EditorClip, userId: string, mode: 'overwrite' | 'new',
    { settings, url, primarySource, splitScreen, ranges, sourceWatermark }: Awaited<ReturnType<ClipEditorService['prepare']>>,
  ): Promise<string> {
    const ensureNotCancelled = async () => {
      if (await this.renderCancelRequested(renderId)) throw new Error('render cancelled');
    };
    let keepOutput = false;
    let stopped = false;
    try {
      const results = await this.waitForRender(render);
      stopped = true;
      await ensureNotCancelled();
      const rendered = results?.clips?.length === 1 ? results.clips[0] : null;
      if (!rendered) throw new BadGatewayException('Worker tidak mengembalikan satu klip.');
      const filePath = await this.verifyOutput(renderId, rendered);
      await ensureNotCancelled();
      const persisted: EditorSnapshot = {
        source: { url, primarySource: publicSource(primarySource) },
        settings: {
          ...settings,
          start: settings.primarySegments ? settings.start : rendered.start,
          end: settings.primarySegments ? settings.end : rendered.end,
          sourceWatermark, splitScreen: publicSplit(splitScreen),
        },
        range: publicRange(ranges[0]),
      };
      // Never delete a candidate whose database commit outcome is unknown (e.g. connection lost at commit).
      keepOutput = true;
      const state = this.renders.get(renderId);
      if (state) {
        state.committing = true;
        state.updatedAt = Date.now();
      }
      await ensureNotCancelled();
      const clipId = await this.commit(clip, userId, mode, filePath, rendered, persisted);
      if (!clipId) {
        keepOutput = false;
        throw new ConflictException('Klip atau job berubah selama render. Muat ulang editor dan coba lagi.');
      }
      if (mode === 'overwrite') await this.removePreviousFiles(clip.filePath);
      return clipId;
    } finally {
      if (!keepOutput && stopped) await this.removeRenderDir(renderId);
    }
  }

  private async findOwned(id: string, userId: string): Promise<EditorClip> {
    const clip = await this.prisma.clip.findFirst({ where: { id, deletedAt: null, job: { userId } }, include: { job: true } });
    if (!clip) throw new NotFoundException(`Clip ${id} tidak ditemukan.`);
    return clip;
  }

  private async enqueue(data: EditorJob) {
    try {
      // lifo: an interactive editor render jumps ahead of waiting pipeline jobs instead of queuing behind them.
      return await this.queue.add('clip', data, { jobId: data.jobId, attempts: 1, lifo: true, removeOnComplete: { age: 3600 }, removeOnFail: { age: 3600 } });
    } catch (error) {
      this.logger.warn(`Cannot queue ${data.jobId}: ${String(error)}`);
      throw new ServiceUnavailableException('Tidak dapat memasukkan edit ke antrean.');
    }
  }

  private async renderCancelRequested(renderId: string): Promise<boolean> {
    const client = await this.queue.client.catch(() => null);
    if (client) {
      const flag = await client.get(cancelKey(renderId)).catch(() => null);
      if (flag === '1') return true;
    }
    return this.renders.get(renderId)?.cancelled === true;
  }

  private async waitForRender(job: Job<EditorJob, JobResult>): Promise<JobResult> {
    const queuedAt = Date.now();
    const renderId = job.data.jobId;
    const ensureNotCancelled = async () => {
      if (await this.renderCancelRequested(renderId)) throw new RenderCancelled('render cancelled');
    };
    try {
      const queueDeadline = queuedAt + QUEUE_WAIT_MS;
      while (QUEUED_STATES.has(await job.getState().catch(() => 'unknown'))) {
        await ensureNotCancelled();
        if (Date.now() >= queueDeadline) throw new QueueWaitTimeout();
        await new Promise((done) => setTimeout(done, QUEUE_POLL_MS));
      }
      await ensureNotCancelled();
      const startedAt = Date.now();
      this.logger.log(`Render ${job.id} mulai setelah antre ${Math.round((startedAt - queuedAt) / 1000)}s.`);
      const result = await job.waitUntilFinished(this.events, WAIT_MS);
      this.logger.log(`Render ${job.id} selesai dalam ${Math.round((Date.now() - startedAt) / 1000)}s.`);
      return result;
    } catch (error) {
      if (error instanceof RenderCancelled) throw error;
      const queueTimeout = error instanceof QueueWaitTimeout;
      this.logger.warn(`Render ${job.id} ${queueTimeout ? 'tidak kunjung mulai' : 'gagal/timeout'} setelah ${Math.round((Date.now() - queuedAt) / 1000)}s: ${String(error)}`);
      const state = await job.getState().catch(() => 'unknown');
      if (state === 'completed') {
        const completed = await this.queue.getJob(renderId).catch(() => undefined);
        if (completed?.returnvalue) return completed.returnvalue;
      }
      if (state === 'completed' || state === 'failed') {
        await this.removeRenderDir(renderId);
        throw new BadGatewayException('Render klip gagal. Klip asli tidak berubah.');
      }
      // Let the queue listener clean late terminal output. Do not delete files while ffmpeg is writing.
      await this.queue.client.then(async (client) => {
        await client.set(abandonedEditorRenderKey(renderId), '1', { EX: 86400 });
        await client.set(cancelKey(renderId), '1', { EX: 3600 });
      }).catch(() => undefined);
      const latest = await job.getState().catch(() => 'unknown');
      if (latest === 'completed' || latest === 'failed') await this.removeRenderDir(renderId);
      throw new GatewayTimeoutException(queueTimeout
        ? 'Antrean render sedang penuh. Klip asli tidak berubah, coba lagi nanti.'
        : 'Render klip belum selesai. Klip asli tidak berubah.');
    }
  }

  private async verifyOutput(renderId: string, clip: ClipResult): Promise<string> {
    if (typeof clip.file !== 'string' || !/^[a-zA-Z0-9_-]+\.mp4$/.test(clip.file) ||
        !Number.isFinite(clip.start) || !Number.isFinite(clip.end) || clip.start < 0 || clip.end <= clip.start) {
      throw new BadGatewayException('Worker tidak mengembalikan hasil klip yang valid.');
    }
    const filePath = `${renderId}/${clip.file}`;
    const absolute = resolveClipPath(this.config.clipsDir, filePath);
    const stats = absolute ? await lstat(absolute).catch(() => null) : null;
    if (!stats?.isFile() || stats.size === 0) throw new BadGatewayException('File hasil render klip tidak tersedia.');
    return filePath;
  }

  private async commit(
    clip: EditorClip, userId: string, mode: 'overwrite' | 'new', filePath: string,
    rendered: ClipResult, persisted: EditorSnapshot,
  ): Promise<string | null> {
    const data = {
      filePath, title: clip.title, startSec: rendered.start, endSec: rendered.end,
      ...sanitizeClipSocialMetadata(rendered),
      platformCaptions: platformCaptionsJson(sanitizePlatformCaptions(rendered.platformCaptions)) ?? Prisma.DbNull,
      transcript: sanitizeClipTranscript(rendered.transcript),
      viralScore: clip.viralScore, hookText: persisted.settings.hookText,
      engagement: clip.engagement ?? Prisma.DbNull,
      editorSettings: persisted as unknown as Prisma.InputJsonValue,
    };
    // All writes compare-and-set the source clip revision + job run observed before rendering.
    // Copy takes a row lock without changing the source revision; it never changes its content.
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.clip.updateMany({
        where: { id: clip.id, deletedAt: null, editorRevision: clip.editorRevision, filePath: clip.filePath,
          job: { userId, runSeq: clip.job.runSeq, status: JobStatus.done } },
        data: mode === 'overwrite' ? { ...data, downloadedAt: null, editorRevision: { increment: 1 } }
          : { editorRevision: clip.editorRevision },
      });
      if (!updated.count) return null;
      if (mode === 'overwrite') return clip.id;
      const source = await tx.clip.findUnique({ where: { id: clip.id }, select: { workspaceId: true } });
      const copy = await tx.clip.create({
        data: { ...data, jobId: clip.jobId, workspaceId: source?.workspaceId ?? null },
        select: { id: true },
      });
      return copy.id;
    });
  }

  private async removePreviousFiles(filePath: string) {
    const parent = filePath.split('/')[0];
    if (isClipEditorRenderId(parent)) return this.removeRenderDir(parent);
    for (const target of [filePath, hookThumbnailFilePath(filePath)]) {
      const path = resolveClipPath(this.config.clipsDir, target);
      if (path) await unlink(path).catch(() => undefined);
    }
  }

  private async removeRenderDir(renderId: string) {
    const path = resolveClipPath(this.config.clipsDir, renderId);
    if (path && isClipEditorRenderId(renderId)) await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
}

function snapshot(clip: EditorClip): EditorSnapshot {
  if (clip.editorSettings) {
    const persisted = clip.editorSettings as unknown as EditorSnapshot;
    return {
      ...persisted,
      settings: {
        ...persisted.settings,
        ...(persisted.settings.primarySegments === undefined && persisted.range?.primarySegments
          ? { primarySegments: persisted.range.primarySegments } : {}),
        ...(persisted.settings.splitTimeline === undefined && persisted.range?.splitTimeline
          ? { splitTimeline: persisted.range.splitTimeline } : {}),
        hookMotion: normalizeHookMotion(persisted.settings?.hookMotion),
        splitScreen: publicSplit(persisted.settings?.splitScreen ?? null),
      },
    };
  }
  const job = clip.job;
  const { hookDisplayMode, hookOverlayDuration, microPrompt: jobPrompt } = readEngagementSettings(job);
  const microPrompt = readClipEngagement(clip.engagement).microPrompt ?? jobPrompt;
  const primarySource = publicSource(job.primarySource as unknown as PrimaryMediaSource | null);
  const ranges = Array.isArray(job.ranges) ? job.ranges as unknown as ManualRange[] : [];
  const sameStart = ranges.filter((range) => Math.abs(range.start - clip.startSec) < 0.01);
  const originalRange = sameStart.find((range) => {
    if (Math.abs(range.end - clip.endSec) < 0.05) return true;
    const cuts = range.primarySegments;
    if (!cuts || cuts.length < 2) return false;
    const frames = cuts.reduce((sum, cut) => sum + Math.round((cut.endSec - cut.startSec) * 30), 0);
    return Math.abs(range.start + frames / 30 - clip.endSec) < 0.1;
  }) ?? sameStart.find((range) => range.title === clip.title)
    ?? (ranges.length === 1 && job.mode === 'manual' ? ranges[0] : undefined);
  const watermarks = normalizeStoredWatermarks(job.watermark).map(({ filePath: _path, mimeType: _mime, ...settings }) => settings);
  const outro = job.outro as { outroId?: string } | null;
  return {
    source: { url: job.url, primarySource },
    settings: {
      start: originalRange?.primarySegments?.[0]?.startSec ?? clip.startSec,
      end: originalRange?.primarySegments?.at(-1)?.endSec ?? clip.endSec,
      ...(originalRange?.primarySegments ? { primarySegments: originalRange.primarySegments } : {}),
      ...(originalRange?.splitTimeline ? { splitTimeline: originalRange.splitTimeline } : {}),
      reframe: known(REFRAME_MODES, job.reframe, DEFAULT_REFRAME),
      freeCrop: normalizeFreeCrop(job.freeCrop),
      captions: job.captions, hookBanner: job.hookBanner, hookTemplate: normalizeHookTemplate(job.hookTemplate),
      ...(hookDisplayMode ? { hookDisplayMode } : {}),
      ...(hookOverlayDuration !== undefined ? { hookOverlayDuration } : {}),
      ...(microPrompt ? { microPrompt } : {}),
      hookMotion: normalizeHookMotion({
        entrance: job.hookMotionEntrance,
        exit: job.hookMotionExit,
      }),
      hookText: clip.hookText, normalizeAudio: job.normalizeAudio, twoSpeakers: job.twoSpeakers,
      facecam: job.facecam, facecamLayout: null, aspectRatio: known(ASPECT_RATIOS, job.aspectRatio, DEFAULT_ASPECT),
      captionLanguage: known(CAPTION_LANGUAGES, job.captionLanguage, DEFAULT_CAPTION_LANGUAGE),
      transcriptSource: known(TRANSCRIPT_SOURCES, job.transcriptSource, DEFAULT_TRANSCRIPT_SOURCE),
      customHashtags: job.customHashtags, captionStyle: normalizeCaptionStyle(job.captionStyle),
      watermark: serializeWatermarkValue(watermarks), sourceWatermark: normalizeSourceWatermark(job.sourceWatermark),
      outro: outro?.outroId ? { outroId: outro.outroId } : null,
      splitScreen: publicSplit(job.splitScreen as unknown as SplitScreenConfig | null),
    },
    range: publicRange(originalRange),
  };
}

function publicSource(source: PrimaryMediaSource | null): EditorSource['primarySource'] {
  if (!source) return null;
  const { filePath: _path, ...reference } = source;
  return reference;
}

function publicSplit(split: SplitScreenConfig | null): ClipEditorSettings['splitScreen'] {
  if (!split) return null;
  const { syncOffsetSec: offset, clips, ...settings } = split;
  const syncOffsetSec = split.layout === 'three_panel' ? undefined : normalizeSplitSyncOffset(offset);
  return {
    ...settings,
    ...(syncOffsetSec !== undefined ? { syncOffsetSec } : {}),
    clips: clips.map(({ filePath: _path, ...reference }) => reference),
  };
}

function publicRange(input?: ManualRange): EditorSnapshot['range'] {
  const panelImages = input?.panelImages;
  const strip = ({ filePath: _path, ...image }: ThreePanelImageSource) => image;
  return {
    ...(input?.splitTimeline ? { splitTimeline: input.splitTimeline } : {}),
    ...(input?.primarySegments ? { primarySegments: input.primarySegments } : {}),
    ...(panelImages ? { panelImages: {
      ...(panelImages.top ? { top: strip(panelImages.top) } : {}),
      ...(panelImages.bottom ? { bottom: strip(panelImages.bottom) } : {}),
    } } : {}),
  };
}

function known<T extends string>(options: readonly T[], value: string, fallback: T): T {
  return options.includes(value as T) ? value as T : fallback;
}

function needsPreparedOriginalSource(source: EditorSource): boolean {
  const kind = source.primarySource?.kind ?? 'url';
  return kind === 'url';
}

function secondaryVideos(settings: ClipEditorSettings): SplitScreenClipSource[] {
  const split = settings.splitScreen;
  return split?.enabled && split.layout !== 'three_panel' ? split.clips.filter((clip) => clip.mediaType !== 'image') : [];
}

export function clampSecondaryRange(clip: Pick<SplitScreenClipSource, 'startSec' | 'endSec'>, requested: { start: number; end: number }) {
  const start = Math.max(clip.startSec ?? 0, requested.start);
  const end = Math.min(clip.endSec ?? Infinity, requested.end, start + MAX_SECONDARY_EDITOR_SPAN_SEC);
  if (end <= start) throw new BadRequestException('Rentang pratinjau video sekunder di luar sumber.');
  return { start, end };
}

export function secondaryPrepRange(
  settings: Pick<ClipEditorSettings, 'start' | 'end' | 'primarySegments'> & { splitScreen?: { syncOffsetSec?: number } | null },
  clip: Pick<SplitScreenClipSource, 'id' | 'startSec' | 'endSec'>,
  timeline: ManualRange['splitTimeline'],
) {
  const origin = clip.startSec ?? 0;
  const margin = Math.abs(settings.splitScreen?.syncOffsetSec ?? 0) + 15;
  const maxSourceEnd = (timeline ?? []).reduce((latest, cut) => cut.clipId === clip.id
    ? Math.max(latest, cut.sourceEndSec ?? (cut.sourceStartSec ?? 0) + cut.atEnd - cut.atStart)
    : latest, 0);
  const effectiveLength = settings.primarySegments?.reduce((sum, cut) => sum + cut.endSec - cut.startSec, 0)
    ?? settings.end - settings.start;
  const needed = origin + Math.max(effectiveLength, maxSourceEnd);
  return clampSecondaryRange(clip, { start: origin, end: Math.max(origin + 15, needed + margin) });
}

function formatEditorRangeKey(startSec: number, endSec: number): string {
  const start = Math.round(startSec * 1000) / 1000;
  const end = Math.round(endSec * 1000) / 1000;
  return `${start}:${end}`;
}

function resolveSourcePrepRange(
  settings: ClipEditorSettings,
  sourceRange?: { start: number; end: number },
): { start: number; end: number } {
  if (!sourceRange) return { start: settings.start, end: settings.end };
  const { start, end } = sourceRange;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
    throw new BadRequestException('Rentang pratinjau sumber tidak valid.');
  }
  return { start, end };
}
