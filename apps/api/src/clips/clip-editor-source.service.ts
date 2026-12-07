import { InjectQueue } from '@nestjs/bullmq';
import { YtdlpCookiesService } from '../ytdlp-cookies/ytdlp-cookies.service';
import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationShutdown,
  OnModuleInit,
  ServiceUnavailableException,
  Optional,
} from '@nestjs/common';
import type {
  ClipEditorSourcePrep,
  EditorSourceJobData,
  EditorSourceJobResult,
} from '@clipper/shared';
import type { Job, Queue, QueueEvents } from 'bullmq';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import type { Response } from 'express';
import { AppConfig } from '../config/app-config.service';
import { CAPTION_QUEUE_NAME, setCancelFlag } from '../queue/queue.constants';
import { parseRange } from './clips.service';
import { resolveClipPath } from './clip-path';
import { CAPTION_QUEUE_EVENTS } from './clip-captions.service';
import { ensureMediaDirectory, resolveExistingMediaFile } from '../media/media-helpers';

const EDITOR_SOURCE_BUCKET = '.editor-source';
const CACHE_DIR = 'cache';
const STAGING_DIR = 'staging';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_CAP = 64;
const CACHE_PRUNE_INTERVAL_MS = 60 * 1000;
const PUBLISH_TEMP_TTL_MS = 60 * 60 * 1000;
const STATE_TTL_MS = 60 * 60 * 1000;
const STATE_CAP = 200;
const MAX_CONCURRENT = 6;
const MAX_CONCURRENT_PER_USER = 3;
export const MAX_SECONDARY_EDITOR_SPAN_SEC = 600;
const BOUNDED_SPAN_ROUNDING_TOLERANCE_SEC = 0.002;
const BOUNDED_DURATION_TOLERANCE_SEC = 1.5;
const PREP_FAIL = 'Video sumber asli tidak dapat disiapkan. Coba lagi.';
const WORKER_WAIT_MS = 8 * 60 * 1000;
const JOB_SETTLE_MS = 2 * 60 * 1000;
const JOB_ORPHAN_WATCH_MS = 2 * 60 * 1000;
const JOB_SETTLE_POLL_MS = 500;
const JOB_SETTLE_STATES = new Set(['completed', 'failed']);
const FINGERPRINT_RE = /^[a-f0-9]{32}$/;

type PrepState = {
  clipId: string;
  userId: string;
  fingerprint: string;
  rangeKey: string;
  status: ClipEditorSourcePrep['status'];
  error?: string;
  filePath?: string;
  url?: string;
  boundedSpan?: boolean;
  updatedAt: number;
};

type CacheMeta = {
  workspaceScope?: string;
  url: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  reachedEof: boolean;
};

type StreamPathBuilder = (fingerprint: string) => string;

type Waiter = Pick<PrepState, 'clipId' | 'userId' | 'rangeKey' | 'fingerprint'> & {
  boundedSpan: boolean;
};

type FingerprintFlight = {
  workspaceScope: string;
  userId: string;
  url: string;
  startSec: number;
  endSec: number;
  boundedSpan: boolean;
  runId: string;
  job?: Job<EditorSourceJobData>;
  waiters: Map<string, Waiter>;
  controller: AbortController;
};

@Injectable()
export class ClipEditorSourceService implements OnApplicationShutdown, OnModuleInit {
  private readonly logger = new Logger(ClipEditorSourceService.name);
  private readonly states = new Map<string, PrepState>();
  private readonly flights = new Map<string, FingerprintFlight>();
  private readonly slots = new Map<string, FingerprintFlight>();
  private readonly cacheIndex = new Map<string, CacheMeta>();
  private cacheRootMtimeMs: number | null = null;
  private lastPruneAt = 0;

  constructor(
    private readonly config: AppConfig,
    @InjectQueue(CAPTION_QUEUE_NAME) private readonly queue: Queue<EditorSourceJobData>,
    @Inject(CAPTION_QUEUE_EVENTS) private readonly events: QueueEvents,
    @Optional() private readonly ytdlpCookies?: YtdlpCookiesService,
  ) {}

  async onModuleInit(): Promise<void> {
    await ensureMediaDirectory(this.config.clipsDir, 0o1777, EDITOR_SOURCE_BUCKET, CACHE_DIR)
      .catch((error) => this.logger.warn(`Editor source cache directory unavailable: ${String(error)}`));
  }

  async onApplicationShutdown(): Promise<void> {
    await this.events.close().catch(() => undefined);
  }

  async resolveForGet(
    clipId: string,
    userId: string,
    url: string,
    startSec: number,
    endSec: number,
    secondaryClipId?: string,
    streamPathBuilder?: StreamPathBuilder,
  ): Promise<ResolveResult> {
    return this.resolve(clipId, userId, url, startSec, endSec, secondaryClipId, false, streamPathBuilder);
  }

