import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { execFile } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  chmod,
  lstat,
  open,
  readdir,
  rename,
  rm,
  unlink,
} from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { Response } from 'express';
import {
  EDITOR_FILMSTRIP_CELLS_PER_PAGE,
  EDITOR_FILMSTRIP_MAX_PAGE_BYTES,
  EDITOR_FILMSTRIP_SHEET_HEIGHT,
  EDITOR_FILMSTRIP_SHEET_WIDTH,
  EDITOR_FILMSTRIP_SOURCE_KEY_REGEX,
  type ClipEditorResponse,
  type ClipEditorSettings,
  type EditorFilmstripSource,
  type EditorFilmstripSources,
  type EditorFilmstripTier,
  type EditorSourceSegmentMap,
  type ManualRange,
  type MediaCutSegment,
  type PrimaryMediaSource,
  type SplitScreenClipSource,
} from '@clipper/shared';
import { AppConfig } from '../config/app-config.service';
import {
  ensureMediaDirectory,
  probeMedia,
  resolveExistingMediaFile,
} from '../media/media-helpers';
import { MediaResolverService } from '../media/media-resolver.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  ClipEditorSourceService,
  workspaceScopeId,
} from './clip-editor-source.service';
import { isMergedMasterSource, verifyMergedMasterFile } from './clip-path';

const execFileAsync = promisify(execFile);

const FILMSTRIP_BUCKET = '.editor-filmstrip';
const FILMSTRIP_VERSION = 'v1';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX_PAGES = 512;
const CACHE_MAX_BYTES = 128 * 1024 * 1024;
const PRUNE_INTERVAL_MS = 60 * 1000;
const BINDING_CAP = 1024;
const FAILURE_TTL_MS = 15 * 1000;
const FFMPEG_TIMEOUT_MS = 12 * 1000;
const MAX_ACTIVE_GLOBAL = 2;
const MAX_ACTIVE_PER_OWNER = 1;
const MAX_PENDING_PER_OWNER = 8;
const MAX_PENDING_GLOBAL = 32;
const VIDEO_DEMUXERS = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm';
const OPEN_NOFOLLOW_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

type FilmstripBinding = {
  sourceKey: string;
  userId: string;
  workspaceId: string | null;
  workspaceScope: string;
  clipId: string;
  slot: string;
  secondaryClipId?: string;
  sourceIdentity: string;
  relativePath: string;
  originSec: number;
  durationSec: number;
  segmentMap?: EditorSourceSegmentMap[];
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  updatedAt: number;
};

type QueuedExtraction = {
  pageKey: string;
  binding: FilmstripBinding;
  tier: EditorFilmstripTier;
  page: number;
  validCount: number;
};

@Injectable()
export class ClipEditorFilmstripService {
  private readonly logger = new Logger(ClipEditorFilmstripService.name);
  // shortcut: per-process HMAC secret and in-memory bindings/queue assume single-instance Cloud API; needs sticky sessions or Redis if horizontally scaled.
  private readonly secret = randomBytes(32);
  private readonly bindings = new Map<string, FilmstripBinding>();
  private readonly slotBindings = new Map<string, string>();
  private readonly inFlight = new Set<string>();
  private readonly pendingQueue: QueuedExtraction[] = [];
  private readonly pendingKeys = new Set<string>();
  private readonly activeByOwner = new Map<string, number>();
  private readonly failures = new Map<string, number>();
  private activeGlobal = 0;
  private lastPruneAt = 0;

  constructor(
    private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly media: MediaResolverService,
    private readonly editorSource: ClipEditorSourceService,
  ) {}

