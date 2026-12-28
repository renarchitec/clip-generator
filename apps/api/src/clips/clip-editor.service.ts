import {
  BadGatewayException, BadRequestException, ConflictException, ForbiddenException, GatewayTimeoutException,
  HttpException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException,
  Optional,
} from '@nestjs/common';
import { YtdlpCookiesService } from '../ytdlp-cookies/ytdlp-cookies.service';
import { InjectQueue } from '@nestjs/bullmq';
import { JobStatus, Prisma } from '@prisma/client';
import type { Job, Queue, QueueEvents } from 'bullmq';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, rm, unlink, type FileHandle } from 'node:fs/promises';
import { extname } from 'node:path';
import type { Response } from 'express';
import {
  ASPECT_RATIOS, CAPTION_LANGUAGES, DEFAULT_ASPECT, DEFAULT_CAPTION_LANGUAGE, DEFAULT_REFRAME,
  DEFAULT_TRANSCRIPT_SOURCE, EDITOR_ID_REGEX, REFRAME_MODES, TRANSCRIPT_SOURCES,
  clusterEditorSourceSegments, editorEffectiveCuts, editorTotalFrames, formatEditorSegmentsRangeKey, normalizeCaptionStyle, normalizeEditorSourceSegments,
  normalizeFreeCrop, normalizeSplitSyncOffset, normalizeHookMotion, normalizeHookTemplate, normalizeSourceWatermark, normalizeWorkspaceCaptionContext,
  reflowMotionSegments,
} from '@clipper/shared';
import type {
  ClipActiveRenderSummary, ClipEditorActiveRendersResponse, ClipEditorRenderMode, ClipEditorRenderProgress, ClipEditorRenderStatus, ClipEditorResponse, ClipEditorSettings, ClipResult,
  EditorCaptionSource, EditorCaptionSourceStatus, EditorCompositionAnalysis, EditorCompositionPreview, EditorSourceSegmentMap,
  JobData, JobResult, ManualRange, MediaCutSegment,
  ClipEditorSourcePrep, SplitPart, SplitScreenClipSource, PrimaryMediaSource, SaveClipEditorRequest, SaveClipEditorResponse, SplitScreenConfig, ThreePanelImages, ThreePanelImageSource, UserRole,
} from '@clipper/shared';
import { AppConfig } from '../config/app-config.service';
import { DemoService } from '../demo/demo.service';
import { resolveSourceWatermarkForJob } from '../jobs/source-info';
import { ensureMediaDirectory, resolveExistingMediaFile } from '../media/media-helpers';
import { MediaResolverService } from '../media/media-resolver.service';
import { OutrosService } from '../outros/outros.service';
import { PrismaService } from '../prisma/prisma.service';
import { platformCaptionsJson, sanitizeClipSocialMetadata, sanitizeClipTranscript, sanitizePlatformCaptions } from '../queue/clip-social';
import { JobEventsService } from '../queue/job-events.service';
import {
  QUEUE_EVENTS, QUEUE_NAME, abandonedEditorCompositionKey, abandonedEditorRenderKey, cancelKey, isClipEditorRenderId,
} from '../queue/queue.constants';
import { normalizeStoredWatermarks, serializeWatermarkValue, type WatermarkJobPayload } from '../watermarks/watermark-helpers';
import { WatermarksService } from '../watermarks/watermarks.service';
import { readClipEngagement, readEngagementSettings, selectionPayload } from '../workspaces/engagement-settings';
import { ClipEditorFilmstripService } from './clip-editor-filmstrip.service';
import {
  mergeEditorCaptionSources,
  sanitizeEditorCaptionSource,
  uncoveredEdlRanges,
  validateCaptionCueEditsAgainstSource,
  validateMotionSegmentsSyntax,
} from './clip-editor-nle.helpers';
import {
  parseCaptionPrepRequest,
  parseClipEditorRequest,
  parseCompositionPreviewRequest,
  validateAndNormalizeSplitParts,
} from './clip-editor-settings';
import { ClipEditorSourceService, MAX_SECONDARY_EDITOR_SPAN_SEC, workspaceScopeId } from './clip-editor-source.service';
import {
  MERGED_CLIPS_URL,
  buildMergedMasterSource,
  hookThumbnailFilePath,
  isLegacyMergedJob,
  isMergedMasterSource,
  publishMergedMasterFile,
  resolveClipPath,
  verifyMergedMasterFile,
} from './clip-path';
import { parseRange } from './clips.service';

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
type EditorSnapshot = {
  settings: ClipEditorSettings;
  source: EditorSource;
  range: Pick<ManualRange, 'panelImages' | 'splitTimeline' | 'resolvedSplitTimeline' | 'splitParts' | 'primarySegments' | 'captionCueEdits' | 'motionSegments'>;
};
type SecondaryRange = { clipId: string; start: number; end: number };
type EditorJob = JobData & { watermarks: WatermarkJobPayload[]; watermark: WatermarkJobPayload | null; outro: { filePath: string; durationSec: number } | null };

const CAPTION_PREP_WAIT_MS = 3 * 60 * 1000;
const MAX_CAPTION_PREP_GLOBAL = 4;
const MAX_CAPTION_PREP_PER_OWNER = 2;
const COMPOSITION_WAIT_MS = 4 * 60 * 1000;
const COMPOSITION_TTL_MS = 60 * 60 * 1000;
const COMPOSITION_CAP = 64;
const MAX_COMPOSITION_GLOBAL = 2;
const MAX_COMPOSITION_PER_OWNER = 1;
const OPEN_NOFOLLOW_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

type CaptionPrepFlight = {
  userId: string;
  clipId: string;
  revision: number;
  jobId: string;
  startedAt: number;
};

type CaptionPrepOutcome = {
  userId: string;
  revision: number;
  status: 'failed' | 'unavailable';
  code: string;
  updatedAt: number;
};

type CompositionEntry = {
  key: string;
  userId: string;
  clipId: string;
  revision: number;
  settingsSignature: string;
  relativePath: string;
  frameCount: number;
  status: 'preparing' | 'ready' | 'failed';
  code?: string;
  analysis?: EditorCompositionAnalysis;
  jobId?: string;
  secondaryTrimShifts?: Map<string, number>;
  generations: Array<{ relativePath: string; dev: number; ino: number; size: number; mtimeMs: number }>;
  updatedAt: number;
};