  private async resolve(
    clipId: string, userId: string, url: string, startSec: number, endSec: number,
    secondaryClipId: string | undefined, retry: boolean,
    streamPathBuilder: StreamPathBuilder = (fingerprint) => editorSourceStreamPath(clipId, fingerprint),
  ): Promise<ResolveResult> {
    if (!userId.trim()) throw new NotFoundException('Video sumber editor tidak tersedia.');
    const workspaceScope = workspaceScopeId(userId);
    const isWorkspacePreview = clipId === workspaceScope;
    const boundedSpan = isWorkspacePreview || secondaryClipId !== undefined;
    if (boundedSpan) endSec = Math.min(endSec, startSec + MAX_SECONDARY_EDITOR_SPAN_SEC);
    const scanned = await this.refreshCacheState();
    this.pruneStates();
    const rangeKey = formatRangeKey(startSec, endSec);
    const fingerprint = sourceFingerprint(url, startSec, endSec, secondaryClipId, workspaceScope);
    const pad = secondaryClipId === undefined ? Math.min(15, Math.max(0, 600 - (endSec - startSec))) : 0;
    const [dlStart, dlEnd] = paddedDownloadRange(startSec, endSec, pad);
    const downloadFingerprint = sourceFingerprint(url, dlStart, dlEnd, secondaryClipId, workspaceScope);
    const slot = `${clipId}:${secondaryClipId === undefined ? 'primary' : `secondary:${secondaryClipId}`}`;
    const cacheHit = (cacheFingerprint: string, filePath: string, meta: CacheMeta): ResolveResult => {
      this.detachSlot(slot);
      this.states.set(prepStateKey(clipId, cacheFingerprint), {
        clipId,
        userId,
        fingerprint: cacheFingerprint,
        rangeKey,
        status: 'ready',
        filePath,
        url,
        boundedSpan,
        updatedAt: Date.now(),
      });
      return {
        sourceUrl: streamPathBuilder(cacheFingerprint),
        sourceTimelineOffset: meta.startSec,
        sourcePrep: {
          status: 'ready', rangeKey, coveredStartSec: meta.startSec, coveredEndSec: meta.endSec,
          ...(meta.reachedEof ? { reachedEof: true } : {}),
        },
      };
    };
    const lookupCache = async (): Promise<ResolveResult | null> => {
      if (this.getMatchingMeta(fingerprint, workspaceScope, url, boundedSpan)) {
        const exact = await this.revalidateCachedEntry(fingerprint, workspaceScope, url, boundedSpan);
        if (exact) return cacheHit(fingerprint, exact.filePath, exact.meta);
      }

      const candidates = Array.from(this.cacheIndex)
        .filter(([, meta]) => this.matchesScopedMeta(meta, workspaceScope, url, boundedSpan)
          && covers(meta.startSec, meta.endSec, startSec, endSec, meta.reachedEof))
        .sort(([, a], [, b]) => a.endSec - a.startSec - (b.endSec - b.startSec));
      for (const [candidate] of candidates) {
        const verified = await this.revalidateCachedEntry(candidate, workspaceScope, url, boundedSpan);
        if (verified && covers(verified.meta.startSec, verified.meta.endSec, startSec, endSec, verified.meta.reachedEof)) {
          return cacheHit(candidate, verified.filePath, verified.meta);
        }
      }

      // A request wider than the downloader limit can only expose its first section.
      if (endSec - startSec > 1800 && this.getMatchingMeta(downloadFingerprint, workspaceScope, url, boundedSpan)) {
        const capped = await this.revalidateCachedEntry(downloadFingerprint, workspaceScope, url, boundedSpan);
        if (capped) return cacheHit(downloadFingerprint, capped.filePath, capped.meta);
      }
      return null;
    };
    const hit = await lookupCache();
    if (hit) return hit;
    if (!scanned) {
      await this.syncCacheIndex(true);
      const rescannedHit = await lookupCache();
      if (rescannedHit) return rescannedHit;
    }

    const preparing: ResolveResult = { sourceUrl: null, sourceTimelineOffset: startSec, sourcePrep: { status: 'preparing', rangeKey } };
    const failed = (error: string | undefined): ResolveResult =>
      ({ sourceUrl: null, sourceTimelineOffset: startSec, sourcePrep: { status: 'failed', rangeKey, error } });
    const stateKey = prepStateKey(clipId, fingerprint);
    const waiter: Waiter = { clipId, userId, fingerprint, rangeKey, boundedSpan };
    const flight = Array.from(this.flights).find(([key, candidate]) =>
      !candidate.controller.signal.aborted
      && candidate.workspaceScope === workspaceScope
      && candidate.url === url
      && (!boundedSpan || withinBoundedFlightSpan(candidate.startSec, candidate.endSec))
      && (key === downloadFingerprint || covers(candidate.startSec, candidate.endSec, startSec, endSec)))?.[1];
    if (flight) {
      if (this.slots.get(slot) !== flight) this.detachSlot(slot);
      this.slots.set(slot, flight);
      flight.waiters.set(slot, waiter);
      return preparing;
    }
    this.detachSlot(slot);
    const current = this.states.get(stateKey);
    if (current?.userId === userId && current.rangeKey === rangeKey && current.status === 'failed') {
      if (!retry) return failed(current.error);
      this.states.delete(stateKey);
    }
    if (this.flights.has(downloadFingerprint) || this.flights.size >= MAX_CONCURRENT
      || Array.from(this.flights.values()).filter((flight) => flight.userId === userId).length >= MAX_CONCURRENT_PER_USER) {
      return preparing;
    }

    this.states.delete(stateKey);
    const next: FingerprintFlight = {
      workspaceScope, userId, url, startSec: dlStart, endSec: dlEnd, boundedSpan, runId: randomUUID(),
      waiters: new Map([[slot, waiter]]), controller: new AbortController(),
    };
    this.flights.set(downloadFingerprint, next);
    this.slots.set(slot, next);
    void this.runPrepare(downloadFingerprint, next).then((publishedMeta) => {
      this.flights.delete(downloadFingerprint);
      for (const [key, bound] of Array.from(next.waiters)) {
        this.slots.delete(key);
        if (!publishedMeta || (bound.boundedSpan && !withinBoundedCacheSpan(publishedMeta))) {
          this.states.set(prepStateKey(bound.clipId, bound.fingerprint), {
            clipId: bound.clipId,
            userId: bound.userId,
            fingerprint: bound.fingerprint,
            rangeKey: bound.rangeKey,
            status: 'failed',
            error: PREP_FAIL,
            updatedAt: Date.now(),
          });
        }
      }
    });
    return preparing;
  }