  async resolveForEditorGet(params: {
    clipId: string;
    jobId?: string;
    userId: string;
    workspaceId: string | null;
    source: { url: string; primarySource: PrimaryMediaSource | null };
    settings: ClipEditorSettings;
    prepRange: { start: number; end: number };
    prepSegments?: readonly MediaCutSegment[];
    sourcePrepStatus?: string | null;
    secondarySources?: ClipEditorResponse['secondarySources'];
    secondaryPrepRangeFor: (clip: SplitScreenClipSource) => { start: number; end: number };
  }): Promise<EditorFilmstripSources | undefined> {
    const {
      clipId,
      jobId,
      userId,
      workspaceId,
      source,
      settings,
      prepRange,
      prepSegments,
      sourcePrepStatus,
      secondarySources,
      secondaryPrepRangeFor,
    } = params;
    this.pruneBindings();
    const out: EditorFilmstripSources = {};

    const primaryDescriptor = await this.resolvePrimaryDescriptor(
      clipId,
      jobId,
      userId,
      workspaceId,
      source,
      prepRange,
      prepSegments,
      sourcePrepStatus,
    );
    if (primaryDescriptor) {
      out.primary = primaryDescriptor;
    }

    const split = settings.splitScreen;
    const secVideos =
      split?.enabled && split.layout !== 'three_panel'
        ? split.clips.filter((c) => c.mediaType !== 'image')
        : [];
    if (secVideos.length > 0) {
      const secOut: Record<string, EditorFilmstripSource> = {};
      for (const sec of secVideos) {
        const secState = secondarySources?.[sec.id];
        const desc = await this.resolveSecondaryDescriptor(
          clipId,
          userId,
          workspaceId,
          sec,
          secondaryPrepRangeFor(sec),
          secState?.prep?.status ?? null,
        );
        if (desc) {
          secOut[sec.id] = desc;
        }
      }
      if (Object.keys(secOut).length > 0) {
        out.secondary = secOut;
      }
    }

    if (!out.primary && !out.secondary) return undefined;
    return out;
  }