@Injectable()
export class ClipEditorService {
  private readonly logger = new Logger(ClipEditorService.name);
  /** In-memory render state; lost on API restart (the status endpoint then answers 404). */
  private readonly renders = new Map<string, RenderState>();
  /** Source clips with a save in flight, so double submits cannot race. Each lock carries a safety timer. */
  private readonly savingClips = new Map<string, { timer: ReturnType<typeof setTimeout> }>();
  // shortcut: in-memory caption/composition maps assume single-instance Cloud API; needs sticky sessions or Redis if horizontally scaled.
  private readonly captionFlights = new Map<string, CaptionPrepFlight>();
  private readonly captionStates = new Map<string, CaptionPrepOutcome>();
  private readonly compositions = new Map<string, CompositionEntry>();
  private readonly filmstripService: ClipEditorFilmstripService;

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
    @Optional() filmstrip?: ClipEditorFilmstripService,
  ) {
    this.filmstripService =
      filmstrip ?? new ClipEditorFilmstripService(config, prisma, media, editorSource);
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
    sourceSegments?: MediaCutSegment[],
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
    const directSourceUrl = await this.browserSourceUrl(source, userId, id, clip.jobId);
    const needsOriginal = needsPreparedOriginalSource(source);
    const prepPlan = resolveSourcePrepPlan(settings, sourceRange, sourceSegments);
    const prepared = !directSourceUrl && needsOriginal
      ? prepPlan.kind === 'segments'
        ? await this.editorSource.resolveSegmentsForGet(id, userId, source.url, prepPlan.segments)
        : await this.editorSource.resolveForGet(id, userId, source.url, prepPlan.start, prepPlan.end)
      : null;
    const sourceUrl = directSourceUrl ?? prepared?.sourceUrl ?? null;
    const sourceTimelineOffset = directSourceUrl
      ? 0
      : prepared?.sourceTimelineOffset;
    const sourceSegmentMap = directSourceUrl ? undefined : prepared?.sourceSegmentMap;
    const sourceDisplayWidth = directSourceUrl ? undefined : prepared?.sourceDisplayWidth;
    const sourceDisplayHeight = directSourceUrl ? undefined : prepared?.sourceDisplayHeight;
    const sourcePrep = directSourceUrl ? null : prepared?.sourcePrep ?? ((needsOriginal || isMergedMasterSource(source.primarySource))
      ? { status: 'unavailable' as const, rangeKey: prepPlan.rangeKey }
      : null);
    const effectiveTimeline = effectiveSecondaryTimeline(range, settings);
    const secondarySources = await this.secondarySources(id, userId, settings, effectiveTimeline, secondaryRange, settings.splitParts ?? range?.splitParts);
    const captionState = this.resolveCaptionStateForGet(clip, userId, directSourceUrl, needsOriginal);
    const filmstrip = await this.filmstripService.resolveForEditorGet({
      clipId: id,
      jobId: clip.jobId,
      userId,
      workspaceId: clip.workspaceId ?? clip.job.workspaceId ?? null,
      source,
      settings,
      prepRange: { start: prepPlan.start, end: prepPlan.end },
      ...(prepPlan.kind === 'segments' ? { prepSegments: prepPlan.segments } : {}),
      sourcePrepStatus: sourcePrep?.status ?? null,
      secondarySources,
      secondaryPrepRangeFor: (sec) =>
        secondaryRange?.clipId === sec.id
          ? secondaryRange
          : secondaryPrepRange(settings, sec, effectiveTimeline, settings.splitParts ?? range?.splitParts),
    });
    const resolvedSplitTimeline =
      settings.splitScreen?.enabled &&
      settings.splitScreen.layout !== 'three_panel' &&
      !range?.splitTimeline?.length &&
      !(settings.splitParts?.length || range?.splitParts?.length)
        ? (range?.resolvedSplitTimeline?.length
            ? range.resolvedSplitTimeline
            : settings.resolvedSplitTimeline?.length
              ? settings.resolvedSplitTimeline
              : undefined)
        : undefined;
    return {
      clip: {
        id: clip.id,
        jobId: clip.jobId,
        title: clip.title,
        startSec: clip.startSec,
        endSec: clip.endSec,
        editorRevision: clip.editorRevision,
        url: source.url,
        primarySource: publicSource(source.primarySource),
      },
      settings,
      sourceUrl,
      ...(sourceTimelineOffset !== undefined ? { sourceTimelineOffset } : {}),
      ...(sourceSegmentMap ? { sourceSegmentMap } : {}),
      ...(sourceDisplayWidth ? { sourceDisplayWidth } : {}),
      ...(sourceDisplayHeight ? { sourceDisplayHeight } : {}),
      ...(sourcePrep ? { sourcePrep } : {}),
      ...(secondarySources ? { secondarySources } : {}),
      ...(settings.splitScreen?.enabled && settings.splitScreen.layout !== 'three_panel' && range?.splitTimeline?.length
        ? { splitTimeline: range.splitTimeline } : {}),
      ...(resolvedSplitTimeline ? { resolvedSplitTimeline } : {}),
      ...(settings.splitScreen?.enabled && settings.splitScreen.layout === 'three_panel' && publicPanelImages(range?.panelImages)
        ? { panelImages: publicPanelImages(range?.panelImages) } : {}),
      ...(captionState.captionCues ? { captionCues: captionState.captionCues } : {}),
      captionSourceStatus: captionState.captionSourceStatus,
      ...(filmstrip ? { filmstrip } : {}),
      activeRender: this.activeRender(id, userId),
      lastRender: this.lastFailure(id, userId),
    };
  }

  async streamSource(
    id: string,
    userId: string,
    rangeHeader: string | undefined,
    res: Response,
  ): Promise<void> {
    if (!userId.trim()) {
      throw new NotFoundException('Video sumber editor tidak tersedia.');
    }
    const clip = await this.findOwned(id, userId);
    const { source } = snapshot(clip);
    if (!isMergedMasterSource(source.primarySource)) {
      throw new NotFoundException('Video sumber editor tidak tersedia.');
    }
    const verified = await verifyMergedMasterFile(this.config.clipsDir, clip.jobId);
    if (!verified) {
      throw new NotFoundException('Video sumber editor tidak tersedia.');
    }
    const handle = await open(verified.absolutePath, OPEN_NOFOLLOW_FLAGS).catch(() => null);
    if (!handle) {
      throw new NotFoundException('Video sumber editor tidak tersedia.');
    }
    let handedOff = false;
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.size <= 0) {
        throw new NotFoundException('Video sumber editor tidak tersedia.');
      }
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader('Content-Type', 'video/mp4');
      if (!rangeHeader) {
        res.setHeader('Content-Length', st.size);
        handedOff = pipeFileHandle(handle, res);
        return;
      }
      const range = parseRange(rangeHeader, st.size);
      if (range === 'invalid') {
        res.setHeader('Content-Range', `bytes */${st.size}`);
        res.status(416).end();
        return;
      }
      if (!range) {
        res.setHeader('Content-Length', st.size);
        handedOff = pipeFileHandle(handle, res);
        return;
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${st.size}`);
      res.setHeader('Content-Length', range.end - range.start + 1);
      handedOff = pipeFileHandle(handle, res, range.start, range.end);
    } finally {
      if (!handedOff) {
        await handle.close().catch(() => undefined);
      }
    }
  }

  serveFilmstrip(
    id: string,
    sourceKey: string,
    tier: string,
    page: string,
    userId: string,
    ifNoneMatch: string | undefined,
    res: Response,
  ): Promise<void> {
    return this.filmstripService.servePage(
      id,
      sourceKey,
      tier,
      page,
      userId,
      ifNoneMatch,
      res,
      (_slot, secId) =>
        Boolean(
          secId &&
            this.activeRender(id, userId)?.pendingSettings?.splitScreen?.clips.some(
              (c) => c.id === secId,
            ),
        ),
    );
  }

  private resolveCaptionStateForGet(
    clip: EditorClip,
    userId: string,
    directSourceUrl: string | null,
    needsOriginal: boolean,
  ): { captionCues?: EditorCaptionSource; captionSourceStatus: EditorCaptionSourceStatus } {
    const stored = sanitizeEditorCaptionSource(clip.editorCaptionSource);
    const emptyBundle: EditorCaptionSource = { version: 1, coveredRanges: [], cues: [] };
    const flight = this.captionFlights.get(clip.id);
    if (flight && flight.userId === userId) {
      return { captionCues: stored ?? emptyBundle, captionSourceStatus: 'preparing' };
    }
    const last = this.captionStates.get(clip.id);
    if (last && last.userId === userId && last.revision === clip.editorRevision) {
      if (last.status === 'failed') {
        return { captionCues: stored ?? emptyBundle, captionSourceStatus: 'failed' };
      }
      return {
        ...(stored ? { captionCues: stored } : {}),
        captionSourceStatus: 'unavailable',
      };
    }
    if (clip.job.liveStreamId && !stored) {
      return { captionSourceStatus: 'unavailable' };
    }
    if (!directSourceUrl && !needsOriginal && !stored) {
      return { captionSourceStatus: 'unavailable' };
    }
    return { captionCues: stored ?? emptyBundle, captionSourceStatus: 'ready' };
  }

  async prepareCaptionCues(
    id: string,
    userId: string,
    role: UserRole | undefined,
    body: unknown,
  ): Promise<
    | { status: 'ready'; captionCues: EditorCaptionSource }
    | { status: 'preparing' }
    | { status: 'unavailable'; code: string }
  > {
    if (role === 'demo') {
      throw new ForbiddenException('Editor klip tidak tersedia di mode demo.');
    }
    const { ranges: requestedRanges } = parseCaptionPrepRequest(body);
    const clip = await this.findOwned(id, userId);
    const { source, settings } = snapshot(clip);
    const targetRanges =
      requestedRanges ?? editorEffectiveCuts(settings.start, settings.end, settings.primarySegments);
    const stored = sanitizeEditorCaptionSource(clip.editorCaptionSource);
    const uncovered = uncoveredEdlRanges(stored, targetRanges);
    if (uncovered.length === 0) {
      return {
        status: 'ready',
        captionCues: stored ?? { version: 1, coveredRanges: [], cues: [] },
      };
    }
    if (clip.job.liveStreamId) {
      return { status: 'unavailable', code: 'live_dvr_unsupported' };
    }
    const existingFlight = this.captionFlights.get(id);
    if (existingFlight && existingFlight.userId === userId) {
      return { status: 'preparing' };
    }

    let resolvedUrl = source.url;
    let resolvedPrimary: PrimaryMediaSource | null = null;
    try {
      const resolved = await this.resolveEditorPrimarySource(userId, clip.jobId, source);
      resolvedUrl = resolved.url;
      resolvedPrimary = workerPrimarySource(resolved.primarySource);
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof BadRequestException) {
        return { status: 'unavailable', code: 'source_unavailable' };
      }
      throw error;
    }

    if (resolvedPrimary && resolvedPrimary.kind !== 'url') {
      if (!resolvedPrimary.filePath) {
        return { status: 'unavailable', code: 'source_unavailable' };
      }
      const existingFile = await resolveExistingMediaFile(this.config.clipsDir, resolvedPrimary.filePath);
      if (!existingFile) {
        return { status: 'unavailable', code: 'source_unavailable' };
      }
    } else {
      if (!resolvedUrl.trim()) {
        return { status: 'unavailable', code: 'source_unavailable' };
      }
      if (settings.transcriptSource === 'live_chat_stt') {
        const cached = (await this.editorSource.findVerifiedCachedSources?.(userId, resolvedUrl)) ?? [];
        const hasOverlap = uncovered.some((req) =>
          cached.some((entry) => entry.startSec < req.endSec - 0.05 && entry.endSec > req.startSec + 0.05),
        );
        if (!hasOverlap) {
          return { status: 'unavailable', code: 'source_cache_required' };
        }
      }
    }

    const ownerActive = Array.from(this.captionFlights.values()).filter((f) => f.userId === userId).length;
    if (this.captionFlights.size >= MAX_CAPTION_PREP_GLOBAL || ownerActive >= MAX_CAPTION_PREP_PER_OWNER) {
      return { status: 'preparing' };
    }

    this.captionStates.delete(id);
    const auxJobId = `clip-editor-captions-${randomUUID()}`;
    const jobData: EditorJob = {
      jobId: auxJobId,
      editorSourceCacheScope: workspaceScopeId(userId),
      url: resolvedUrl,
      primarySource: resolvedPrimary,
      splitScreen: null,
      mode: 'manual',
      reframe: settings.reframe,
      freeCrop: settings.freeCrop,
      captions: true,
      captionStyle: null,
      hookBanner: false,
      hookTemplate: settings.hookTemplate,
      hookMotion: normalizeHookMotion(settings.hookMotion),
      hookText: '',
      normalizeAudio: false,
      twoSpeakers: false,
      facecam: false,
      facecamLayout: null,
      aspectRatio: settings.aspectRatio,
      captionLanguage: settings.captionLanguage,
      transcriptSource: settings.transcriptSource,
      customHashtags: [],
      sourceWatermark: null,
      watermarks: [],
      watermark: null,
      outro: null,
      params: { clipCount: 1, targetDurationSec: 10 },
      ranges: [{ start: uncovered[0].startSec, end: uncovered[uncovered.length - 1].endSec }],
      editorCaptionPrep: { ranges: uncovered },
      ...(stored ? { editorCaptionSource: stored } : {}),
      renderBudgetMs: CAPTION_PREP_WAIT_MS,
      ...((await this.ytdlpCookies?.payload(userId)) ?? {}),
    };

    const flight: CaptionPrepFlight = {
      userId,
      clipId: id,
      revision: clip.editorRevision,
      jobId: auxJobId,
      startedAt: Date.now(),
    };
    this.captionFlights.set(id, flight);

    try {
      const queued = await this.enqueue(jobData);
      void this.finishCaptionPrep(queued, flight, resolvedPrimary?.durationSec ?? undefined);
      return { status: 'preparing' };
    } catch (error) {
      this.captionFlights.delete(id);
      throw error;
    }
  }

  private async finishCaptionPrep(
    job: Job<EditorJob, JobResult>,
    flight: CaptionPrepFlight,
    knownDurationSec?: number,
  ): Promise<void> {
    try {
      const result = await job.waitUntilFinished(this.events, CAPTION_PREP_WAIT_MS);
      const incoming = sanitizeEditorCaptionSource(result?.editorCaptionSource, knownDurationSec);
      if (!incoming) {
        throw new Error('caption_prep_invalid_result');
      }
      await this.prisma.$transaction(async (tx) => {
        const current = await tx.clip.findFirst({
          where: { id: flight.clipId, deletedAt: null, job: { userId: flight.userId } },
          include: { job: true },
        });
        if (!current || current.editorRevision !== flight.revision) return;
        const currentStored = sanitizeEditorCaptionSource(current.editorCaptionSource, knownDurationSec);
        const merged = mergeEditorCaptionSources(currentStored, incoming, knownDurationSec);
        if (!merged) return;
        await tx.clip.updateMany({
          where: {
            id: flight.clipId,
            deletedAt: null,
            editorRevision: flight.revision,
            filePath: current.filePath,
            job: { userId: flight.userId, runSeq: current.job.runSeq },
          },
          data: {
            editorCaptionSource: merged as unknown as Prisma.InputJsonValue,
            editorRevision: flight.revision,
          },
        });
      });
      this.captionStates.delete(flight.clipId);
    } catch (error) {
      const msg = String(error);
      await this.queue.client
        .then((client) => client.set(cancelKey(flight.jobId), '1', { EX: 3600 }))
        .catch(() => undefined);
      const unavailableCode =
        msg.includes('caption_provider_unavailable')
          ? 'caption_provider_unavailable'
          : msg.includes('caption_subtitles_unavailable')
            ? 'caption_subtitles_unavailable'
            : msg.includes('caption_no_audio')
              ? 'caption_no_audio'
              : msg.includes('caption_media_uncached')
                ? 'source_cache_required'
                : null;
      this.captionStates.set(flight.clipId, {
        userId: flight.userId,
        revision: flight.revision,
        status: unavailableCode ? 'unavailable' : 'failed',
        code: unavailableCode ?? 'caption_prep_failed',
        updatedAt: Date.now(),
      });
    } finally {
      if (this.captionFlights.get(flight.clipId) === flight) {
        this.captionFlights.delete(flight.clipId);
      }
    }
  }

  async prepareCompositionPreview(
    id: string,
    userId: string,
    role: UserRole | undefined,
    body: unknown,
  ): Promise<EditorCompositionPreview> {
    if (role === 'demo') {
      throw new ForbiddenException('Editor klip tidak tersedia di mode demo.');
    }
    const { settings: changes, baseRevision } = parseCompositionPreviewRequest(body);
    const clip = await this.findOwned(id, userId);
    if (baseRevision !== clip.editorRevision) {
      throw new ConflictException({
        statusCode: 409,
        code: 'composition_stale',
        message: 'Clip revision changed; reload editor.',
      });
    }
    this.pruneCompositions();
    const resolved = await this.buildCompositionPlan(clip, id, userId, changes);
    if ('unavailableCode' in resolved) {
      return { status: 'unavailable', code: resolved.unavailableCode };
    }

    const existing = this.compositions.get(resolved.key);
    if (existing && existing.userId === userId && existing.clipId === id && existing.revision === clip.editorRevision) {
      if (existing.status === 'ready') {
        const stillValid = await this.verifyCompositionOutput(existing);
        if (stillValid) {
          existing.updatedAt = Date.now();
          return {
            status: 'ready',
            key: existing.key,
            url: `/api/clips/${encodeURIComponent(id)}/editor/composition-preview/${existing.key}/video`,
            frameCount: existing.frameCount,
          };
        }
        this.compositions.delete(resolved.key);
      } else if (existing.status === 'preparing') {
        return { status: 'preparing', key: existing.key };
      }
    }

    for (const [oldKey, entry] of this.compositions) {
      if (entry.userId === userId && entry.clipId === id && entry.status === 'preparing' && oldKey !== resolved.key) {
        this.cancelCompositionEntry(entry);
        this.compositions.delete(oldKey);
      }
    }

    const activeGlobal = Array.from(this.compositions.values()).filter((e) => e.status === 'preparing').length;
    const activeOwner = Array.from(this.compositions.values()).filter(
      (e) => e.status === 'preparing' && e.userId === userId,
    ).length;
    if (activeGlobal >= MAX_COMPOSITION_GLOBAL || activeOwner >= MAX_COMPOSITION_PER_OWNER) {
      return { status: 'preparing', key: resolved.key };
    }

    await ensureMediaDirectory(this.config.clipsDir, 0o1777, '.editor-composition');
    const auxJobId = `clip-editor-composition-${randomUUID()}`;
    const relativePath = `.editor-composition/${resolved.key}.mp4`;
    const jobData: EditorJob = {
      ...resolved.jobBase,
      jobId: auxJobId,
      editorCompositionPrep: {
        outPath: relativePath,
        maxWidth: 540,
        ...(!resolved.primarySegmentMap && resolved.primaryTimelineOffset > 0
          ? { primaryTimelineOffset: resolved.primaryTimelineOffset }
          : {}),
        ...(resolved.primarySegmentMap ? { primarySegmentMap: resolved.primarySegmentMap } : {}),
      },
      renderBudgetMs: COMPOSITION_WAIT_MS,
    };

    const entry: CompositionEntry = {
      key: resolved.key,
      userId,
      clipId: id,
      revision: clip.editorRevision,
      settingsSignature: resolved.settingsSignature,
      relativePath,
      frameCount: resolved.expectedFrames,
      status: 'preparing',
      jobId: auxJobId,
      secondaryTrimShifts: resolved.secondaryTrimShifts,
      generations: resolved.generations,
      updatedAt: Date.now(),
    };
    this.compositions.set(resolved.key, entry);

    try {
      const queued = await this.enqueue(jobData);
      void this.finishCompositionPrep(queued, entry);
      return { status: 'preparing', key: resolved.key };
    } catch (error) {
      this.compositions.delete(resolved.key);
      throw error;
    }
  }

  async getCompositionPreview(
    id: string,
    key: string,
    userId: string,
  ): Promise<EditorCompositionPreview> {
    if (!userId.trim() || !EDITOR_ID_REGEX.test(key)) {
      throw new NotFoundException();
    }
    this.pruneCompositions();
    const entry = this.compositions.get(key);
    if (!entry || entry.userId !== userId || entry.clipId !== id) {
      throw new NotFoundException();
    }
    const clip = await this.findOwned(id, userId);
    if (clip.editorRevision !== entry.revision) {
      throw new NotFoundException();
    }
    if (entry.status === 'preparing') {
      return { status: 'preparing', key: entry.key };
    }
    if (entry.status === 'failed') {
      return { status: 'failed', key: entry.key, code: entry.code ?? 'composition_failed' };
    }
    const valid = await this.verifyCompositionOutput(entry);
    if (!valid) {
      this.compositions.delete(key);
      throw new NotFoundException();
    }
    entry.updatedAt = Date.now();
    return {
      status: 'ready',
      key: entry.key,
      url: `/api/clips/${encodeURIComponent(id)}/editor/composition-preview/${entry.key}/video`,
      frameCount: entry.frameCount,
    };
  }

  async streamCompositionPreview(
    id: string,
    key: string,
    userId: string,
    rangeHeader: string | undefined,
    res: Response,
  ): Promise<void> {
    if (!userId.trim() || !EDITOR_ID_REGEX.test(key)) {
      throw new NotFoundException();
    }
    const entry = this.compositions.get(key);
    if (!entry || entry.userId !== userId || entry.clipId !== id || entry.status !== 'ready') {
      throw new NotFoundException();
    }
    const clip = await this.findOwned(id, userId);
    if (clip.editorRevision !== entry.revision) {
      throw new NotFoundException();
    }
    const absolute = await this.verifyCompositionOutput(entry);
    if (!absolute) {
      this.compositions.delete(key);
      throw new NotFoundException();
    }
    const handle = await open(absolute, OPEN_NOFOLLOW_FLAGS).catch(() => null);
    if (!handle) {
      throw new NotFoundException();
    }
    let handedOff = false;
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.size <= 0) {
        throw new NotFoundException();
      }
      entry.updatedAt = Date.now();
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Type', 'video/mp4');
      if (!rangeHeader) {
        res.setHeader('Content-Length', st.size);
        handedOff = pipeFileHandle(handle, res);
        return;
      }
      const range = parseRange(rangeHeader, st.size);
      if (range === 'invalid') {
        res.setHeader('Content-Range', `bytes */${st.size}`);
        res.status(416).end();
        return;
      }
      if (!range) {
        res.setHeader('Content-Length', st.size);
        handedOff = pipeFileHandle(handle, res);
        return;
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${st.size}`);
      res.setHeader('Content-Length', range.end - range.start + 1);
      handedOff = pipeFileHandle(handle, res, range.start, range.end);
    } finally {
      if (!handedOff) {
        await handle.close().catch(() => undefined);
      }
    }
  }

  private async buildCompositionPlan(
    clip: EditorClip,
    id: string,
    userId: string,
    changes: SaveClipEditorRequest['settings'],
  ): Promise<
    | { unavailableCode: string }
    | {
        key: string;
        settingsSignature: string;
        expectedFrames: number;
        primaryTimelineOffset: number;
        primarySegmentMap?: EditorSourceSegmentMap[];
        secondaryTrimShifts?: Map<string, number>;
        generations: Array<{ relativePath: string; dev: number; ino: number; size: number; mtimeMs: number }>;
        jobBase: Omit<EditorJob, 'jobId'>;
      }
  > {
    const current = snapshot(clip);
    const settings = { ...current.settings, ...changes };
    if (settings.aspectRatio !== '9:16') {
      settings.twoSpeakers = false;
      settings.facecam = false;
    }
    if (settings.twoSpeakers) settings.facecam = false;
    if (!settings.facecam) settings.facecamLayout = null;
    if (!settings.splitScreen?.enabled) settings.splitScreen = null;
    settings.freeCrop = settings.reframe === 'free_crop' ? normalizeFreeCrop(settings.freeCrop) : null;
    if (
      changes.primarySegments === undefined &&
      (changes.start !== current.settings.start || changes.end !== current.settings.end)
    ) {
      settings.primarySegments = null;
    }
    if (settings.primarySegments?.length) {
      settings.start = settings.primarySegments[0].startSec;
      settings.end = settings.primarySegments[settings.primarySegments.length - 1].endSec;
      if (settings.primarySegments.length === 1) settings.primarySegments = null;
    }
    const edlCuts = editorEffectiveCuts(settings.start, settings.end, settings.primarySegments);
    const expectedFrames = editorTotalFrames(settings.start, settings.end, settings.primarySegments);

    let url: string;
    let primarySource: PrimaryMediaSource | null;
    try {
      const resolved = await this.resolveEditorPrimarySource(userId, clip.jobId, current.source);
      url = resolved.url;
      primarySource = workerPrimarySource(resolved.primarySource);
    } catch (error) {
      if (isMergedMasterSource(current.source.primarySource) && error instanceof NotFoundException) {
        return { unavailableCode: 'source_unavailable' };
      }
      throw error;
    }
    if (primarySource?.durationSec != null && settings.end > primarySource.durationSec + 0.001) {
      throw new BadRequestException('Rentang klip melebihi durasi sumber.');
    }
    if (settings.splitScreen && (settings.aspectRatio !== '9:16' || settings.facecam || settings.twoSpeakers)) {
      if (changes.splitScreen?.enabled) {
        throw new BadRequestException('Split screen tidak cocok dengan tata letak yang dipilih.');
      }
      settings.splitScreen = null;
    }
    const splitScreen = await this.media.resolveSplitScreen(userId, settings.splitScreen, {
      aspectRatio: settings.aspectRatio,
      facecam: settings.facecam,
      twoSpeakers: settings.twoSpeakers,
      allowPartialThreePanel: true,
    });
    if (primarySource?.clipId === id || splitScreen?.clips.some((source) => source.clipId === id)) {
      throw new BadRequestException('Klip tidak dapat menggunakan hasil render sendiri sebagai sumber.');
    }
    const preserved = current.range;
    const sameTrim = current.settings.start === settings.start && current.settings.end === settings.end;
    const samePrimaryCuts = JSON.stringify(current.settings.primarySegments ?? null) === JSON.stringify(settings.primarySegments ?? null);
    const validTimeline = (timeline: NonNullable<ManualRange['splitTimeline']>) =>
      splitScreen?.enabled &&
      splitScreen.layout !== 'three_panel' &&
      timeline.every((cut) => splitScreen.clips.some((source) => source.id === cut.clipId));
    if (changes.splitTimeline && !validTimeline(changes.splitTimeline)) {
      throw new BadRequestException('Timeline split screen membutuhkan dua panel dan sumber sekunder yang valid.');
    }
    let splitParts: SplitPart[] | undefined;
    if (changes.splitParts !== undefined) {
      splitParts = changes.splitParts === null
        ? undefined
        : validateAndNormalizeSplitParts(changes.splitParts, edlCuts, splitScreen);
    } else if (changes.splitTimeline !== undefined && changes.splitTimeline !== null) {
      splitParts = undefined;
    } else if (sameTrim && samePrimaryCuts && preserved.splitParts?.length && splitScreen?.enabled) {
      try {
        splitParts = validateAndNormalizeSplitParts(preserved.splitParts, edlCuts, splitScreen);
      } catch {
        splitParts = undefined;
      }
    }
    const splitTimeline = splitParts
      ? undefined
      : changes.splitTimeline !== undefined
        ? changes.splitTimeline ?? undefined
        : sameTrim && preserved.splitTimeline?.length && validTimeline(preserved.splitTimeline)
          ? preserved.splitTimeline
          : undefined;
    const publicNextSplit = publicSplit(splitScreen);
    const prevResolved = preserved.resolvedSplitTimeline?.length
      ? preserved.resolvedSplitTimeline
      : current.settings.resolvedSplitTimeline?.length
        ? current.settings.resolvedSplitTimeline
        : undefined;
    const resolvedSplitTimeline =
      !splitParts &&
      !splitTimeline &&
      changes.splitTimeline === undefined &&
      changes.splitParts === undefined &&
      sameTrim &&
      samePrimaryCuts &&
      prevResolved?.length &&
      validTimeline(prevResolved) &&
      brollProgramInputsUnchanged(current.settings.splitScreen, publicNextSplit)
        ? prevResolved
        : undefined;

    const generations: Array<{ relativePath: string; dev: number; ino: number; size: number; mtimeMs: number }> = [];
    const inspectRel = async (relativePath: string) => {
      const abs = await resolveExistingMediaFile(this.config.clipsDir, relativePath);
      if (!abs) return null;
      const st = await lstat(abs).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0) return null;
      return { relativePath, dev: st.dev, ino: st.ino, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) };
    };

    let localPrimary: PrimaryMediaSource;
    let primaryTimelineOffset = 0;
    let primarySegmentMap: EditorSourceSegmentMap[] | undefined;
    if (primarySource && primarySource.kind !== 'url') {
      if (!primarySource.filePath) return { unavailableCode: 'source_unavailable' };
      const gen = await inspectRel(primarySource.filePath);
      if (!gen) return { unavailableCode: 'source_unavailable' };
      generations.push(gen);
      localPrimary = primarySource;
    } else {
      const cached =
        (await this.editorSource.findCoveringCachedSourceForCuts?.(userId, url, edlCuts)) ??
        (await this.editorSource.findCoveringCachedSource?.(
          userId,
          url,
          edlCuts[0].startSec,
          edlCuts[edlCuts.length - 1].endSec,
        ));
      if (!cached) return { unavailableCode: 'source_preparing' };
      generations.push({
        relativePath: cached.relativePath,
        dev: cached.dev,
        ino: cached.ino,
        size: cached.size,
        mtimeMs: Math.trunc(cached.mtimeMs),
      });
      if ('proxySegments' in cached && Array.isArray(cached.proxySegments)) {
        primaryTimelineOffset = 0;
        primarySegmentMap = cached.proxySegments;
      } else {
        primaryTimelineOffset = cached.startSec;
      }
      localPrimary = {
        kind: 'upload',
        filePath: cached.relativePath,
        durationSec: cached.durationSec,
      };
    }

    let localSplit: SplitScreenConfig | null = null;
    let rebasedSplitTimeline = splitTimeline ? splitTimeline.map((s) => ({ ...s })) : undefined;
    let rebasedResolvedSplitTimeline = resolvedSplitTimeline ? resolvedSplitTimeline.map((s) => ({ ...s })) : undefined;
    let rebasedSplitParts = splitParts ? splitParts.map((p) => (p.kind === 'broll' ? { ...p, splitTimeline: p.splitTimeline.map((s) => ({ ...s })) } : { ...p })) : undefined;
    let secondaryTrimShifts: Map<string, number> | undefined;
    let resolvedRanges: ManualRange[];

    if (splitScreen?.enabled) {
      if (splitScreen.layout === 'three_panel') {
        try {
          resolvedRanges = await this.media.resolveThreePanelRanges(
            userId,
            [
              {
                start: settings.start,
                end: settings.end,
                ...(splitParts ? { splitParts } : preserved.panelImages ? { panelImages: preserved.panelImages } : {}),
                ...(settings.primarySegments ? { primarySegments: settings.primarySegments } : {}),
              },
            ],
            splitScreen,
          );
        } catch {
          return { unavailableCode: 'three_panel_incomplete' };
        }
        const localClips: SplitScreenClipSource[] = [];
        for (const c of splitScreen.clips) {
          if (!c.filePath) return { unavailableCode: 'three_panel_incomplete' };
          const gen = await inspectRel(c.filePath);
          if (!gen) return { unavailableCode: 'three_panel_incomplete' };
          generations.push(gen);
          localClips.push(c);
        }
        const pi = resolvedRanges[0]?.panelImages;
        const resolvedBannerImages: Array<ThreePanelImageSource | undefined> = [pi?.top, pi?.bottom];
        for (const part of resolvedRanges[0]?.splitParts ?? []) {
          if (part.kind === 'banners' && part.panelImages) {
            resolvedBannerImages.push(part.panelImages.top, part.panelImages.bottom);
          }
        }
        for (const img of resolvedBannerImages) {
          if (img?.filePath) {
            const gen = await inspectRel(img.filePath);
            if (!gen) return { unavailableCode: 'three_panel_incomplete' };
            generations.push(gen);
          }
        }
        localSplit = { ...splitScreen, clips: localClips };
      } else {
        const localClips: SplitScreenClipSource[] = [];
        secondaryTrimShifts = new Map<string, number>();
        for (const c of splitScreen.clips) {
          if (c.kind !== 'url') {
            if (!c.filePath) return { unavailableCode: 'secondary_source_unavailable' };
            const gen = await inspectRel(c.filePath);
            if (!gen) return { unavailableCode: 'secondary_source_unavailable' };
            generations.push(gen);
            localClips.push(c);
          } else {
            if (!c.url) return { unavailableCode: 'secondary_source_unavailable' };
            const secRange = secondaryPrepRange(settings, c, splitTimeline ?? resolvedSplitTimeline, splitParts);
            const cachedSec = await this.editorSource.findCoveringCachedSource?.(
              userId,
              c.url,
              secRange.start,
              secRange.end,
              c.id,
            );
            if (!cachedSec) return { unavailableCode: 'secondary_source_preparing' };
            generations.push({
              relativePath: cachedSec.relativePath,
              dev: cachedSec.dev,
              ino: cachedSec.ino,
              size: cachedSec.size,
              mtimeMs: Math.trunc(cachedSec.mtimeMs),
            });
            const { localStartSec, localEndSec, trimShift } = computeSecondaryCompositionBounds(c, cachedSec.startSec);
            if (trimShift > 0) {
              secondaryTrimShifts.set(c.id, trimShift);
            }
            localClips.push({
              id: c.id,
              kind: 'upload',
              ...(c.mediaType ? { mediaType: c.mediaType } : {}),
              label: c.label,
              ...(c.description !== undefined ? { description: c.description } : {}),
              filePath: cachedSec.relativePath,
              startSec: localStartSec,
              ...(localEndSec !== undefined ? { endSec: localEndSec } : {}),
            });
          }
        }
        if (rebasedSplitTimeline && secondaryTrimShifts.size > 0) {
          rebasedSplitTimeline = rebaseSplitTimelineForComposition(rebasedSplitTimeline, secondaryTrimShifts);
        }
        if (rebasedResolvedSplitTimeline && secondaryTrimShifts.size > 0) {
          rebasedResolvedSplitTimeline = rebaseSplitTimelineForComposition(rebasedResolvedSplitTimeline, secondaryTrimShifts);
        }
        if (rebasedSplitParts && secondaryTrimShifts.size > 0) {
          rebasedSplitParts = rebasedSplitParts.map((part) =>
            part.kind === 'broll'
              ? { ...part, splitTimeline: rebaseSplitTimelineForComposition(part.splitTimeline, secondaryTrimShifts!) }
              : part,
          );
        }
        localSplit = { ...splitScreen, clips: localClips };
        resolvedRanges = [
          {
            start: settings.start,
            end: settings.end,
            ...(settings.primarySegments ? { primarySegments: settings.primarySegments } : {}),
            ...(rebasedSplitParts
              ? { splitParts: rebasedSplitParts }
              : rebasedSplitTimeline
                ? { splitTimeline: rebasedSplitTimeline }
                : rebasedResolvedSplitTimeline
                  ? { resolvedSplitTimeline: rebasedResolvedSplitTimeline }
                  : {}),
          },
        ];
      }
    } else {
      resolvedRanges = [
        {
          start: settings.start,
          end: settings.end,
          ...(settings.primarySegments ? { primarySegments: settings.primarySegments } : {}),
        },
      ];
    }

    const settingsSignature = this.computeCompositionSettingsSignature({
      clipId: id,
      revision: clip.editorRevision,
      edlCuts,
      aspectRatio: settings.aspectRatio,
      reframe: settings.reframe,
      freeCrop: settings.freeCrop,
      twoSpeakers: settings.twoSpeakers,
      facecam: settings.facecam,
      facecamLayout: settings.facecamLayout,
      splitScreen: publicNextSplit,
      splitTimeline: splitTimeline ?? null,
      resolvedSplitTimeline: resolvedSplitTimeline ?? null,
      splitParts: splitParts ?? null,
    });

    const keyHash = createHash('sha256')
      .update('comp-v1\0')
      .update(userId)
      .update('\0')
      .update(workspaceScopeId(userId))
      .update('\0')
      .update(settingsSignature)
      .update('\0')
      .update(JSON.stringify(generations))
      .digest('hex')
      .slice(0, 40);
    const key = `comp_${keyHash}`;
    const storedCaptions = sanitizeEditorCaptionSource(clip.editorCaptionSource);

    const jobBase: Omit<EditorJob, 'jobId'> = {
      editorSourceCacheScope: workspaceScopeId(userId),
      url,
      primarySource: localPrimary,
      splitScreen: localSplit,
      mode: 'manual',
      reframe: settings.reframe,
      freeCrop: settings.freeCrop,
      captions: false,
      captionStyle: null,
      hookBanner: false,
      hookTemplate: settings.hookTemplate,
      hookMotion: normalizeHookMotion(settings.hookMotion),
      hookText: '',
      normalizeAudio: false,
      twoSpeakers: settings.twoSpeakers,
      facecam: settings.facecam,
      facecamLayout: settings.facecamLayout,
      aspectRatio: settings.aspectRatio,
      captionLanguage: settings.captionLanguage,
      transcriptSource: settings.transcriptSource,
      customHashtags: [],
      sourceWatermark: null,
      watermarks: [],
      watermark: null,
      outro: null,
      params: { clipCount: 1, targetDurationSec: Math.max(1, expectedFrames / 30) },
      ranges: resolvedRanges,
      editorTimelineVersion: 1,
      ...(storedCaptions ? { editorCaptionSource: storedCaptions } : {}),
    };

    return {
      key,
      settingsSignature,
      expectedFrames,
      primaryTimelineOffset,
      ...(primarySegmentMap ? { primarySegmentMap } : {}),
      ...(secondaryTrimShifts && secondaryTrimShifts.size > 0 ? { secondaryTrimShifts } : {}),
      generations,
      jobBase,
    };
  }

  private computeCompositionSettingsSignature(input: {
    clipId: string;
    revision: number;
    edlCuts: MediaCutSegment[];
    aspectRatio: ClipEditorSettings['aspectRatio'];
    reframe: ClipEditorSettings['reframe'];
    freeCrop: ClipEditorSettings['freeCrop'];
    twoSpeakers: boolean;
    facecam: boolean;
    facecamLayout: ClipEditorSettings['facecamLayout'];
    splitScreen: ClipEditorSettings['splitScreen'];
    splitTimeline: ManualRange['splitTimeline'] | null;
    resolvedSplitTimeline: ManualRange['resolvedSplitTimeline'] | null;
    splitParts: ManualRange['splitParts'] | null;
  }): string {
    return createHash('sha256').update(JSON.stringify(input)).digest('hex');
  }

  private async finishCompositionPrep(
    job: Job<EditorJob, JobResult>,
    entry: CompositionEntry,
  ): Promise<void> {
    try {
      const result = await job.waitUntilFinished(this.events, COMPOSITION_WAIT_MS);
      const comp = result?.editorComposition;
      if (!comp || comp.file !== entry.relativePath || !Number.isInteger(comp.frameCount) || comp.frameCount <= 0) {
        throw new Error('composition_invalid_output');
      }
      entry.frameCount = comp.frameCount;
      entry.analysis = normalizeCompositionAnalysisOrigins(comp.analysis, entry.secondaryTrimShifts);
      const verified = await this.verifyCompositionOutput(entry);
      if (!verified) {
        throw new Error('composition_file_missing');
      }
      entry.status = 'ready';
      entry.updatedAt = Date.now();
    } catch (error) {
      this.logger.warn(`Composition preview ${entry.key} failed: ${String(error)}`);
      this.cancelCompositionEntry(entry);
      entry.status = 'failed';
      entry.code = 'composition_failed';
      entry.updatedAt = Date.now();
    }
  }

  private cancelCompositionEntry(entry: CompositionEntry): void {
    if (!entry.jobId) return;
    const jobId = entry.jobId;
    const rel = entry.relativePath;
    void this.queue.client
      .then(async (client) => {
        await client.set(abandonedEditorCompositionKey(jobId), rel, { EX: 86400 });
        await client.set(cancelKey(jobId), '1', { EX: 3600 });
      })
      .catch(() => undefined);
  }

  private async verifyCompositionOutput(entry: CompositionEntry): Promise<string | null> {
    if (Date.now() - entry.updatedAt > COMPOSITION_TTL_MS) return null;
    for (const gen of entry.generations) {
      const abs = await resolveExistingMediaFile(this.config.clipsDir, gen.relativePath);
      if (!abs) return null;
      const st = await lstat(abs).catch(() => null);
      if (
        !st ||
        st.isSymbolicLink() ||
        !st.isFile() ||
        st.dev !== gen.dev ||
        st.ino !== gen.ino ||
        st.size !== gen.size ||
        Math.trunc(st.mtimeMs) !== gen.mtimeMs
      ) {
        return null;
      }
    }
    const outAbs = await resolveExistingMediaFile(this.config.clipsDir, entry.relativePath);
    if (!outAbs) return null;
    const outSt = await lstat(outAbs).catch(() => null);
    if (!outSt || outSt.isSymbolicLink() || !outSt.isFile() || outSt.size <= 0) return null;
    return outAbs;
  }

  private pruneCompositions(): void {
    const now = Date.now();
    for (const [key, entry] of this.compositions) {
      if (entry.status !== 'preparing' && now - entry.updatedAt > COMPOSITION_TTL_MS) {
        this.compositions.delete(key);
        const abs = resolveClipPath(this.config.clipsDir, entry.relativePath);
        if (abs) void unlink(abs).catch(() => undefined);
      }
    }
    for (const [key, entry] of this.compositions) {
      if (this.compositions.size <= COMPOSITION_CAP) break;
      if (entry.status !== 'preparing') {
        this.compositions.delete(key);
        const abs = resolveClipPath(this.config.clipsDir, entry.relativePath);
        if (abs) void unlink(abs).catch(() => undefined);
      }
    }
  }

  private async secondarySources(
    id: string, userId: string, settings: ClipEditorSettings, timeline: ManualRange['splitTimeline'],
    requested?: SecondaryRange, splitParts?: ManualRange['splitParts'],
  ): Promise<ClipEditorResponse['secondarySources']> {
    const clips = secondaryVideos(settings);
    if (!clips.length) return undefined;
    const entries = await Promise.all(clips.map(async (clip) => {
      if (clip.kind === 'url' && clip.url) {
        const { start, end } = requested?.clipId === clip.id ? requested : secondaryPrepRange(settings, clip, timeline, splitParts);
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

  async retrySource(
    id: string,
    userId: string,
    range?: { start: number; end: number },
    secondaryClipId?: string,
    segments?: MediaCutSegment[],
  ): Promise<ClipEditorSourcePrep> {
    const { settings, source, range: savedRange } = snapshot(await this.findOwned(id, userId));
    if (secondaryClipId !== undefined) {
      if (segments !== undefined) {
        throw new BadRequestException('segments tidak didukung untuk sumber sekunder.');
      }
      const clip = secondaryVideos(settings).find((clip) => clip.id === secondaryClipId);
      if (clip?.kind !== 'url' || !clip.url) throw new NotFoundException('Video sekunder editor tidak tersedia.');
      const { start, end } = range
        ? clampSecondaryRange(clip, range)
        : secondaryPrepRange(settings, clip, effectiveSecondaryTimeline(savedRange, settings), settings.splitParts ?? savedRange?.splitParts);
      return this.editorSource.retryPrepare(id, userId, clip.url, start, end, clip.id);
    }
    if (!needsPreparedOriginalSource(source)) throw new NotFoundException('Video sumber editor tidak tersedia.');
    const prepPlan = resolveSourcePrepPlan(settings, range, segments);
    if (prepPlan.kind === 'segments') {
      return this.editorSource.retryPrepareSegments(id, userId, source.url, prepPlan.segments);
    }
    return this.editorSource.retryPrepare(id, userId, source.url, prepPlan.start, prepPlan.end);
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

  private async browserSourceUrl(
    source: EditorSource,
    userId: string,
    clipId?: string,
    jobId?: string,
  ): Promise<string | null> {
    const primary = source.primarySource;
    if (!primary || primary.kind === 'url') return null;
    if (isMergedMasterSource(primary)) {
      if (!clipId || !jobId) return null;
      const verified = await verifyMergedMasterFile(this.config.clipsDir, jobId);
      return verified ? `/api/clips/${encodeURIComponent(clipId)}/editor/source` : null;
    }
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
    const { settings: changes, mode, compositionPreviewKey } = parseClipEditorRequest(body);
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
    const releaseWatermarks = this.watermarks.retainForRender(changes.watermark);
    let started = false;
    try {
      const prepared = await this.prepare(clip, id, userId, role, changes, mode, compositionPreviewKey);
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
        .finally(() => {
          releaseWatermarks();
          release();
        });
      return { renderId, status: 'rendering' };
    } finally {
      if (!started) {
        releaseWatermarks();
        release();
      }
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
    compositionPreviewKey?: string,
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
    settings.freeCrop = settings.reframe === 'free_crop' ? normalizeFreeCrop(settings.freeCrop) : null;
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
    const oldCuts = editorEffectiveCuts(
      current.settings.start,
      current.settings.end,
      current.settings.primarySegments,
    );
    const newCuts = editorEffectiveCuts(
      settings.start,
      settings.end,
      settings.primarySegments,
    );
    const totalFrames = editorTotalFrames(
      settings.start,
      settings.end,
      settings.primarySegments,
    );
    const cutsChanged =
      oldCuts.length !== newCuts.length ||
      oldCuts.some(
        (c, idx) =>
          Math.abs(c.startSec - newCuts[idx].startSec) > 1e-6 ||
          Math.abs(c.endSec - newCuts[idx].endSec) > 1e-6,
      );
    if (changes.motionSegments !== undefined) {
      settings.motionSegments =
        changes.motionSegments && changes.motionSegments.length > 0
          ? validateMotionSegmentsSyntax(changes.motionSegments, totalFrames)
          : null;
    } else if (current.settings.motionSegments?.length) {
      if (cutsChanged) {
        const reflowed = reflowMotionSegments(current.settings.motionSegments, oldCuts, newCuts);
        settings.motionSegments =
          reflowed.length > 0 ? validateMotionSegmentsSyntax(reflowed, totalFrames) : null;
      } else {
        settings.motionSegments = validateMotionSegmentsSyntax(
          current.settings.motionSegments,
          totalFrames,
        );
      }
    }
    if (changes.captionCueEdits !== undefined) {
      settings.captionCueEdits =
        changes.captionCueEdits && changes.captionCueEdits.length > 0
          ? changes.captionCueEdits
          : null;
    }
    const length = settings.primarySegments?.reduce((sum, cut) => sum + cut.endSec - cut.startSec, 0)
      ?? settings.end - settings.start;
    if (role === 'demo') throw new ForbiddenException('Editor klip tidak tersedia di mode demo. Unduh aplikasi desktop atau self-host untuk akses tanpa batas.');

    const { url, primarySource } = await this.resolveEditorPrimarySource(userId, clip.jobId, current.source);
    if (primarySource?.durationSec != null && settings.end > primarySource.durationSec + 0.001) {
      throw new BadRequestException('Rentang klip melebihi durasi sumber.');
    }
    const storedCaptionSource = sanitizeEditorCaptionSource(
      clip.editorCaptionSource,
      primarySource?.durationSec ?? undefined,
    );
    validateCaptionCueEditsAgainstSource(
      settings.captionCueEdits,
      storedCaptionSource,
      newCuts,
      settings.captions,
      primarySource?.durationSec ?? undefined,
    );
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
    const samePrimaryCuts = JSON.stringify(current.settings.primarySegments ?? null) === JSON.stringify(settings.primarySegments ?? null);
    const validTimeline = (timeline: NonNullable<ManualRange['splitTimeline']>) =>
      splitScreen?.enabled && splitScreen.layout !== 'three_panel' &&
      timeline.every((cut) => splitScreen.clips.some((source) => source.id === cut.clipId));
    if (changes.splitTimeline && !validTimeline(changes.splitTimeline)) {
      throw new BadRequestException('Timeline split screen membutuhkan dua panel dan sumber sekunder yang valid.');
    }
    let splitParts: SplitPart[] | undefined;
    if (changes.splitParts !== undefined) {
      splitParts = changes.splitParts === null
        ? undefined
        : validateAndNormalizeSplitParts(changes.splitParts, newCuts, splitScreen);
    } else if (changes.splitTimeline !== undefined && changes.splitTimeline !== null) {
      splitParts = undefined;
    } else if (sameTrim && samePrimaryCuts && preserved.splitParts?.length && splitScreen?.enabled) {
      try {
        splitParts = validateAndNormalizeSplitParts(preserved.splitParts, newCuts, splitScreen);
      } catch {
        splitParts = undefined;
      }
    }
    const splitTimeline = splitParts
      ? undefined
      : changes.splitTimeline !== undefined
        ? changes.splitTimeline
        : sameTrim && preserved.splitTimeline?.length && validTimeline(preserved.splitTimeline)
          ? preserved.splitTimeline
          : undefined;
    const publicNextSplit = publicSplit(splitScreen);
    const prevResolved = preserved.resolvedSplitTimeline?.length
      ? preserved.resolvedSplitTimeline
      : current.settings.resolvedSplitTimeline?.length
        ? current.settings.resolvedSplitTimeline
        : undefined;
    const resolvedSplitTimeline =
      !splitParts &&
      !splitTimeline &&
      changes.splitTimeline === undefined &&
      changes.splitParts === undefined &&
      sameTrim &&
      samePrimaryCuts &&
      prevResolved?.length &&
      validTimeline(prevResolved) &&
      brollProgramInputsUnchanged(current.settings.splitScreen, publicNextSplit)
        ? prevResolved
        : undefined;
    settings.splitTimeline = splitTimeline;
    settings.resolvedSplitTimeline = resolvedSplitTimeline;
    settings.splitParts = changes.splitParts === null ? null : splitParts;

    let lockedAnalysis: EditorCompositionAnalysis | undefined;
    if (compositionPreviewKey !== undefined) {
      const expectedSignature = this.computeCompositionSettingsSignature({
        clipId: id,
        revision: clip.editorRevision,
        edlCuts: newCuts,
        aspectRatio: settings.aspectRatio,
        reframe: settings.reframe,
        freeCrop: settings.freeCrop,
        twoSpeakers: settings.twoSpeakers,
        facecam: settings.facecam,
        facecamLayout: settings.facecamLayout,
        splitScreen: publicNextSplit,
        splitTimeline: splitTimeline ?? null,
        resolvedSplitTimeline: resolvedSplitTimeline ?? null,
        splitParts: splitParts ?? null,
      });
      const compEntry = this.compositions.get(compositionPreviewKey);
      const validComp =
        compEntry &&
        compEntry.status === 'ready' &&
        compEntry.userId === userId &&
        compEntry.clipId === id &&
        compEntry.revision === clip.editorRevision &&
        compEntry.settingsSignature === expectedSignature
          ? await this.verifyCompositionOutput(compEntry)
          : null;
      if (!compEntry || !validComp) {
        throw new ConflictException({
          statusCode: 409,
          code: 'composition_stale',
          message: 'Composition preview is stale; refresh preview before saving.',
        });
      }
      lockedAnalysis = compEntry.analysis;
    }

    const [ranges, watermarks, outro, sourceWatermark, workspace] = await Promise.all([
      this.media.resolveThreePanelRanges(userId, [{
        start: settings.start, end: settings.end, title: Array.from(clip.title).slice(0, 70).join(''),
        ...(settings.hookText ? { hookText: settings.hookText } : {}),
        ...(!splitParts && splitScreen?.layout === 'three_panel' && preserved.panelImages ? { panelImages: preserved.panelImages } : {}),
        ...(settings.primarySegments ? { primarySegments: settings.primarySegments } : {}),
        ...(splitParts ? { splitParts } : splitTimeline ? { splitTimeline } : resolvedSplitTimeline ? { resolvedSplitTimeline } : {}),
        ...(settings.captionCueEdits?.length ? { captionCueEdits: settings.captionCueEdits } : {}),
        ...(settings.motionSegments?.length ? { motionSegments: settings.motionSegments } : {}),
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
    const layers = watermarks.map(({ watermarkId: _id, text: _text, ...layer }) => layer);
    const data: EditorJob = {
      jobId: renderId, editorSourceCacheScope: workspaceScopeId(userId), url, primarySource: workerPrimarySource(primarySource), splitScreen, mode: 'manual',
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
      editorTimelineVersion: 1,
      ...(storedCaptionSource ? { editorCaptionSource: storedCaptionSource } : {}),
      ...(lockedAnalysis ? { editorCompositionAnalysis: lockedAnalysis } : {}),
      renderBudgetMs: WAIT_MS,
    };

    return { data, settings, url, primarySource, splitScreen, ranges, sourceWatermark, storedCaptionSource };
  }

  private async finish(
    render: Job<EditorJob, JobResult>, renderId: string, clip: EditorClip, userId: string, mode: 'overwrite' | 'new',
    { settings, url, primarySource, splitScreen, ranges, sourceWatermark, storedCaptionSource }: Awaited<ReturnType<ClipEditorService['prepare']>>,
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
      const preserveSourceTrim = Boolean(settings.primarySegments || isMergedMasterSource(primarySource));
      const canPersistResolved = Boolean(
        splitScreen?.enabled &&
        splitScreen.layout !== 'three_panel' &&
        !settings.splitTimeline?.length &&
        !settings.splitParts?.length,
      );
      const nextResolved = canPersistResolved && rendered.resolvedSplitTimeline?.length
        ? rendered.resolvedSplitTimeline
        : undefined;
      const persistedSettings: ClipEditorSettings = {
        ...settings,
        start: preserveSourceTrim ? settings.start : rendered.start,
        end: preserveSourceTrim ? settings.end : rendered.end,
        sourceWatermark,
        splitScreen: publicSplit(splitScreen),
      };
      if (nextResolved) {
        persistedSettings.resolvedSplitTimeline = nextResolved;
      } else {
        delete persistedSettings.resolvedSplitTimeline;
      }
      const nextRange = publicRange(ranges[0]);
      if (nextResolved) {
        nextRange.resolvedSplitTimeline = nextResolved;
      } else {
        delete nextRange.resolvedSplitTimeline;
      }
      const persisted: EditorSnapshot = {
        source: { url, primarySource: persistedSource(primarySource) },
        settings: persistedSettings,
        range: nextRange,
      };
      // Never delete a candidate whose database commit outcome is unknown (e.g. connection lost at commit).
      keepOutput = true;
      const state = this.renders.get(renderId);
      if (state) {
        state.committing = true;
        state.updatedAt = Date.now();
      }
      await ensureNotCancelled();
      const incomingCaptionSource = sanitizeEditorCaptionSource(
        rendered.editorCaptionSource,
        primarySource?.durationSec ?? undefined,
      );
      const mergedCaptionSource = mergeEditorCaptionSources(
        storedCaptionSource,
        incomingCaptionSource,
        primarySource?.durationSec ?? undefined,
      );
      const clipId = await this.commit(clip, userId, mode, filePath, rendered, persisted, mergedCaptionSource);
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
    return this.ensureMergedMaster(clip);
  }

  private async ensureMergedMaster(clip: EditorClip): Promise<EditorClip> {
    if (!isLegacyMergedJob(clip.job)) return clip;
    const clipSpan = clip.endSec - clip.startSec;
    const durationSec = Number.isFinite(clipSpan) && clipSpan > 0
      ? clipSpan
      : Math.max(1, clip.job.targetDurationSec || 1);
    const adopted = buildMergedMasterSource(durationSec);
    try {
      await publishMergedMasterFile(this.config.clipsDir, clip.jobId, clip.filePath);
      await this.prisma.job?.updateMany({
        where: {
          id: clip.jobId,
          url: MERGED_CLIPS_URL,
          mode: 'manual',
          status: JobStatus.done,
          OR: [
            { primarySource: { equals: Prisma.DbNull } },
            { primarySource: { equals: Prisma.JsonNull } },
          ],
        },
        data: { primarySource: adopted as unknown as Prisma.InputJsonValue },
      });
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
    }
    clip.job.primarySource = adopted as unknown as Prisma.JsonValue;
    return clip;
  }

  private async resolveEditorPrimarySource(
    userId: string,
    jobId: string,
    source: EditorSource,
  ): Promise<{ url: string; primarySource: PrimaryMediaSource | null }> {
    if (isMergedMasterSource(source.primarySource)) {
      const verified = await verifyMergedMasterFile(this.config.clipsDir, jobId);
      if (!verified) throw new NotFoundException('Video sumber editor tidak tersedia.');
      return {
        url: source.url,
        primarySource: {
          ...source.primarySource,
          filePath: verified.relativePath,
        },
      };
    }
    return this.media.resolvePrimarySource(userId, source.url, source.primarySource);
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
    editorCaptionSource: EditorCaptionSource | null,
  ): Promise<string | null> {
    const data = {
      filePath, title: clip.title, startSec: rendered.start, endSec: rendered.end,
      ...sanitizeClipSocialMetadata(rendered),
      platformCaptions: platformCaptionsJson(sanitizePlatformCaptions(rendered.platformCaptions)) ?? Prisma.DbNull,
      transcript: sanitizeClipTranscript(rendered.transcript),
      viralScore: clip.viralScore, hookText: rendered.hookText ?? persisted.settings.hookText,
      engagement: clip.engagement ?? Prisma.DbNull,
      editorSettings: persisted as unknown as Prisma.InputJsonValue,
      ...(editorCaptionSource ? { editorCaptionSource: editorCaptionSource as unknown as Prisma.InputJsonValue } : {}),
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
    const splitParts = persisted.settings.splitParts !== undefined
      ? persisted.settings.splitParts
      : persisted.range?.splitParts;
    return {
      ...persisted,
      settings: {
        ...persisted.settings,
        freeCrop: normalizeFreeCrop(persisted.settings.freeCrop),
        ...(persisted.settings.primarySegments === undefined && persisted.range?.primarySegments
          ? { primarySegments: persisted.range.primarySegments } : {}),
        ...(persisted.settings.splitTimeline === undefined && persisted.range?.splitTimeline
          ? { splitTimeline: persisted.range.splitTimeline } : {}),
        ...(persisted.settings.resolvedSplitTimeline === undefined && persisted.range?.resolvedSplitTimeline
          ? { resolvedSplitTimeline: persisted.range.resolvedSplitTimeline } : {}),
        ...(splitParts !== undefined ? { splitParts } : {}),
        ...(persisted.settings.captionCueEdits === undefined && persisted.range?.captionCueEdits
          ? { captionCueEdits: persisted.range.captionCueEdits } : {}),
        ...(persisted.settings.motionSegments === undefined && persisted.range?.motionSegments
          ? { motionSegments: persisted.range.motionSegments } : {}),
        hookMotion: normalizeHookMotion(persisted.settings?.hookMotion),
        splitScreen: publicSplit(persisted.settings?.splitScreen ?? null),
      },
    };
  }
  return buildInitialClipEditorSnapshot(clip.job, clip);
}

export function buildInitialClipEditorSnapshot(
  job: EditorClip['job'],
  clip: Pick<EditorClip, 'title' | 'startSec' | 'endSec' | 'hookText' | 'engagement'>,
  manualRangeIndex?: number,
  resolvedSplitTimeline?: ManualRange['resolvedSplitTimeline'],
): EditorSnapshot {
  const { hookDisplayMode, hookOverlayDuration, hookOverlayPosition, microPrompt: jobPrompt } = readEngagementSettings(job);
  const microPrompt = readClipEngagement(clip.engagement).microPrompt ?? jobPrompt;
  const rawPrimary = job.primarySource as unknown as PrimaryMediaSource | null;
  const merged = isMergedMasterSource(rawPrimary);
  const primarySource = persistedSource(rawPrimary);
  const masterDuration =
    merged && typeof rawPrimary.durationSec === 'number' && Number.isFinite(rawPrimary.durationSec) && rawPrimary.durationSec > 0
      ? rawPrimary.durationSec
      : clip.endSec;
  const ranges = Array.isArray(job.ranges) ? job.ranges as unknown as ManualRange[] : [];
  const indexedRange = !merged && typeof manualRangeIndex === 'number' && Number.isInteger(manualRangeIndex)
    && manualRangeIndex >= 0 && manualRangeIndex < ranges.length
    ? ranges[manualRangeIndex]
    : undefined;
  const sameStart = ranges.filter((range) => Math.abs(range.start - clip.startSec) < 0.01);
  const originalRange = merged ? undefined : (indexedRange ?? sameStart.find((range) => {
    if (Math.abs(range.end - clip.endSec) < 0.05) return true;
    const cuts = range.primarySegments;
    if (!cuts || cuts.length < 2) return false;
    const frames = cuts.reduce((sum, cut) => sum + Math.round((cut.endSec - cut.startSec) * 30), 0);
    return Math.abs(range.start + frames / 30 - clip.endSec) < 0.1;
  }) ?? sameStart.find((range) => range.title === clip.title)
    ?? (ranges.length === 1 && job.mode === 'manual' ? ranges[0] : undefined));
  const sanitizedRange = publicRange(originalRange);
  const splitScreen = merged ? null : publicSplit(job.splitScreen as unknown as SplitScreenConfig | null);
  const initialResolved =
    splitScreen?.enabled &&
    splitScreen.layout !== 'three_panel' &&
    !sanitizedRange.splitParts?.length &&
    !sanitizedRange.splitTimeline?.length &&
    resolvedSplitTimeline?.length
      ? resolvedSplitTimeline
      : undefined;
  if (initialResolved) {
    sanitizedRange.resolvedSplitTimeline = initialResolved;
  }
  const watermarks = normalizeStoredWatermarks(job.watermark).map(({ filePath: _path, mimeType: _mime, ...settings }) => settings);
  const outro = job.outro as { outroId?: string } | null;
  return {
    source: { url: job.url, primarySource },
    settings: {
      start: merged ? 0 : (originalRange?.primarySegments?.[0]?.startSec ?? clip.startSec),
      end: merged ? masterDuration : (originalRange?.primarySegments?.at(-1)?.endSec ?? clip.endSec),
      ...(sanitizedRange.primarySegments ? { primarySegments: sanitizedRange.primarySegments } : {}),
      ...(sanitizedRange.splitParts ? { splitParts: sanitizedRange.splitParts } : {}),
      ...(sanitizedRange.splitTimeline ? { splitTimeline: sanitizedRange.splitTimeline } : {}),
      ...(initialResolved ? { resolvedSplitTimeline: initialResolved } : {}),
      ...(sanitizedRange.captionCueEdits ? { captionCueEdits: sanitizedRange.captionCueEdits } : {}),
      ...(sanitizedRange.motionSegments ? { motionSegments: sanitizedRange.motionSegments } : {}),
      reframe: merged ? 'black_bars' : known(REFRAME_MODES, job.reframe, DEFAULT_REFRAME),
      freeCrop: merged ? null : normalizeFreeCrop(job.freeCrop),
      captions: merged ? false : job.captions, hookBanner: merged ? false : job.hookBanner, hookTemplate: normalizeHookTemplate(job.hookTemplate),
      ...(hookDisplayMode ? { hookDisplayMode } : {}),
      ...(hookOverlayDuration !== undefined ? { hookOverlayDuration } : {}),
      ...(hookOverlayPosition !== undefined ? { hookOverlayPosition } : {}),
      ...(microPrompt ? { microPrompt } : {}),
      hookMotion: normalizeHookMotion({
        entrance: job.hookMotionEntrance,
        exit: job.hookMotionExit,
      }),
      hookText: clip.hookText, normalizeAudio: merged ? false : job.normalizeAudio, twoSpeakers: merged ? false : job.twoSpeakers,
      facecam: merged ? false : job.facecam, facecamLayout: null, aspectRatio: known(ASPECT_RATIOS, job.aspectRatio, DEFAULT_ASPECT),
      captionLanguage: known(CAPTION_LANGUAGES, job.captionLanguage, DEFAULT_CAPTION_LANGUAGE),
      transcriptSource: known(TRANSCRIPT_SOURCES, job.transcriptSource, DEFAULT_TRANSCRIPT_SOURCE),
      customHashtags: job.customHashtags, captionStyle: merged ? null : normalizeCaptionStyle(job.captionStyle),
      watermark: serializeWatermarkValue(watermarks), sourceWatermark: normalizeSourceWatermark(job.sourceWatermark),
      outro: outro?.outroId ? { outroId: outro.outroId } : null,
      splitScreen,
    },
    range: sanitizedRange,
  };
}

export function backfillSnapshotResolvedSplitTimeline(
  editorSettings: Prisma.JsonValue | null | undefined,
  resolvedSplitTimeline?: ManualRange['resolvedSplitTimeline'],
): EditorSnapshot | null {
  if (!editorSettings || typeof editorSettings !== 'object' || Array.isArray(editorSettings)) return null;
  if (!resolvedSplitTimeline?.length) return null;
  const current = editorSettings as unknown as EditorSnapshot;
  const split = current.settings?.splitScreen;
  if (!split?.enabled || split.layout === 'three_panel') return null;
  if (
    current.settings.splitTimeline?.length ||
    current.settings.splitParts?.length ||
    current.settings.resolvedSplitTimeline?.length ||
    current.range?.splitTimeline?.length ||
    current.range?.splitParts?.length ||
    current.range?.resolvedSplitTimeline?.length
  ) {
    return null;
  }
  return {
    ...current,
    settings: { ...current.settings, resolvedSplitTimeline },
    range: { ...(current.range ?? {}), resolvedSplitTimeline },
  };
}

function effectiveSecondaryTimeline(
  range: EditorSnapshot['range'] | undefined,
  settings: ClipEditorSettings,
): ManualRange['splitTimeline'] {
  if (range?.splitTimeline?.length) return range.splitTimeline;
  if (range?.resolvedSplitTimeline?.length) return range.resolvedSplitTimeline;
  if (settings.resolvedSplitTimeline?.length) return settings.resolvedSplitTimeline;
  return undefined;
}

function brollProgramInputsUnchanged(
  prev: ClipEditorSettings['splitScreen'],
  next: ClipEditorSettings['splitScreen'],
): boolean {
  if (!prev?.enabled || !next?.enabled) return false;
  if (prev.layout === 'three_panel' || next.layout === 'three_panel') return false;
  if (prev.matchMode !== next.matchMode) return false;
  if (Math.abs((prev.syncOffsetSec ?? 0) - (next.syncOffsetSec ?? 0)) > 1e-6) return false;
  if (Boolean(prev.loopSecondary) !== Boolean(next.loopSecondary)) return false;
  if (prev.clips.length !== next.clips.length) return false;
  return prev.clips.every((a, i) => {
    const b = next.clips[i];
    return (
      a.id === b.id &&
      a.kind === b.kind &&
      (a.url ?? null) === (b.url ?? null) &&
      (a.mediaId ?? null) === (b.mediaId ?? null) &&
      (a.clipId ?? null) === (b.clipId ?? null) &&
      (a.mediaType ?? null) === (b.mediaType ?? null) &&
      (a.startSec ?? null) === (b.startSec ?? null) &&
      (a.endSec ?? null) === (b.endSec ?? null)
    );
  });
}

function persistedSource(source: PrimaryMediaSource | null): EditorSource['primarySource'] {
  if (!source) return null;
  const { filePath: _path, ...reference } = source;
  return reference;
}

function workerPrimarySource(source: PrimaryMediaSource | null): PrimaryMediaSource | null {
  if (!source) return null;
  const { mergedMaster: _merged, ...workerSource } = source as PrimaryMediaSource & { mergedMaster?: unknown };
  return workerSource;
}

function publicSource(source: PrimaryMediaSource | null): EditorSource['primarySource'] {
  if (!source) return null;
  const { filePath: _path, mergedMaster: _merged, ...reference } = source as PrimaryMediaSource & { mergedMaster?: unknown };
  return reference;
}

function publicSplit(split: SplitScreenConfig | null): ClipEditorSettings['splitScreen'] {
  if (!split) return null;
  const { syncOffsetSec: offset, loopSecondary: rawLoop, clips, ...settings } = split;
  const syncOffsetSec = split.layout === 'three_panel' ? undefined : normalizeSplitSyncOffset(offset);
  const loopSecondary = split.layout !== 'three_panel' && rawLoop === true ? true : undefined;
  return {
    ...settings,
    ...(syncOffsetSec !== undefined ? { syncOffsetSec } : {}),
    ...(loopSecondary ? { loopSecondary: true } : {}),
    clips: clips.map(({ filePath: _path, ...reference }) => reference),
  };
}

function publicPanelImages(
  panelImages?: ThreePanelImages | null,
): ClipEditorResponse['panelImages'] {
  if (!panelImages) return null;
  const strip = ({ filePath: _path, ...image }: ThreePanelImageSource) => image;
  const top = panelImages.top ? strip(panelImages.top) : undefined;
  const bottom = panelImages.bottom ? strip(panelImages.bottom) : undefined;
  if (!top && !bottom) return null;
  return { ...(top ? { top } : {}), ...(bottom ? { bottom } : {}) };
}

function publicRange(input?: ManualRange): EditorSnapshot['range'] {
  const panelImages = input?.panelImages;
  const strip = ({ filePath: _path, ...image }: ThreePanelImageSource) => image;
  const splitParts = input?.splitParts?.map((part): SplitPart => {
    if (part.kind !== 'banners' || !part.panelImages) return part;
    return {
      ...part,
      panelImages: {
        ...(part.panelImages.top ? { top: strip(part.panelImages.top) } : {}),
        ...(part.panelImages.bottom ? { bottom: strip(part.panelImages.bottom) } : {}),
      },
    };
  });
  return {
    ...(splitParts?.length ? { splitParts } : {}),
    ...(!splitParts?.length && input?.splitTimeline ? { splitTimeline: input.splitTimeline } : {}),
    ...(!splitParts?.length && !input?.splitTimeline && input?.resolvedSplitTimeline ? { resolvedSplitTimeline: input.resolvedSplitTimeline } : {}),
    ...(input?.primarySegments ? { primarySegments: input.primarySegments } : {}),
    ...(input?.captionCueEdits ? { captionCueEdits: input.captionCueEdits } : {}),
    ...(input?.motionSegments ? { motionSegments: input.motionSegments } : {}),
    ...(!splitParts?.length && panelImages ? { panelImages: {
      ...(panelImages.top ? { top: strip(panelImages.top) } : {}),
      ...(panelImages.bottom ? { bottom: strip(panelImages.bottom) } : {}),
    } } : {}),
  };
}

function pipeFileHandle(
  handle: FileHandle,
  res: Response,
  start?: number,
  end?: number,
): boolean {
  if (res.destroyed || res.writableEnded) return false;
  const stream = handle.createReadStream(
    start === undefined ? { autoClose: true } : { autoClose: true, start, end },
  );
  const cleanup = () => {
    if (!stream.destroyed) stream.destroy();
  };
  res.once('close', cleanup);
  res.once('error', cleanup);
  stream.once('close', () => {
    if (typeof res.removeListener === 'function') {
      res.removeListener('close', cleanup);
      res.removeListener('error', cleanup);
    }
  });
  stream.on('error', () => {
    if (!res.headersSent) res.status(404).end();
    else res.destroy();
  });
  stream.pipe(res);
  return true;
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

export function computeSecondaryCompositionBounds(
  clip: Pick<SplitScreenClipSource, 'startSec' | 'endSec'>,
  cacheStartSec: number,
): { localStartSec: number; localEndSec?: number; trimShift: number } {
  const clipOrigin = Math.max(0, clip.startSec ?? 0);
  const cacheOrigin = Math.max(0, cacheStartSec);
  const localStartSec = Math.max(0, Math.round((clipOrigin - cacheOrigin) * 1000) / 1000);
  const localEndSec =
    clip.endSec != null
      ? Math.max(localStartSec + 0.05, Math.round((clip.endSec - cacheOrigin) * 1000) / 1000)
      : undefined;
  const trimShift = Math.max(0, Math.round((cacheOrigin - clipOrigin) * 1000) / 1000);
  return { localStartSec, localEndSec, trimShift };
}

export function rebaseSplitTimelineForComposition(
  timeline: NonNullable<ManualRange['splitTimeline']>,
  trimShifts: ReadonlyMap<string, number>,
): NonNullable<ManualRange['splitTimeline']> {
  if (trimShifts.size === 0) return timeline;
  return timeline.map((seg) => {
    const shift = trimShifts.get(seg.clipId);
    if (!shift || shift <= 0) return seg;
    const nextStart = Math.max(0, Math.round(((seg.sourceStartSec ?? shift) - shift) * 1000) / 1000);
    return {
      ...seg,
      sourceStartSec: nextStart,
      ...(seg.sourceEndSec !== undefined
        ? { sourceEndSec: Math.max(nextStart + 0.05, Math.round((seg.sourceEndSec - shift) * 1000) / 1000) }
        : {}),
    };
  });
}

export function normalizeCompositionAnalysisOrigins(
  analysis: EditorCompositionAnalysis | undefined,
  trimShifts?: ReadonlyMap<string, number>,
): EditorCompositionAnalysis | undefined {
  if (!analysis || !trimShifts || trimShifts.size === 0 || !analysis.splitTimeline?.length) {
    return analysis;
  }
  return {
    ...analysis,
    splitTimeline: analysis.splitTimeline.map((seg) => {
      const shift = trimShifts.get(seg.clipId);
      if (!shift || shift <= 0) return seg;
      return {
        ...seg,
        sourceStartSec: Math.round(((seg.sourceStartSec ?? 0) + shift) * 1000) / 1000,
        ...(seg.sourceEndSec !== undefined
          ? { sourceEndSec: Math.round((seg.sourceEndSec + shift) * 1000) / 1000 }
          : {}),
      };
    }),
  };
}

export function secondaryPrepRange(
  settings: Pick<ClipEditorSettings, 'start' | 'end' | 'primarySegments'> & { splitScreen?: { syncOffsetSec?: number } | null },
  clip: Pick<SplitScreenClipSource, 'id' | 'startSec' | 'endSec'>,
  timeline: ManualRange['splitTimeline'],
  splitParts?: ManualRange['splitParts'],
) {
  const origin = clip.startSec ?? 0;
  let margin = Math.abs(settings.splitScreen?.syncOffsetSec ?? 0) + 15;
  let maxSourceEnd = 0;
  if (splitParts?.length) {
    for (const part of splitParts) {
      if (part.kind !== 'broll') continue;
      let touchesClip = false;
      for (const cut of part.splitTimeline) {
        if (cut.clipId !== clip.id) continue;
        touchesClip = true;
        maxSourceEnd = Math.max(maxSourceEnd, cut.sourceEndSec ?? (cut.sourceStartSec ?? 0) + cut.atEnd - cut.atStart);
      }
      if (touchesClip) {
        margin = Math.max(margin, Math.abs(part.syncOffsetSec ?? 0) + 15);
      }
    }
  } else {
    maxSourceEnd = (timeline ?? []).reduce((latest, cut) => cut.clipId === clip.id
      ? Math.max(latest, cut.sourceEndSec ?? (cut.sourceStartSec ?? 0) + cut.atEnd - cut.atStart)
      : latest, 0);
  }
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

type SourcePrepPlan =
  | { kind: 'window'; start: number; end: number; rangeKey: string }
  | { kind: 'segments'; segments: MediaCutSegment[]; start: number; end: number; rangeKey: string };

function resolveSourcePrepPlan(
  settings: ClipEditorSettings,
  sourceRange?: { start: number; end: number },
  sourceSegments?: MediaCutSegment[],
): SourcePrepPlan {
  if (sourceRange && sourceSegments) {
    throw new BadRequestException('sourceSegments tidak dapat digabung dengan sourceStart dan sourceEnd.');
  }
  if (sourceSegments) {
    const normalized = normalizeEditorSourceSegments(sourceSegments);
    if (!normalized || normalized.length < 2) {
      throw new BadRequestException('Rentang segmen pratinjau sumber tidak valid.');
    }
    return {
      kind: 'segments',
      segments: normalized,
      start: normalized[0].startSec,
      end: normalized[normalized.length - 1].endSec,
      rangeKey: formatEditorSegmentsRangeKey(normalized),
    };
  }
  if (sourceRange) {
    const { start, end } = resolveSourcePrepRange(settings, sourceRange);
    return { kind: 'window', start, end, rangeKey: formatEditorRangeKey(start, end) };
  }
  const cuts = editorEffectiveCuts(settings.start, settings.end, settings.primarySegments);
  const clusters = clusterEditorSourceSegments(cuts);
  if (clusters.length >= 2) {
    const normalized = normalizeEditorSourceSegments(clusters);
    if (normalized && normalized.length >= 2) {
      return {
        kind: 'segments',
        segments: normalized,
        start: normalized[0].startSec,
        end: normalized[normalized.length - 1].endSec,
        rangeKey: formatEditorSegmentsRangeKey(normalized),
      };
    }
  }
  const { start, end } = resolveSourcePrepRange(settings);
  return { kind: 'window', start, end, rangeKey: formatEditorRangeKey(start, end) };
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