  private detachSlot(slot: string): void {
    const old = this.slots.get(slot);
    if (!old) return;
    this.slots.delete(slot);
    old.waiters.delete(slot);
    if (old.waiters.size === 0) old.controller.abort();
  }

  async stream(
    clipId: string,
    fingerprint: string,
    userId: string,
    rangeHeader: string | undefined,
    res: Response,
  ): Promise<void> {
    if (!userId.trim() || !FINGERPRINT_RE.test(fingerprint)) {
      throw new NotFoundException('Video sumber editor tidak tersedia.');
    }
    const stateKey = prepStateKey(clipId, fingerprint);
    const state = this.states.get(stateKey);
    const expectedRel = cacheFilePath(fingerprint);
    if (!state || state.userId !== userId || state.fingerprint !== fingerprint
      || state.status !== 'ready' || !state.url || state.filePath !== expectedRel
      || Date.now() - state.updatedAt > STATE_TTL_MS) {
      throw new NotFoundException('Video sumber editor tidak tersedia.');
    }
    const workspaceScope = workspaceScopeId(userId);
    const boundedSpan = state.boundedSpan ?? (clipId === workspaceScope);
    const opened = await this.openValidatedCacheStream(fingerprint, workspaceScope, state.url, boundedSpan);
    if (!opened) {
      this.states.delete(stateKey);
      throw new NotFoundException('Video sumber editor tidak tersedia.');
    }
    const { handle, size } = opened;

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('Content-Type', 'video/mp4');

    if (!rangeHeader) {
      res.setHeader('Content-Length', size);
      this.sendHandle(handle, res);
      return;
    }

    const range = parseRange(rangeHeader, size);
    if (range === 'invalid') {
      await handle.close().catch(() => undefined);
      res.setHeader('Content-Range', `bytes */${size}`);
      res.status(416).end();
      return;
    }
    if (!range) {
      res.setHeader('Content-Length', size);
      this.sendHandle(handle, res);
      return;
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    res.setHeader('Content-Length', range.end - range.start + 1);
    this.sendHandle(handle, res, range.start, range.end);
  }

  async retryPrepare(
    clipId: string, userId: string, url: string, startSec: number, endSec: number,
    secondaryClipId?: string,
  ): Promise<ClipEditorSourcePrep>;
  async retryPrepare(
    clipId: string, userId: string, url: string, startSec: number, endSec: number,
    secondaryClipId: string | undefined, streamPathBuilder: StreamPathBuilder,
  ): Promise<ResolveResult>;
  async retryPrepare(
    clipId: string, userId: string, url: string, startSec: number, endSec: number,
    secondaryClipId?: string, streamPathBuilder?: StreamPathBuilder,
  ): Promise<ClipEditorSourcePrep | ResolveResult> {
    const result = await this.resolve(clipId, userId, url, startSec, endSec, secondaryClipId, true, streamPathBuilder);
    return streamPathBuilder ? result : result.sourcePrep!;
  }

  /** Exposed for contract tests that assert worker-writable staging modes. */
  async prepareStagingDirectory(runId: string): Promise<{ absolute: string; outPath: string }> {
    const stagingRoot = await ensureMediaDirectory(this.config.clipsDir, 0o755, EDITOR_SOURCE_BUCKET, STAGING_DIR);
    const directory = await ensureMediaDirectory(stagingRoot, 0o1777, runId);
    const outPath = `${EDITOR_SOURCE_BUCKET}/${STAGING_DIR}/${runId}/source.mp4`;
    return { absolute: directory, outPath };
  }

  private async runPrepare(
    fingerprint: string, flight: FingerprintFlight,
  ): Promise<CacheMeta | null> {
    const { runId, url, startSec, endSec, boundedSpan, controller, userId, workspaceScope } = flight;
    const { signal } = controller;
    let stagingDir: string | undefined;
    let removed = false;
    try {
      const staging = await this.prepareStagingDirectory(runId);
      stagingDir = staging.absolute;
      const cookies = await this.ytdlpCookies?.payload(userId);
      if (signal.aborted) return null;
      const job = await this.queue.add('editor-source', {
        url, startSec, endSec, outPath: staging.outPath, ...cookies,
      }, {
        jobId: `editor-source-${runId}`,
        attempts: 1,
        removeOnComplete: { age: 3600 },
        removeOnFail: { age: 3600 },
      });
      flight.job = job;
      let cancelWait: () => void = () => undefined;
      try {
        const cancelled = new Promise<null>((resolve) => {
          cancelWait = () => resolve(null);
          signal.addEventListener('abort', cancelWait, { once: true });
          if (signal.aborted) cancelWait();
        });
        const result = await Promise.race([cancelled, this.waitEditorSourceResult(job, staging.outPath)]);
        if (signal.aborted) return null;
        if (!result) throw new ServiceUnavailableException('editor_source_timeout');
        if (!validEditorDimensions(result.width, result.height)) {
          throw new ServiceUnavailableException('editor_source_invalid_dimensions');
        }
        const stagedAbsolute = await resolveExistingMediaFile(this.config.clipsDir, staging.outPath);
        if (!stagedAbsolute || (await stat(stagedAbsolute)).size === 0) {
          throw new ServiceUnavailableException('editor_source_missing_or_empty');
        }

        const cacheRoot = await ensureMediaDirectory(this.config.clipsDir, 0o1777, EDITOR_SOURCE_BUCKET, CACHE_DIR);
        const durationSec = result.durationSec;
        const meta: CacheMeta = {
          workspaceScope, url, startSec, durationSec,
          endSec: roundSec(Math.min(endSec, startSec + durationSec)),
          reachedEof: durationSec < endSec - startSec - 1.5,
        };
        if (meta.endSec <= meta.startSec) {
          throw new ServiceUnavailableException('editor_source_empty_range');
        }
        if (boundedSpan && !withinBoundedCacheSpan(meta)) {
          throw new ServiceUnavailableException('editor_source_duration_exceeded');
        }
        return await this.publishCacheEntry(cacheRoot, fingerprint, stagedAbsolute, meta, boundedSpan, signal);
      } finally {
        signal.removeEventListener('abort', cancelWait);
      }
    } catch (error) {
      this.logger.warn(`Editor source ${fingerprint} gagal: ${String(error)}`);
      return null;
    } finally {
      const job = flight.job;
      if (job) {
        if (signal.aborted) await this.flagCancellation(job);
        const state = await job.getState().catch(() => 'unknown');
        if (state === 'waiting' || state === 'delayed' || state === 'prioritized') {
          removed = await job.remove().then(() => true, () => false);
        }
        if (!removed) await this.waitForDownloadSlotRelease(job);
        const finalState = await job.getState().catch(() => 'unknown');
        if (JOB_SETTLE_STATES.has(finalState)) void job.remove().catch(() => undefined);
      }
      if (stagingDir) await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async publishCacheEntry(
    cacheRoot: string,
    fingerprint: string,
    stagedAbsolute: string,
    meta: CacheMeta,
    boundedSpan: boolean,
    signal: AbortSignal,
  ): Promise<CacheMeta | null> {
    const tempDir = path.join(cacheRoot, `.tmp-${randomUUID()}`);
    let cleanupTemp = true;
    try {
      await mkdir(tempDir, { mode: 0o755 });
      await chmod(tempDir, 0o755);
      const tempVideo = path.join(tempDir, 'source.mp4');
      const tempMeta = path.join(tempDir, 'meta.json');
      await copyFile(stagedAbsolute, tempVideo);
      await chmod(tempVideo, 0o644);
      await writeFile(tempMeta, JSON.stringify(meta), { mode: 0o644 });
      await chmod(tempMeta, 0o644);
      if (signal.aborted) return null;

      const targetDir = path.join(cacheRoot, fingerprint);
      try {
        await rename(tempDir, targetDir);
        cleanupTemp = false;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST' || code === 'ENOTEMPTY') {
          const adopted = await this.readDiskCacheMeta(fingerprint);
          if (adopted) this.cacheIndex.set(fingerprint, adopted);
          else this.cacheIndex.delete(fingerprint);
          if (adopted && this.matchesScopedMeta(adopted, meta.workspaceScope!, meta.url, false)) {
            if (boundedSpan && !withinBoundedCacheSpan(adopted)) {
              throw new ServiceUnavailableException('editor_source_duration_exceeded');
            }
            const verified = await this.verifyCacheFile(cacheFilePath(fingerprint));
            if (verified) {
              await this.recordCacheRootMtime(cacheRoot);
              return adopted;
            }
          }
          throw new ServiceUnavailableException('editor_source_publish_conflict');
        }
        throw error;
      }

      this.cacheIndex.set(fingerprint, meta);
      await this.recordCacheRootMtime(cacheRoot);
      return meta;
    } finally {
      if (cleanupTemp) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  private async recordCacheRootMtime(cacheRoot: string): Promise<void> {
    if (this.cacheRootMtimeMs !== null) {
      this.cacheRootMtimeMs = await stat(cacheRoot).then((s) => s.mtimeMs).catch(() => this.cacheRootMtimeMs);
    }
  }

  private getMatchingMeta(
    fingerprint: string,
    workspaceScope: string,
    url: string,
    boundedSpan: boolean,
  ): CacheMeta | null {
    const meta = this.cacheIndex.get(fingerprint);
    return meta && this.matchesScopedMeta(meta, workspaceScope, url, boundedSpan) ? meta : null;
  }

  private matchesScopedMeta(
    meta: CacheMeta,
    workspaceScope: string,
    url: string,
    boundedSpan = false,
  ): boolean {
    return meta.workspaceScope === workspaceScope
      && meta.url === url
      && (!boundedSpan || withinBoundedCacheSpan(meta));
  }

  private async revalidateCachedEntry(
    fingerprint: string,
    workspaceScope: string,
    url: string,
    boundedSpan: boolean,
  ): Promise<{ filePath: string; meta: CacheMeta } | null> {
    const meta = await this.readDiskCacheMeta(fingerprint);
    if (!meta) {
      this.cacheIndex.delete(fingerprint);
      return null;
    }
    this.cacheIndex.set(fingerprint, meta);
    if (!this.matchesScopedMeta(meta, workspaceScope, url, boundedSpan)) {
      return null;
    }
    const filePath = await this.readCachedFile(fingerprint);
    if (!filePath) return null;
    return { filePath, meta };
  }

  private async openValidatedCacheStream(
    fingerprint: string,
    workspaceScope: string,
    expectedUrl: string,
    boundedSpan: boolean,
  ): Promise<{ handle: FileHandle; size: number } | null> {
    const preMeta = await this.readDiskCacheMeta(fingerprint);
    if (!preMeta) {
      this.cacheIndex.delete(fingerprint);
      return null;
    }
    this.cacheIndex.set(fingerprint, preMeta);
    if (!this.matchesScopedMeta(preMeta, workspaceScope, expectedUrl, boundedSpan)) {
      return null;
    }
    const rel = cacheFilePath(fingerprint);
    const absolute = await resolveExistingMediaFile(this.config.clipsDir, rel);
    if (!absolute) {
      this.cacheIndex.delete(fingerprint);
      return null;
    }
    const handle = await open(absolute, 'r').catch(() => null);
    if (!handle) {
      this.cacheIndex.delete(fingerprint);
      return null;
    }
    try {
      const fileStats = await handle.stat();
      if (!fileStats.isFile() || fileStats.size === 0 || Date.now() - fileStats.mtimeMs > CACHE_TTL_MS) {
        await handle.close().catch(() => undefined);
        this.cacheIndex.delete(fingerprint);
        return null;
      }
      const [pathStats, postMeta] = await Promise.all([
        resolveExistingMediaFile(this.config.clipsDir, rel).then((resolved) => resolved ? stat(resolved).catch(() => null) : null),
        this.readDiskCacheMeta(fingerprint),
      ]);
      if (!postMeta) {
        await handle.close().catch(() => undefined);
        this.cacheIndex.delete(fingerprint);
        return null;
      }
      this.cacheIndex.set(fingerprint, postMeta);
      if (!pathStats || pathStats.dev !== fileStats.dev || pathStats.ino !== fileStats.ino
        || !this.matchesScopedMeta(postMeta, workspaceScope, expectedUrl, boundedSpan)) {
        await handle.close().catch(() => undefined);
        return null;
      }
      return { handle, size: fileStats.size };
    } catch {
      await handle.close().catch(() => undefined);
      return null;
    }
  }

  private async readDiskCacheMeta(fingerprint: string): Promise<CacheMeta | null> {
    const file = await resolveExistingMediaFile(this.config.clipsDir, cacheMetaPath(fingerprint));
    if (!file) return null;
    const raw = await readFile(file, 'utf8').then((contents) => JSON.parse(contents) as unknown).catch(() => null);
    return parseCacheMeta(raw);
  }

  private async hydrateCacheEntry(fingerprint: string): Promise<void> {
    const meta = await this.readDiskCacheMeta(fingerprint);
    if (meta) this.cacheIndex.set(fingerprint, meta);
    else this.cacheIndex.delete(fingerprint);
  }

  private async readCachedFile(fingerprint: string): Promise<string | null> {
    const rel = cacheFilePath(fingerprint);
    const absolute = await resolveExistingMediaFile(this.config.clipsDir, rel);
    const stats = absolute ? await stat(absolute).catch(() => null) : null;
    if (!absolute || !stats?.isFile() || stats.size === 0) {
      this.cacheIndex.delete(fingerprint);
      return null;
    }
    if (Date.now() - stats.mtimeMs > CACHE_TTL_MS) {
      this.cacheIndex.delete(fingerprint);
      await rm(path.dirname(absolute), { recursive: true, force: true }).catch(() => undefined);
      return null;
    }
    return rel;
  }

  private async verifyCacheFile(relative: string): Promise<string | null> {
    const absolute = await resolveExistingMediaFile(this.config.clipsDir, relative);
    if (!absolute) return null;
    const stats = await stat(absolute).catch(() => null);
    return stats?.isFile() && stats.size > 0 && Date.now() - stats.mtimeMs <= CACHE_TTL_MS ? absolute : null;
  }

  private async refreshCacheState(): Promise<boolean> {
    const now = Date.now();
    if (now - this.lastPruneAt >= CACHE_PRUNE_INTERVAL_MS) {
      this.lastPruneAt = now;
      await this.pruneExpiredCache();
      return true;
    }
    return this.syncCacheIndex(false);
  }

  private async syncCacheIndex(force: boolean): Promise<boolean> {
    const cacheRoot = resolveClipPath(this.config.clipsDir, `${EDITOR_SOURCE_BUCKET}/${CACHE_DIR}`);
    if (!cacheRoot) return false;
    const stats = await stat(cacheRoot).catch(() => null);
    if (!stats) return false;
    if (!force && this.cacheRootMtimeMs === stats.mtimeMs) return false;
    this.cacheRootMtimeMs = stats.mtimeMs;
    const entries = await readdir(cacheRoot).catch(() => null);
    if (!entries) return false;
    const valid = new Set(entries.filter(isCacheEntryName));
    for (const cached of Array.from(this.cacheIndex.keys())) {
      if (!valid.has(cached)) this.cacheIndex.delete(cached);
    }
    await Promise.all(
      Array.from(valid)
        .filter((name) => force || !this.cacheIndex.has(name))
        .map((name) => this.hydrateCacheEntry(name)),
    );
    return true;
  }

  private async pruneExpiredCache(): Promise<void> {
    const cacheRoot = resolveClipPath(this.config.clipsDir, `${EDITOR_SOURCE_BUCKET}/${CACHE_DIR}`);
    if (!cacheRoot) return;
    let entries: string[] = [];
    try {
      entries = await readdir(cacheRoot);
    } catch {
      return;
    }
    const now = Date.now();
    for (const name of entries) {
      if (!name.startsWith('.tmp-')) continue;
      const dir = path.join(cacheRoot, name);
      const stats = await lstat(dir).catch(() => null);
      if (stats?.isDirectory() && now - stats.mtimeMs > PUBLISH_TEMP_TTL_MS) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    const ranked: { name: string; mtimeMs: number }[] = [];
    for (const name of entries.filter(isCacheEntryName)) {
      const dir = path.join(cacheRoot, name);
      const file = path.join(dir, 'source.mp4');
      const stats = await stat(file).catch(() => null);
      if (!stats?.isFile()) {
        this.cacheIndex.delete(name);
        const dirStats = await stat(dir).catch(() => null);
        if (dirStats && Date.now() - dirStats.mtimeMs > CACHE_TTL_MS) {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
        continue;
      }
      if (Date.now() - stats.mtimeMs > CACHE_TTL_MS) {
        this.cacheIndex.delete(name);
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      ranked.push({ name, mtimeMs: stats.mtimeMs });
    }
    ranked.sort((a, b) => a.mtimeMs - b.mtimeMs);
    while (ranked.length > CACHE_CAP) {
      const drop = ranked.shift();
      if (!drop) break;
      this.cacheIndex.delete(drop.name);
      await rm(path.join(cacheRoot, drop.name), { recursive: true, force: true }).catch(() => undefined);
    }
    const retained = new Set(ranked.map(({ name }) => name));
    for (const cached of Array.from(this.cacheIndex.keys())) {
      if (!retained.has(cached)) this.cacheIndex.delete(cached);
    }
    await Promise.all(ranked.filter(({ name }) => !this.cacheIndex.has(name)).map(({ name }) => this.hydrateCacheEntry(name)));
    this.cacheRootMtimeMs = await stat(cacheRoot).then((s) => s.mtimeMs).catch(() => this.cacheRootMtimeMs);
    const stagingRoot = resolveClipPath(this.config.clipsDir, `${EDITOR_SOURCE_BUCKET}/${STAGING_DIR}`);
    if (!stagingRoot) return;
    const stagingEntries = await readdir(stagingRoot).catch(() => []);
    for (const name of stagingEntries) {
      const dir = path.join(stagingRoot, name);
      const stats = await stat(dir).catch(() => null);
      if (!stats) continue;
      if (Date.now() - stats.mtimeMs > 2 * 60 * 60 * 1000) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  private pruneStates() {
    const now = Date.now();
    for (const [key, state] of this.states) {
      if (state.status !== 'preparing' && now - state.updatedAt > STATE_TTL_MS) this.states.delete(key);
    }
    for (const [key, state] of this.states) {
      if (this.states.size < STATE_CAP) break;
      if (state.status !== 'preparing') this.states.delete(key);
    }
  }

  private async waitEditorSourceResult(
    job: Job<EditorSourceJobData>,
    stagedRelative: string,
  ): Promise<EditorSourceJobResult | null> {
    try {
      const value = await job.waitUntilFinished(this.events, WORKER_WAIT_MS);
      const result = asEditorSourceResult(value);
      if (!result || result.file !== stagedRelative) return null;
      return result;
    } catch (error) {
      this.logger.warn(`Editor source job ${job.id ?? '?'} timeout: ${String(error)}`);
      await this.flagCancellation(job);
      return null;
    }
  }

  private async flagCancellation(job: Job<EditorSourceJobData>): Promise<void> {
    if (!job.id || !this.queue.client) return;
    await this.queue.client.then((client) => setCancelFlag(client, job.id!, 3600))
      .catch((error) => this.logger.warn(`Gagal set cancel ${job.id}: ${String(error)}`));
  }

  private async waitForDownloadSlotRelease(job: Job<EditorSourceJobData>): Promise<void> {
    let settled = await this.pollJobTerminal(job, JOB_SETTLE_MS);
    if (!settled) {
      this.logger.warn(`Editor source job ${job.id ?? '?'} belum terminal setelah ${JOB_SETTLE_MS}ms; memperpanjang pemantauan slot.`);
      settled = await this.pollJobTerminal(job, JOB_ORPHAN_WATCH_MS);
    }
    if (!settled) {
      const late = await job.getState().catch(() => null);
      this.logger.error(
        `Editor source job ${job.id ?? '?'} masih ${late ?? 'unknown'} setelah batas pemantauan; paksa pembatalan dan lepas slot.`,
      );
      await this.flagCancellation(job);
    }
  }

  private async pollJobTerminal(job: Job<EditorSourceJobData>, windowMs: number): Promise<boolean> {
    const deadline = Date.now() + windowMs;
    while (Date.now() < deadline) {
      const state = await job.getState().catch((error) => {
        this.logger.warn(`getState ${job.id ?? '?'} gagal: ${String(error)}`);
        return null;
      });
      if (state && JOB_SETTLE_STATES.has(state)) return true;
      await new Promise((resolve) => setTimeout(resolve, JOB_SETTLE_POLL_MS));
    }
    const late = await job.getState().catch(() => null);
    return Boolean(late && JOB_SETTLE_STATES.has(late));
  }

  private sendHandle(handle: FileHandle, res: Response, start?: number, end?: number): void {
    const file = handle.createReadStream(start === undefined ? undefined : { start, end });
    res.on('close', () => file.destroy());
    file.on('error', () => {
      if (!res.headersSent) res.status(404).end();
      else res.destroy();
    });
    file.pipe(res);
  }
}

type ResolveResult = {
  sourceUrl: string | null;
  sourceTimelineOffset?: number;
  sourcePrep: ClipEditorSourcePrep | null;
};

function roundSec(sec: number): number {
  return Math.round(sec * 1000) / 1000;
}

function formatRangeKey(startSec: number, endSec: number): string {
  return `${roundSec(startSec)}:${roundSec(endSec)}`;
}

function covers(start: number, end: number, reqStart: number, reqEnd: number, reachedEof = false): boolean {
  return start <= reqStart + 0.05 && (end >= reqEnd - 0.05 || reachedEof);
}

export function paddedDownloadRange(start: number, end: number, pad = 15, maxSpan = 600): [number, number] {
  if (end - start >= maxSpan) return [roundSec(start), roundSec(Math.min(start + 1800, end))];
  const dlStart = Math.max(0, start - pad);
  return [roundSec(dlStart), roundSec(Math.min(dlStart + maxSpan, end + pad))];
}

export function prepStateKey(clipId: string, fingerprint: string): string {
  return `${clipId}:${fingerprint}`;
}

export function editorSourceStreamPath(clipId: string, fingerprint: string): string {
  return `/clips/${encodeURIComponent(clipId)}/editor/source/${encodeURIComponent(fingerprint)}`;
}

export function workspaceScopeId(userId: string): string {
  return `workspace:${userId}`;
}

export function workspaceSourceStreamPath(fingerprint: string): string {
  return `/api/editor/preview-source/${encodeURIComponent(fingerprint)}`;
}

export function sourceFingerprint(url: string, startSec: number, endSec: number, secondaryClipId?: string, workspaceScope?: string): string {
  const hash = createHash('sha256')
    .update('exact-cut\0')
    .update(url)
    .update('\0')
    .update(formatRangeKey(startSec, endSec))
    .update('\0')
    .update(secondaryClipId ?? '');
  if (workspaceScope) hash.update('\0').update(workspaceScope);
  return hash.digest('hex').slice(0, 32);
}

function cacheFilePath(fingerprint: string): string {
  return `${EDITOR_SOURCE_BUCKET}/${CACHE_DIR}/${fingerprint}/source.mp4`;
}

function cacheMetaPath(fingerprint: string): string {
  return `${EDITOR_SOURCE_BUCKET}/${CACHE_DIR}/${fingerprint}/meta.json`;
}

function isCacheEntryName(name: string): boolean {
  return !name.startsWith('.') && FINGERPRINT_RE.test(name);
}

function withinBoundedFlightSpan(startSec: number, endSec: number): boolean {
  return endSec - startSec <= MAX_SECONDARY_EDITOR_SPAN_SEC + BOUNDED_SPAN_ROUNDING_TOLERANCE_SEC;
}

function withinBoundedCacheSpan(meta: CacheMeta): boolean {
  return withinBoundedFlightSpan(meta.startSec, meta.endSec)
    && meta.durationSec <= MAX_SECONDARY_EDITOR_SPAN_SEC + BOUNDED_DURATION_TOLERANCE_SEC;
}

function parseCacheMeta(raw: unknown): CacheMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const meta = raw as Record<string, unknown>;
  if (typeof meta.url !== 'string' || !meta.url
    || (meta.workspaceScope !== undefined && typeof meta.workspaceScope !== 'string')
    || typeof meta.startSec !== 'number' || typeof meta.endSec !== 'number' || typeof meta.durationSec !== 'number'
    || !Number.isFinite(meta.startSec) || !Number.isFinite(meta.endSec) || !Number.isFinite(meta.durationSec)
    || typeof meta.reachedEof !== 'boolean'
    || meta.startSec < 0 || meta.endSec <= meta.startSec || meta.durationSec <= 0) {
    return null;
  }
  return {
    ...(meta.workspaceScope !== undefined ? { workspaceScope: meta.workspaceScope } : {}),
    url: meta.url,
    startSec: meta.startSec,
    endSec: meta.endSec,
    durationSec: meta.durationSec,
    reachedEof: meta.reachedEof,
  };
}

function validEditorDimensions(width: number, height: number): boolean {
  return Number.isInteger(width) && Number.isInteger(height)
    && width > 0 && height > 0
    && width % 2 === 0 && height % 2 === 0
    && width <= 1280 && height <= 720;
}

function asEditorSourceResult(value: unknown): EditorSourceJobResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const file = (value as { file?: unknown }).file;
  const durationSec = (value as { durationSec?: unknown }).durationSec;
  const width = (value as { width?: unknown }).width;
  const height = (value as { height?: unknown }).height;
  if (typeof file !== 'string' || typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec <= 0 || typeof width !== 'number' || typeof height !== 'number') {
    return null;
  }
  return { file, durationSec, width, height };
}