  private async resolvePrimaryDescriptor(
    clipId: string,
    jobId: string | undefined,
    userId: string,
    workspaceId: string | null,
    source: { url: string; primarySource: PrimaryMediaSource | null },
    prepRange: { start: number; end: number },
    prepSegments?: readonly MediaCutSegment[],
    prepStatus?: string | null,
  ): Promise<EditorFilmstripSource | null> {
    const slot = 'primary';
    const primary = source.primarySource;
    if (isMergedMasterSource(primary)) {
      if (!jobId) return null;
      const verified = await verifyMergedMasterFile(this.config.clipsDir, jobId);
      if (!verified) return null;
      const st = await lstat(verified.absolutePath).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0) return null;
      let durationSec = primary.durationSec;
      if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec <= 0) {
        const probed = await probeMedia(verified.absolutePath).catch(() => null);
        durationSec = probed?.durationSec;
      }
      if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec <= 0) {
        return null;
      }
      return this.registerBinding({
        userId,
        workspaceId,
        clipId,
        slot,
        sourceIdentity: `local:${verified.relativePath}`,
        relativePath: verified.relativePath,
        originSec: 0,
        durationSec,
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
    }
    if (primary && primary.kind !== 'url') {
      if (primary.clipId === clipId) return null;
      const local = await this.inspectOwnedLocalVideo(userId, source.url, primary);
      if (!local) return null;
      return this.registerBinding({
        userId,
        workspaceId,
        clipId,
        slot,
        sourceIdentity: `local:${local.relativePath}`,
        relativePath: local.relativePath,
        originSec: 0,
        durationSec: local.durationSec,
        dev: local.dev,
        ino: local.ino,
        size: local.size,
        mtimeMs: local.mtimeMs,
      });
    }

    if (source.url) {
      const primaryIdentity = `url:${source.url}`;
      const cached = prepSegments && prepSegments.length >= 2 && this.editorSource.findCoveringCachedSourceForCuts
        ? await this.editorSource.findCoveringCachedSourceForCuts(userId, source.url, prepSegments)
        : await this.editorSource.findCoveringCachedSource?.(
            userId,
            source.url,
            prepRange.start,
            prepRange.end,
          );
      if (cached) {
        const proxySegments = 'proxySegments' in cached && Array.isArray(cached.proxySegments)
          ? cached.proxySegments
          : undefined;
        return this.registerBinding({
          userId,
          workspaceId,
          clipId,
          slot,
          sourceIdentity: primaryIdentity,
          relativePath: cached.relativePath,
          originSec: proxySegments ? 0 : cached.startSec,
          durationSec: cached.durationSec,
          ...(proxySegments ? { segmentMap: proxySegments } : {}),
          dev: cached.dev,
          ino: cached.ino,
          size: cached.size,
          mtimeMs: cached.mtimeMs,
        });
      }
      if (prepStatus === 'preparing') {
        const retained = await this.retainPreviousSlotBinding(userId, workspaceId, clipId, slot, primaryIdentity);
        if (retained) return retained;
      }
    }
    return null;
  }

  private async resolveSecondaryDescriptor(
    clipId: string,
    userId: string,
    workspaceId: string | null,
    sec: SplitScreenClipSource,
    prepRange: { start: number; end: number },
    prepStatus?: string | null,
  ): Promise<EditorFilmstripSource | null> {
    const slot = `secondary:${sec.id}`;
    if (sec.kind !== 'url') {
      if (sec.clipId === clipId) return null;
      const local = await this.inspectOwnedLocalVideo(userId, '', sec);
      if (!local) return null;
      return this.registerBinding({
        userId,
        workspaceId,
        clipId,
        slot,
        secondaryClipId: sec.id,
        sourceIdentity: `local:${local.relativePath}`,
        relativePath: local.relativePath,
        originSec: 0,
        durationSec: local.durationSec,
        dev: local.dev,
        ino: local.ino,
        size: local.size,
        mtimeMs: local.mtimeMs,
      });
    }

    if (sec.url) {
      const secIdentity = `url:${sec.url}`;
      const cached = await this.editorSource.findCoveringCachedSource?.(
        userId,
        sec.url,
        prepRange.start,
        prepRange.end,
        sec.id,
      );
      if (cached) {
        return this.registerBinding({
          userId,
          workspaceId,
          clipId,
          slot,
          secondaryClipId: sec.id,
          sourceIdentity: secIdentity,
          relativePath: cached.relativePath,
          originSec: cached.startSec,
          durationSec: cached.durationSec,
          dev: cached.dev,
          ino: cached.ino,
          size: cached.size,
          mtimeMs: cached.mtimeMs,
        });
      }
      if (prepStatus === 'preparing') {
        const retained = await this.retainPreviousSlotBinding(userId, workspaceId, clipId, slot, secIdentity);
        if (retained) return retained;
      }
    }
    return null;
  }

  private async inspectOwnedLocalVideo(
    userId: string,
    fallbackUrl: string,
    ref: PrimaryMediaSource,
  ): Promise<{
    relativePath: string;
    durationSec: number;
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
  } | null> {
    try {
      const { primarySource } = await this.media.resolvePrimarySource(userId, fallbackUrl, ref);
      const filePath = primarySource?.filePath;
      if (!filePath) return null;
      const ext = path.extname(filePath).toLowerCase();
      if (!['.mp4', '.m4v', '.webm', '.mov'].includes(ext)) return null;
      const absolute = await resolveExistingMediaFile(this.config.clipsDir, filePath);
      if (!absolute) return null;
      const st = await lstat(absolute).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0) return null;
      let durationSec = primarySource.durationSec;
      if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec <= 0) {
        const probed = await probeMedia(absolute).catch(() => null);
        durationSec = probed?.durationSec;
      }
      if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec <= 0) {
        return null;
      }
      return {
        relativePath: filePath,
        durationSec,
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
      };
    } catch {
      return null;
    }
  }

  private registerBinding(input: {
    userId: string;
    workspaceId: string | null;
    clipId: string;
    slot: string;
    secondaryClipId?: string;
    sourceIdentity: string;
    relativePath: string;
    originSec: number;
    durationSec: number;
    segmentMap?: EditorSourceSegmentMap[];
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
  }): EditorFilmstripSource {
    const workspaceScope = workspaceScopeId(input.userId);
    const generation = `${input.dev}:${input.ino}:${input.size}:${Math.trunc(input.mtimeMs)}`;
    const sourceKey = createHmac('sha256', this.secret)
      .update('filmstrip-v1\0')
      .update(input.userId)
      .update('\0')
      .update(workspaceScope)
      .update('\0')
      .update(input.clipId)
      .update('\0')
      .update(input.slot)
      .update('\0')
      .update(input.sourceIdentity)
      .update('\0')
      .update(input.relativePath)
      .update('\0')
      .update(generation)
      .digest('hex');

    const binding: FilmstripBinding = {
      sourceKey,
      userId: input.userId,
      workspaceId: input.workspaceId,
      workspaceScope,
      clipId: input.clipId,
      slot: input.slot,
      ...(input.secondaryClipId ? { secondaryClipId: input.secondaryClipId } : {}),
      sourceIdentity: input.sourceIdentity,
      relativePath: input.relativePath,
      originSec: input.originSec,
      durationSec: input.durationSec,
      ...(input.segmentMap ? { segmentMap: input.segmentMap } : {}),
      dev: input.dev,
      ino: input.ino,
      size: input.size,
      mtimeMs: input.mtimeMs,
      updatedAt: Date.now(),
    };
    this.bindings.set(sourceKey, binding);
    this.slotBindings.set(slotMapKey(input.userId, input.clipId, input.slot), sourceKey);
    return toDescriptor(binding);
  }

  private async retainPreviousSlotBinding(
    userId: string,
    workspaceId: string | null,
    clipId: string,
    slot: string,
    sourceIdentity: string,
  ): Promise<EditorFilmstripSource | null> {
    const prevKey = this.slotBindings.get(slotMapKey(userId, clipId, slot));
    if (!prevKey) return null;
    const binding = this.bindings.get(prevKey);
    if (
      !binding ||
      binding.userId !== userId ||
      binding.clipId !== clipId ||
      binding.workspaceId !== workspaceId ||
      binding.sourceIdentity !== sourceIdentity
    ) {
      return null;
    }
    const verified = await this.verifyFileGeneration(binding);
    if (!verified) {
      this.bindings.delete(prevKey);
      return null;
    }
    binding.updatedAt = Date.now();
    return toDescriptor(binding);
  }

  async servePage(
    clipId: string,
    sourceKey: string,
    rawTier: string,
    rawPage: string,
    userId: string,
    ifNoneMatch: string | undefined,
    res: Response,
    slotAllowedCheck?: (slot: string, secondaryClipId?: string) => boolean,
  ): Promise<void> {
    if (!userId.trim() || !EDITOR_FILMSTRIP_SOURCE_KEY_REGEX.test(sourceKey)) {
      throw new NotFoundException();
    }
    const tier = parseTier(rawTier);
    const page = parsePage(rawPage);
    if (tier === null || page === null) {
      throw new NotFoundException();
    }
    const binding = this.bindings.get(sourceKey);
    if (
      !binding ||
      binding.userId !== userId ||
      binding.clipId !== clipId ||
      Date.now() - binding.updatedAt > CACHE_TTL_MS
    ) {
      throw new NotFoundException();
    }

    const clip = await this.prisma.clip.findFirst({
      where: { id: clipId, deletedAt: null, job: { userId } },
      select: {
        id: true,
        workspaceId: true,
        editorSettings: true,
        job: { select: { workspaceId: true, splitScreen: true } },
      },
    });
    if (!clip) {
      this.bindings.delete(sourceKey);
      throw new NotFoundException();
    }
    const currentWorkspace = clip.workspaceId ?? clip.job.workspaceId ?? null;
    if (currentWorkspace !== binding.workspaceId) {
      this.bindings.delete(sourceKey);
      throw new NotFoundException();
    }
    if (binding.secondaryClipId) {
      const allowedByPending = slotAllowedCheck?.(binding.slot, binding.secondaryClipId) ?? false;
      const allowedBySaved = savedSplitContainsClip(clip.editorSettings, clip.job.splitScreen, binding.secondaryClipId);
      if (!allowedByPending && !allowedBySaved) {
        this.bindings.delete(sourceKey);
        throw new NotFoundException();
      }
    }

    const absoluteInput = await this.verifyFileGeneration(binding);
    if (!absoluteInput) {
      this.bindings.delete(sourceKey);
      throw new NotFoundException();
    }

    const totalCells = Math.max(1, Math.ceil(binding.durationSec * tier - 1e-6));
    const pageCount = Math.max(1, Math.ceil(totalCells / EDITOR_FILMSTRIP_CELLS_PER_PAGE));
    if (page >= pageCount) {
      throw new NotFoundException();
    }
    const validCount = Math.min(
      EDITOR_FILMSTRIP_CELLS_PER_PAGE,
      totalCells - page * EDITOR_FILMSTRIP_CELLS_PER_PAGE,
    );
    const etag = `"${sourceKey.slice(0, 24)}-${tier}-${page}"`;
    const cachedBytes = await this.readCachedPage(sourceKey, tier, page);
    if (cachedBytes) {
      binding.updatedAt = Date.now();
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader('ETag', etag);
      if (matchesIfNoneMatch(ifNoneMatch, etag)) {
        res.status(304).end();
        return;
      }
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Content-Length', cachedBytes.length);
      res.status(200).end(cachedBytes);
      return;
    }

    const pageKey = `${sourceKey}:${tier}:${page}`;
    const failedAt = this.failures.get(pageKey);
    if (failedAt !== undefined) {
      if (Date.now() - failedAt < FAILURE_TTL_MS) {
        throw new ServiceUnavailableException({
          statusCode: 503,
          code: 'filmstrip_failed',
          message: 'Filmstrip sprite extraction failed.',
        });
      }
      this.failures.delete(pageKey);
    }

    if (this.inFlight.has(pageKey) || !this.tryAcquireSlot(userId)) {
      this.enqueueBackground({ pageKey, binding, tier, page, validCount });
      res.setHeader('Retry-After', '1');
      res.setHeader('Cache-Control', 'no-store');
      res.status(202).json({ status: 'preparing' });
      return;
    }

    this.inFlight.add(pageKey);
    try {
      const bytes = await this.extractAndPublishPage(binding, absoluteInput, tier, page, validCount);
      this.failures.delete(pageKey);
      binding.updatedAt = Date.now();
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader('ETag', etag);
      if (matchesIfNoneMatch(ifNoneMatch, etag)) {
        res.status(304).end();
        return;
      }
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Content-Length', bytes.length);
      res.status(200).end(bytes);
    } catch (error) {
      this.failures.set(pageKey, Date.now());
      this.logger.warn(`Filmstrip ${pageKey} failed: ${String(error)}`);
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'filmstrip_failed',
        message: 'Filmstrip sprite extraction failed.',
      });
    } finally {
      this.inFlight.delete(pageKey);
      this.releaseSlot(userId);
      this.drainPendingQueue();
    }
  }

  private tryAcquireSlot(userId: string): boolean {
    const ownerActive = this.activeByOwner.get(userId) ?? 0;
    if (this.activeGlobal >= MAX_ACTIVE_GLOBAL || ownerActive >= MAX_ACTIVE_PER_OWNER) {
      return false;
    }
    this.activeGlobal += 1;
    this.activeByOwner.set(userId, ownerActive + 1);
    return true;
  }

  private releaseSlot(userId: string): void {
    this.activeGlobal = Math.max(0, this.activeGlobal - 1);
    const next = (this.activeByOwner.get(userId) ?? 1) - 1;
    if (next <= 0) this.activeByOwner.delete(userId);
    else this.activeByOwner.set(userId, next);
  }

  private enqueueBackground(task: QueuedExtraction): void {
    if (this.inFlight.has(task.pageKey) || this.pendingKeys.has(task.pageKey)) return;
    if (this.pendingQueue.length >= MAX_PENDING_GLOBAL) return;
    const ownerQueued = this.pendingQueue.filter((item) => item.binding.userId === task.binding.userId).length;
    if (ownerQueued >= MAX_PENDING_PER_OWNER) return;
    this.pendingKeys.add(task.pageKey);
    this.pendingQueue.push(task);
  }

  private drainPendingQueue(): void {
    for (let i = 0; i < this.pendingQueue.length; i++) {
      if (this.activeGlobal >= MAX_ACTIVE_GLOBAL) break;
      const item = this.pendingQueue[i];
      if (this.inFlight.has(item.pageKey)) {
        this.pendingKeys.delete(item.pageKey);
        this.pendingQueue.splice(i, 1);
        i -= 1;
        continue;
      }
      if (!this.tryAcquireSlot(item.binding.userId)) continue;
      this.pendingKeys.delete(item.pageKey);
      this.pendingQueue.splice(i, 1);
      i -= 1;
      this.inFlight.add(item.pageKey);
      void this.runBackgroundTask(item);
    }
  }

  private async runBackgroundTask(item: QueuedExtraction): Promise<void> {
    try {
      const absolute = await this.verifyFileGeneration(item.binding);
      if (!absolute) return;
      await this.extractAndPublishPage(item.binding, absolute, item.tier, item.page, item.validCount);
      this.failures.delete(item.pageKey);
    } catch (error) {
      this.failures.set(item.pageKey, Date.now());
      this.logger.warn(`Background filmstrip ${item.pageKey} failed: ${String(error)}`);
    } finally {
      this.inFlight.delete(item.pageKey);
      this.releaseSlot(item.binding.userId);
      this.drainPendingQueue();
    }
  }

  private async verifyFileGeneration(binding: FilmstripBinding): Promise<string | null> {
    const absolute = await resolveExistingMediaFile(this.config.clipsDir, binding.relativePath);
    if (!absolute) return null;
    const st = await lstat(absolute).catch(() => null);
    if (
      !st ||
      st.isSymbolicLink() ||
      !st.isFile() ||
      st.size <= 0 ||
      st.dev !== binding.dev ||
      st.ino !== binding.ino ||
      st.size !== binding.size ||
      Math.trunc(st.mtimeMs) !== Math.trunc(binding.mtimeMs)
    ) {
      return null;
    }
    return absolute;
  }

  private async readCachedPage(
    sourceKey: string,
    tier: EditorFilmstripTier,
    page: number,
  ): Promise<Buffer | null> {
    const root = await this.resolveFilmstripRoot(false);
    if (!root) return null;
    const dir = path.join(root, sourceKey);
    const dirStat = await lstat(dir).catch(() => null);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    const filePath = path.join(dir, `${tier}-${page}.jpg`);
    const before = await lstat(filePath).catch(() => null);
    if (!before || before.isSymbolicLink() || !before.isFile()) return null;
    const handle = await open(filePath, OPEN_NOFOLLOW_FLAGS).catch(() => null);
    if (!handle) return null;
    try {
      const fstat = await handle.stat();
      if (
        !fstat.isFile() ||
        fstat.dev !== before.dev ||
        fstat.ino !== before.ino ||
        fstat.size <= 0 ||
        fstat.size > EDITOR_FILMSTRIP_MAX_PAGE_BYTES ||
        Date.now() - fstat.mtimeMs > CACHE_TTL_MS
      ) {
        return null;
      }
      const bytes = await handle.readFile();
      const dims = readJpegDimensions(bytes);
      if (!dims || dims.width !== EDITOR_FILMSTRIP_SHEET_WIDTH || dims.height !== EDITOR_FILMSTRIP_SHEET_HEIGHT) {
        return null;
      }
      return bytes;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private async extractAndPublishPage(
    binding: FilmstripBinding,
    absoluteInput: string,
    tier: EditorFilmstripTier,
    page: number,
    validCount: number,
  ): Promise<Buffer> {
    const existing = await this.readCachedPage(binding.sourceKey, tier, page);
    if (existing) return existing;

    const sourceDir = await ensureMediaDirectory(
      this.config.clipsDir,
      0o700,
      FILMSTRIP_BUCKET,
      FILMSTRIP_VERSION,
      binding.sourceKey,
    );
    const tmpPath = path.join(sourceDir, `.tmp-${tier}-${page}-${randomUUID()}.jpg`);
    const finalPath = path.join(sourceDir, `${tier}-${page}.jpg`);
    const seekSec = (page * EDITOR_FILMSTRIP_CELLS_PER_PAGE) / tier;
    const spanSec = Math.max(1 / tier, validCount / tier) + 1 / 30 + 0.25;
    const vf = [
      'setpts=PTS-STARTPTS',
      'tpad=stop_mode=clone:stop_duration=1',
      `fps=${tier}:start_time=0:round=near`,
      `trim=end_frame=${validCount}`,
      'scale=96:54:force_original_aspect_ratio=decrease',
      'pad=96:54:(ow-iw)/2:(oh-ih)/2:black',
      'setsar=1',
      'tile=8x3:nb_frames=24:color=black',
    ].join(',');

    try {
      await execFileAsync(
        'ffmpeg',
        [
          '-nostdin',
          '-v',
          'error',
          '-xerror',
          '-threads',
          '1',
          '-protocol_whitelist',
          'file,fd,pipe',
          '-format_whitelist',
          VIDEO_DEMUXERS,
          '-ss',
          seekSec.toFixed(6),
          '-t',
          spanSec.toFixed(6),
          '-i',
          absoluteInput,
          '-an',
          '-sn',
          '-dn',
          '-vf',
          vf,
          '-frames:v',
          '1',
          '-q:v',
          '5',
          '-f',
          'image2',
          tmpPath,
        ],
        { timeout: FFMPEG_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 },
      );

      const handle = await open(tmpPath, OPEN_NOFOLLOW_FLAGS);
      let bytes: Buffer;
      try {
        const st = await handle.stat();
        if (!st.isFile() || st.size <= 0 || st.size > EDITOR_FILMSTRIP_MAX_PAGE_BYTES) {
          throw new Error('filmstrip output size invalid');
        }
        bytes = await handle.readFile();
      } finally {
        await handle.close();
      }
      const dims = readJpegDimensions(bytes);
      if (!dims || dims.width !== EDITOR_FILMSTRIP_SHEET_WIDTH || dims.height !== EDITOR_FILMSTRIP_SHEET_HEIGHT) {
        throw new Error('filmstrip dimensions invalid');
      }
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, finalPath);
      void this.maybePruneDiskCache();
      return bytes;
    } finally {
      await unlink(tmpPath).catch(() => undefined);
    }
  }

  private async resolveFilmstripRoot(create: boolean): Promise<string | null> {
    if (create) {
      return ensureMediaDirectory(this.config.clipsDir, 0o700, FILMSTRIP_BUCKET, FILMSTRIP_VERSION).catch(
        () => null,
      );
    }
    try {
      const root = await ensureMediaDirectory(this.config.clipsDir, 0o700, FILMSTRIP_BUCKET, FILMSTRIP_VERSION);
      return root;
    } catch {
      return null;
    }
  }

  private async maybePruneDiskCache(): Promise<void> {
    const now = Date.now();
    if (now - this.lastPruneAt < PRUNE_INTERVAL_MS) return;
    this.lastPruneAt = now;
    const root = await this.resolveFilmstripRoot(false);
    if (!root) return;
    const dirs = await readdir(root).catch(() => []);
    const files: Array<{ filePath: string; size: number; mtimeMs: number }> = [];
    let totalBytes = 0;

    for (const dirName of dirs) {
      if (!EDITOR_FILMSTRIP_SOURCE_KEY_REGEX.test(dirName)) continue;
      const dirPath = path.join(root, dirName);
      const dirStat = await lstat(dirPath).catch(() => null);
      if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      const entries = await readdir(dirPath).catch(() => []);
      let keptInDir = 0;
      for (const entry of entries) {
        const entryPath = path.join(dirPath, entry);
        const st = await lstat(entryPath).catch(() => null);
        if (!st || st.isSymbolicLink() || !st.isFile()) continue;
        if (entry.startsWith('.tmp-') && now - st.mtimeMs > 60_000) {
          await unlink(entryPath).catch(() => undefined);
          continue;
        }
        if (!/^[124]-\d+\.jpg$/.test(entry)) continue;
        if (now - st.mtimeMs > CACHE_TTL_MS || st.size > EDITOR_FILMSTRIP_MAX_PAGE_BYTES) {
          await unlink(entryPath).catch(() => undefined);
          continue;
        }
        keptInDir += 1;
        totalBytes += st.size;
        files.push({ filePath: entryPath, size: st.size, mtimeMs: st.mtimeMs });
      }
      if (keptInDir === 0 && now - dirStat.mtimeMs > 60_000) {
        await rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    if (files.length <= CACHE_MAX_PAGES && totalBytes <= CACHE_MAX_BYTES) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    while (files.length > 0 && (files.length > CACHE_MAX_PAGES || totalBytes > CACHE_MAX_BYTES)) {
      const oldest = files.shift()!;
      totalBytes -= oldest.size;
      await unlink(oldest.filePath).catch(() => undefined);
    }
  }

  private pruneBindings(): void {
    const now = Date.now();
    for (const [key, binding] of this.bindings) {
      if (now - binding.updatedAt > CACHE_TTL_MS) {
        this.bindings.delete(key);
      }
    }
    while (this.bindings.size > BINDING_CAP) {
      const first = this.bindings.keys().next().value;
      if (!first) break;
      this.bindings.delete(first);
    }
  }
}

function slotMapKey(userId: string, clipId: string, slot: string): string {
  return `${userId}:${clipId}:${slot}`;
}

function toDescriptor(binding: FilmstripBinding): EditorFilmstripSource {
  return {
    sourceKey: binding.sourceKey,
    originSec: binding.originSec,
    durationSec: binding.durationSec,
    url: `/api/clips/${encodeURIComponent(binding.clipId)}/editor/filmstrip/${binding.sourceKey}`,
    ...(binding.segmentMap ? { segmentMap: binding.segmentMap } : {}),
  };
}

function parseTier(raw: string): EditorFilmstripTier | null {
  if (raw === '1') return 1;
  if (raw === '2') return 2;
  if (raw === '4') return 4;
  return null;
}

function parsePage(raw: string): number | null {
  if (!/^(?:0|[1-9]\d{0,5})$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  return trimmed
    .split(',')
    .map((part) => part.trim().replace(/^W\//i, ''))
    .includes(etag.replace(/^W\//i, ''));
}

function savedSplitContainsClip(
  editorSettings: unknown,
  jobSplitScreen: unknown,
  secondaryClipId: string,
): boolean {
  const fromEditor = (
    editorSettings as {
      settings?: { splitScreen?: { enabled?: boolean; clips?: Array<{ id?: string }> } | null };
      range?: { splitTimeline?: ManualRange['splitTimeline'] };
    } | null
  )?.settings?.splitScreen;
  if (fromEditor?.enabled && Array.isArray(fromEditor.clips)) {
    if (fromEditor.clips.some((c) => c?.id === secondaryClipId)) return true;
  }
  const fromJob = jobSplitScreen as { enabled?: boolean; clips?: Array<{ id?: string }> } | null;
  if (fromJob?.enabled && Array.isArray(fromJob.clips)) {
    if (fromJob.clips.some((c) => c?.id === secondaryClipId)) return true;
  }
  return false;
}

export function readJpegDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 1 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) return null;
    const marker = buf[offset];
    offset += 1;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) return null;
    if (offset + 2 > buf.length) return null;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) return null;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (segLen < 7) return null;
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += segLen;
  }
  return null;
}
