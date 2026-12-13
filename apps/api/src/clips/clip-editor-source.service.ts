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
import {
  areSegmentsCoveredByProxyMap,
  clusterEditorSourceSegments,
  editorSegmentsTotalDurationSec,
  formatEditorSegmentsRangeKey,
  isValidEditorProxySegmentMap,
  normalizeEditorSourceSegments,
  type ClipEditorSourceErrorCode,
  type ClipEditorSourcePrep,
  type EditorSourceJobData,
  type EditorSourceJobResult,
  type EditorSourceSegmentMap,
  type MediaCutSegment,
} from '@clipper/shared';
import type { Job, Queue, QueueEvents } from 'bullmq';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, realpath, readdir, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import type { Response } from 'express';
import { AppConfig } from '../config/app-config.service';
import { CAPTION_QUEUE_NAME, setCancelFlag } from '../queue/queue.constants';
import { parseRange } from './clips.service';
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
export const MAX_SECONDARY_EDITOR_SPAN_SEC = 900;
const BOUNDED_SPAN_ROUNDING_TOLERANCE_SEC = 0.002;
const BOUNDED_DURATION_TOLERANCE_SEC = 1.5;
const PREP_FAIL = 'Video sumber asli tidak dapat disiapkan. Coba lagi.';
const JOB_SETTLE_MS = 2 * 60 * 1000;
const JOB_ORPHAN_WATCH_MS = 2 * 60 * 1000;
const JOB_SETTLE_POLL_MS = 500;
const JOB_SETTLE_STATES = new Set(['completed', 'failed']);
const FINGERPRINT_RE = /^[a-f0-9]{32}$/;
const OPEN_NOFOLLOW_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

type PrepState = {
  clipId: string;
  userId: string;
  fingerprint: string;
  rangeKey: string;
  status: ClipEditorSourcePrep['status'];
  errorCode?: ClipEditorSourceErrorCode;
  error?: string;
  filePath?: string;
  url?: string;
  boundedSpan?: boolean;
  updatedAt: number;
};

type CacheMeta = {
  workspaceScope?: string;
  secondaryClipId?: string;
  url: string;
  startSec: number;
  endSec: number;
  keyStartSec?: number;
  keyEndSec?: number;
  keySegments?: MediaCutSegment[];
  proxySegments?: EditorSourceSegmentMap[];
  sourceDisplayWidth?: number;
  sourceDisplayHeight?: number;
  sourceDisplayPreEncode?: boolean;
  durationSec: number;
  reachedEof: boolean;
  eofVerified?: boolean;
  unverifiedShort?: boolean;
};

type PrepareOutcome =
  | { ok: true; meta: CacheMeta }
  | { ok: false; cancelled?: boolean; errorCode: ClipEditorSourceErrorCode };

type StreamPathBuilder = (fingerprint: string) => string;

type Waiter = Pick<PrepState, 'clipId' | 'userId' | 'rangeKey' | 'fingerprint'> & {
  boundedSpan: boolean;
};

type FingerprintFlight = {
  workspaceScope: string;
  secondaryClipId?: string;
  userId: string;
  url: string;
  startSec: number;
  endSec: number;
  segments?: MediaCutSegment[];
  boundedSpan: boolean;
  runId: string;
  job?: Job<EditorSourceJobData>;
  waiters: Map<string, Waiter>;
  controller: AbortController;
};

export type VerifiedCachedSource = {
  fingerprint: string;
  relativePath: string;
  absolutePath: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  reachedEof: boolean;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
};

export type VerifiedCoveringPrimarySource = VerifiedCachedSource & {
  proxySegments?: EditorSourceSegmentMap[];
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

  async findVerifiedCachedSources(
    userId: string,
    url: string,
    secondaryClipId?: string,
  ): Promise<VerifiedCachedSource[]> {
    if (!userId.trim() || !url.trim()) return [];
    const workspaceScope = workspaceScopeId(userId);
    const boundedSpan = secondaryClipId !== undefined;
    const scanned = await this.refreshCacheState();
    if (!scanned) await this.syncCacheIndex(true);
    const results: Array<{ entry: VerifiedCachedSource; exactSecondary: boolean }> = [];
    for (const [fingerprint, meta] of Array.from(this.cacheIndex.entries())) {
      if (isStitchedCacheMeta(meta)) continue;
      if (!this.matchesScopedMeta(meta, workspaceScope, url, boundedSpan)) continue;
      if (secondaryClipId === undefined && meta.secondaryClipId !== undefined) continue;
      const verified = await this.openValidatedGeneration(fingerprint, false, true);
      if (!verified || isStitchedCacheMeta(verified.meta) || !this.matchesScopedMeta(verified.meta, workspaceScope, url, boundedSpan)) continue;
      if (secondaryClipId === undefined && verified.meta.secondaryClipId !== undefined) continue;
      results.push({
        exactSecondary: (verified.meta.secondaryClipId ?? undefined) === (secondaryClipId ?? undefined),
        entry: {
          fingerprint,
          relativePath: verified.filePath,
          absolutePath: verified.absolutePath,
          startSec: verified.meta.startSec,
          endSec: verified.meta.endSec,
          durationSec: verified.meta.durationSec,
          reachedEof: verified.meta.reachedEof,
          dev: verified.dev,
          ino: verified.ino,
          size: verified.size,
          mtimeMs: verified.mtimeMs,
        },
      });
    }
    results.sort(
      (a, b) =>
        Number(b.exactSecondary) - Number(a.exactSecondary) ||
        a.entry.startSec - b.entry.startSec ||
        (a.entry.endSec - a.entry.startSec) - (b.entry.endSec - b.entry.startSec),
    );
    return results.map((r) => r.entry);
  }

  async findCoveringCachedSource(
    userId: string,
    url: string,
    startSec: number,
    endSec: number,
    secondaryClipId?: string,
  ): Promise<VerifiedCachedSource | null> {
    if (!userId.trim() || !url.trim()) return null;
    const boundedSpan = secondaryClipId !== undefined;
    const clampedEnd = boundedSpan ? Math.min(endSec, startSec + MAX_SECONDARY_EDITOR_SPAN_SEC) : endSec;
    const entries = await this.findVerifiedCachedSources(userId, url, secondaryClipId);
    const covering = entries
      .filter((entry) => covers(entry.startSec, entry.endSec, startSec, clampedEnd, entry.reachedEof))
      .sort((a, b) => a.endSec - a.startSec - (b.endSec - b.startSec));
    return covering[0] ?? null;
  }

  async findCoveringCachedSourceForCuts(
    userId: string,
    url: string,
    cuts: readonly MediaCutSegment[],
  ): Promise<VerifiedCoveringPrimarySource | null> {
    if (!userId.trim() || !url.trim() || !cuts.length) return null;
    const workspaceScope = workspaceScopeId(userId);
    const scanned = await this.refreshCacheState();
    if (!scanned) await this.syncCacheIndex(true);

    const clusters = clusterEditorSourceSegments(cuts);
    const keySegs = clusters.length >= 2 ? clusters : cuts;
    const exactFp = segmentsFingerprint(url, keySegs, undefined, workspaceScope);

    const checkStitched = async (fp: string): Promise<VerifiedCoveringPrimarySource | null> => {
      const verified = await this.openValidatedGeneration(fp, false, true);
      if (
        !verified ||
        !isStitchedCacheMeta(verified.meta) ||
        !this.matchesScopedMeta(verified.meta, workspaceScope, url, false) ||
        verified.meta.secondaryClipId !== undefined ||
        !areSegmentsCoveredByProxyMap(cuts, verified.meta.proxySegments)
      ) {
        return null;
      }
      return {
        fingerprint: fp,
        relativePath: verified.filePath,
        absolutePath: verified.absolutePath,
        startSec: 0,
        endSec: verified.meta.endSec,
        durationSec: verified.meta.durationSec,
        reachedEof: verified.meta.reachedEof,
        dev: verified.dev,
        ino: verified.ino,
        size: verified.size,
        mtimeMs: verified.mtimeMs,
        proxySegments: verified.meta.proxySegments,
      };
    };

    const exactMeta = this.cacheIndex.get(exactFp);
    if (exactMeta && isStitchedCacheMeta(exactMeta)) {
      const hit = await checkStitched(exactFp);
      if (hit) return hit;
    }

    const candidates = Array.from(this.cacheIndex.entries())
      .filter(
        ([, meta]) =>
          isStitchedCacheMeta(meta) &&
          this.matchesScopedMeta(meta, workspaceScope, url, false) &&
          meta.secondaryClipId === undefined &&
          areSegmentsCoveredByProxyMap(cuts, meta.proxySegments),
      )
      .sort(([, a], [, b]) => a.durationSec - b.durationSec);
    for (const [fp] of candidates) {
      const hit = await checkStitched(fp);
      if (hit) return hit;
    }

    return this.findCoveringCachedSource(
      userId,
      url,
      cuts[0].startSec,
      cuts[cuts.length - 1].endSec,
    );
  }

  async resolveSegmentsForGet(
    clipId: string,
    userId: string,
    url: string,
    segments: readonly MediaCutSegment[],
    streamPathBuilder?: StreamPathBuilder,
    retry = false,
  ): Promise<ResolveResult> {
    return this.resolveSegments(clipId, userId, url, segments, retry, streamPathBuilder);
  }

  async retryPrepareSegments(
    clipId: string,
    userId: string,
    url: string,
    segments: readonly MediaCutSegment[],
  ): Promise<ClipEditorSourcePrep> {
    const result = await this.resolveSegments(clipId, userId, url, segments, true);
    return result.sourcePrep!;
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
    const pad = secondaryClipId === undefined
      ? Math.min(15, Math.max(0, MAX_SECONDARY_EDITOR_SPAN_SEC - (endSec - startSec)))
      : 0;
    const [dlStart, dlEnd] = paddedDownloadRange(startSec, endSec, pad, MAX_SECONDARY_EDITOR_SPAN_SEC);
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
        ...(meta.sourceDisplayWidth ? { sourceDisplayWidth: meta.sourceDisplayWidth } : {}),
        ...(meta.sourceDisplayHeight ? { sourceDisplayHeight: meta.sourceDisplayHeight } : {}),
        sourcePrep: {
          status: 'ready', rangeKey, coveredStartSec: meta.startSec, coveredEndSec: meta.endSec,
          ...(meta.reachedEof ? { reachedEof: true } : {}),
        },
      };
    };
    const lookupCache = async (): Promise<ResolveResult | null> => {
      const exactMeta = this.getMatchingMeta(fingerprint, workspaceScope, url, boundedSpan);
      if (exactMeta && !isStitchedCacheMeta(exactMeta)) {
        const exact = await this.revalidateCachedEntry(fingerprint, workspaceScope, url, boundedSpan);
        if (exact && !isStitchedCacheMeta(exact.meta) && covers(exact.meta.startSec, exact.meta.endSec, startSec, endSec, exact.meta.reachedEof)) {
          return cacheHit(fingerprint, exact.filePath, exact.meta);
        }
      }

      const candidates = Array.from(this.cacheIndex)
        .filter(([, meta]) => !isStitchedCacheMeta(meta)
          && this.matchesScopedMeta(meta, workspaceScope, url, boundedSpan)
          && covers(meta.startSec, meta.endSec, startSec, endSec, meta.reachedEof))
        .sort(([, a], [, b]) => a.endSec - a.startSec - (b.endSec - b.startSec));
      for (const [candidate] of candidates) {
        const verified = await this.revalidateCachedEntry(candidate, workspaceScope, url, boundedSpan);
        if (verified && !isStitchedCacheMeta(verified.meta) && covers(verified.meta.startSec, verified.meta.endSec, startSec, endSec, verified.meta.reachedEof)) {
          return cacheHit(candidate, verified.filePath, verified.meta);
        }
      }

      // A request wider than the downloader limit can only expose its first section.
      const cappedMeta = this.getMatchingMeta(downloadFingerprint, workspaceScope, url, boundedSpan);
      if (endSec - startSec > 1800 && cappedMeta && !isStitchedCacheMeta(cappedMeta)) {
        const capped = await this.revalidateCachedEntry(downloadFingerprint, workspaceScope, url, boundedSpan);
        if (capped && !isStitchedCacheMeta(capped.meta) && covers(capped.meta.startSec, capped.meta.endSec, dlStart, dlEnd, capped.meta.reachedEof)) {
          return cacheHit(downloadFingerprint, capped.filePath, capped.meta);
        }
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
    const failed = (errorCode: ClipEditorSourceErrorCode | undefined, error: string | undefined): ResolveResult =>
      ({
        sourceUrl: null,
        sourceTimelineOffset: startSec,
        sourcePrep: {
          status: 'failed',
          rangeKey,
          ...(errorCode ? { errorCode } : {}),
          error,
        },
      });
    const stateKey = prepStateKey(clipId, fingerprint);
    const waiter: Waiter = { clipId, userId, fingerprint, rangeKey, boundedSpan };
    const flight = Array.from(this.flights).find(([key, candidate]) =>
      !candidate.controller.signal.aborted
      && !candidate.segments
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
      if (!retry) return failed(current.errorCode, current.error);
      this.states.delete(stateKey);
    }
    if (this.flights.has(downloadFingerprint) || this.flights.size >= MAX_CONCURRENT
      || Array.from(this.flights.values()).filter((flight) => flight.userId === userId).length >= MAX_CONCURRENT_PER_USER) {
      return preparing;
    }

    this.states.delete(stateKey);
    const next: FingerprintFlight = {
      workspaceScope,
      ...(secondaryClipId ? { secondaryClipId } : {}),
      userId,
      url,
      startSec: dlStart,
      endSec: dlEnd,
      boundedSpan,
      runId: randomUUID(),
      waiters: new Map([[slot, waiter]]),
      controller: new AbortController(),
    };
    this.flights.set(downloadFingerprint, next);
    this.slots.set(slot, next);
    void this.runPrepare(downloadFingerprint, next).then((outcome) => {
      this.flights.delete(downloadFingerprint);
      for (const [key, bound] of Array.from(next.waiters)) {
        this.slots.delete(key);
        if (outcome.ok && (!bound.boundedSpan || withinBoundedCacheSpan(outcome.meta))) {
          continue;
        }
        if (!outcome.ok && outcome.cancelled) {
          continue;
        }
        const errorCode: ClipEditorSourceErrorCode = outcome.ok ? 'invalid_range' : outcome.errorCode;
        this.states.set(prepStateKey(bound.clipId, bound.fingerprint), {
          clipId: bound.clipId,
          userId: bound.userId,
          fingerprint: bound.fingerprint,
          rangeKey: bound.rangeKey,
          status: 'failed',
          errorCode,
          error: editorSourceErrorMessage(errorCode),
          updatedAt: Date.now(),
        });
      }
    });
    return preparing;
  }

  private async resolveSegments(
    clipId: string,
    userId: string,
    url: string,
    rawSegments: readonly MediaCutSegment[],
    retry: boolean,
    streamPathBuilder: StreamPathBuilder = (fp) => editorSourceStreamPath(clipId, fp),
  ): Promise<ResolveResult> {
    if (!userId.trim()) throw new NotFoundException('Video sumber editor tidak tersedia.');
    const segments = normalizeEditorSourceSegments(rawSegments);
    if (!segments || segments.length < 2) {
      return {
        sourceUrl: null,
        sourcePrep: {
          status: 'failed',
          rangeKey: formatEditorSegmentsRangeKey(rawSegments),
          errorCode: 'invalid_range',
          error: editorSourceErrorMessage('invalid_range'),
        },
      };
    }
    const workspaceScope = workspaceScopeId(userId);
    const scanned = await this.refreshCacheState();
    this.pruneStates();
    const rangeKey = formatEditorSegmentsRangeKey(segments);
    const fingerprint = segmentsFingerprint(url, segments, undefined, workspaceScope);
    const firstStart = segments[0].startSec;
    const lastEnd = segments[segments.length - 1].endSec;
    const slot = `${clipId}:primary`;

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
        boundedSpan: false,
        updatedAt: Date.now(),
      });
      if (meta.proxySegments) {
        return {
          sourceUrl: streamPathBuilder(cacheFingerprint),
          sourceSegmentMap: meta.proxySegments,
          ...(meta.sourceDisplayWidth ? { sourceDisplayWidth: meta.sourceDisplayWidth } : {}),
          ...(meta.sourceDisplayHeight ? { sourceDisplayHeight: meta.sourceDisplayHeight } : {}),
          sourcePrep: {
            status: 'ready',
            rangeKey,
            coveredSegments: meta.proxySegments,
            ...(meta.reachedEof ? { reachedEof: true } : {}),
          },
        };
      }
      return {
        sourceUrl: streamPathBuilder(cacheFingerprint),
        sourceTimelineOffset: meta.startSec,
        ...(meta.sourceDisplayWidth ? { sourceDisplayWidth: meta.sourceDisplayWidth } : {}),
        ...(meta.sourceDisplayHeight ? { sourceDisplayHeight: meta.sourceDisplayHeight } : {}),
        sourcePrep: {
          status: 'ready',
          rangeKey,
          coveredStartSec: meta.startSec,
          coveredEndSec: meta.endSec,
          ...(meta.reachedEof ? { reachedEof: true } : {}),
        },
      };
    };

    const lookupCache = async (): Promise<ResolveResult | null> => {
      const exactMeta = this.getMatchingMeta(fingerprint, workspaceScope, url, false);
      if (exactMeta && isStitchedCacheMeta(exactMeta)) {
        const exact = await this.revalidateCachedEntry(fingerprint, workspaceScope, url, false);
        if (
          exact &&
          exact.meta.proxySegments &&
          (exact.meta.reachedEof || areSegmentsCoveredByProxyMap(segments, exact.meta.proxySegments))
        ) {
          return cacheHit(fingerprint, exact.filePath, exact.meta);
        }
      }

      const stitchedCandidates = Array.from(this.cacheIndex)
        .filter(
          ([, meta]) =>
            isStitchedCacheMeta(meta) &&
            meta.secondaryClipId === undefined &&
            this.matchesScopedMeta(meta, workspaceScope, url, false) &&
            areSegmentsCoveredByProxyMap(segments, meta.proxySegments),
        )
        .sort(([, a], [, b]) => a.durationSec - b.durationSec);
      for (const [candidate] of stitchedCandidates) {
        const verified = await this.revalidateCachedEntry(candidate, workspaceScope, url, false);
        if (
          verified &&
          verified.meta.proxySegments &&
          areSegmentsCoveredByProxyMap(segments, verified.meta.proxySegments)
        ) {
          return cacheHit(candidate, verified.filePath, verified.meta);
        }
      }

      const windowCandidates = Array.from(this.cacheIndex)
        .filter(
          ([, meta]) =>
            !isStitchedCacheMeta(meta) &&
            meta.secondaryClipId === undefined &&
            this.matchesScopedMeta(meta, workspaceScope, url, false) &&
            covers(meta.startSec, meta.endSec, firstStart, lastEnd, meta.reachedEof),
        )
        .sort(([, a], [, b]) => a.endSec - a.startSec - (b.endSec - b.startSec));
      for (const [candidate] of windowCandidates) {
        const verified = await this.revalidateCachedEntry(candidate, workspaceScope, url, false);
        if (
          verified &&
          !isStitchedCacheMeta(verified.meta) &&
          verified.meta.secondaryClipId === undefined &&
          covers(verified.meta.startSec, verified.meta.endSec, firstStart, lastEnd, verified.meta.reachedEof)
        ) {
          return cacheHit(candidate, verified.filePath, verified.meta);
        }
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

    const preparing: ResolveResult = {
      sourceUrl: null,
      sourcePrep: { status: 'preparing', rangeKey },
    };
    const failed = (
      errorCode: ClipEditorSourceErrorCode | undefined,
      error: string | undefined,
    ): ResolveResult => ({
      sourceUrl: null,
      sourcePrep: {
        status: 'failed',
        rangeKey,
        ...(errorCode ? { errorCode } : {}),
        error,
      },
    });
    const stateKey = prepStateKey(clipId, fingerprint);
    const waiter: Waiter = { clipId, userId, fingerprint, rangeKey, boundedSpan: false };
    const flight = Array.from(this.flights).find(([key, candidate]) => {
      if (
        candidate.controller.signal.aborted ||
        candidate.workspaceScope !== workspaceScope ||
        candidate.url !== url ||
        candidate.secondaryClipId !== undefined
      ) {
        return false;
      }
      if (key === fingerprint) return true;
      if (candidate.segments) {
        return segments.every((req) =>
          candidate.segments!.some(
            (cov) => cov.startSec <= req.startSec + 0.05 && cov.endSec >= req.endSec - 0.05,
          ),
        );
      }
      return covers(candidate.startSec, candidate.endSec, firstStart, lastEnd);
    })?.[1];
    if (flight) {
      if (this.slots.get(slot) !== flight) this.detachSlot(slot);
      this.slots.set(slot, flight);
      flight.waiters.set(slot, waiter);
      return preparing;
    }
    this.detachSlot(slot);
    const current = this.states.get(stateKey);
    if (current?.userId === userId && current.rangeKey === rangeKey && current.status === 'failed') {
      if (!retry) return failed(current.errorCode, current.error);
      this.states.delete(stateKey);
    }
    if (
      this.flights.has(fingerprint) ||
      this.flights.size >= MAX_CONCURRENT ||
      Array.from(this.flights.values()).filter((f) => f.userId === userId).length >=
        MAX_CONCURRENT_PER_USER
    ) {
      return preparing;
    }

    this.states.delete(stateKey);
    const next: FingerprintFlight = {
      workspaceScope,
      userId,
      url,
      startSec: firstStart,
      endSec: lastEnd,
      segments,
      boundedSpan: false,
      runId: randomUUID(),
      waiters: new Map([[slot, waiter]]),
      controller: new AbortController(),
    };
    this.flights.set(fingerprint, next);
    this.slots.set(slot, next);
    void this.runPrepare(fingerprint, next).then((outcome) => {
      this.flights.delete(fingerprint);
      for (const [key, bound] of Array.from(next.waiters)) {
        this.slots.delete(key);
        if (outcome.ok) continue;
        if (outcome.cancelled) continue;
        this.states.set(prepStateKey(bound.clipId, bound.fingerprint), {
          clipId: bound.clipId,
          userId: bound.userId,
          fingerprint: bound.fingerprint,
          rangeKey: bound.rangeKey,
          status: 'failed',
          errorCode: outcome.errorCode,
          error: editorSourceErrorMessage(outcome.errorCode),
          updatedAt: Date.now(),
        });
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

    let clientClosed = isResponseDisconnected(res);
    const onPrematureClose = () => {
      clientClosed = true;
    };
    if (!clientClosed && typeof res.once === 'function') {
      res.once('close', onPrematureClose);
    }
    let handle: FileHandle | undefined;
    let handedOff = false;
    try {
      if (clientClosed || isResponseDisconnected(res)) return;
      const opened = await this.openValidatedCacheStream(fingerprint, workspaceScope, state.url, boundedSpan);
      if (!opened) {
        this.states.delete(stateKey);
        throw new NotFoundException('Video sumber editor tidak tersedia.');
      }
      handle = opened.handle;
      const { size } = opened;
      if (clientClosed || isResponseDisconnected(res)) return;

      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader('Content-Type', 'video/mp4');

      if (!rangeHeader) {
        res.setHeader('Content-Length', size);
        handedOff = this.handoffStreamHandle(handle, res, () => clientClosed);
        return;
      }

      const range = parseRange(rangeHeader, size);
      if (range === 'invalid') {
        res.setHeader('Content-Range', `bytes */${size}`);
        res.status(416).end();
        return;
      }
      if (!range) {
        res.setHeader('Content-Length', size);
        handedOff = this.handoffStreamHandle(handle, res, () => clientClosed);
        return;
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
      res.setHeader('Content-Length', range.end - range.start + 1);
      handedOff = this.handoffStreamHandle(handle, res, () => clientClosed, range.start, range.end);
    } finally {
      if (typeof res.removeListener === 'function') {
        res.removeListener('close', onPrematureClose);
      }
      if (handle && !handedOff) {
        await handle.close().catch(() => undefined);
      }
    }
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
  ): Promise<PrepareOutcome> {
    const { runId, url, startSec, endSec, segments, secondaryClipId, boundedSpan, controller, userId, workspaceScope } = flight;
    const { signal } = controller;
    let stagingDir: string | undefined;
    let removed = false;
    try {
      const staging = await this.prepareStagingDirectory(runId);
      stagingDir = staging.absolute;
      const cookies = await this.ytdlpCookies?.payload(userId);
      if (signal.aborted) return { ok: false, cancelled: true, errorCode: 'download_failed' };
      const job = await this.queue.add('editor-source', {
        editorSourceCacheScope: workspaceScope,
        url,
        startSec,
        endSec,
        ...(segments ? { segments } : {}),
        outPath: staging.outPath,
        ...cookies,
      }, {
        jobId: `editor-source-${runId}`,
        attempts: 1,
        removeOnComplete: { age: 3600 },
        removeOnFail: { age: 3600 },
      });
      flight.job = job;
      const waitMs = editorSourceWorkerWaitMs(startSec, endSec, segments);
      let cancelWait: () => void = () => undefined;
      try {
        const cancelled = new Promise<{ kind: 'cancelled' }>((resolve) => {
          cancelWait = () => resolve({ kind: 'cancelled' });
          signal.addEventListener('abort', cancelWait, { once: true });
          if (signal.aborted) cancelWait();
        });
        const waited = await Promise.race([cancelled, this.waitEditorSourceResult(job, staging.outPath, waitMs)]);
        if (signal.aborted || waited.kind === 'cancelled') {
          return { ok: false, cancelled: true, errorCode: 'download_failed' };
        }
        if (waited.kind === 'failed') {
          return { ok: false, errorCode: waited.errorCode };
        }
        const result = waited.result;
        if (!validEditorDimensions(result.width, result.height)) {
          return { ok: false, errorCode: 'download_failed' };
        }
        const stagedAbsolute = await resolveExistingMediaFile(this.config.clipsDir, staging.outPath);
        if (!stagedAbsolute || (await stat(stagedAbsolute)).size === 0) {
          return { ok: false, errorCode: 'download_failed' };
        }

        const durationSec = result.durationSec;
        const reachedEof = result.reachedEof === true;
        const expectedDurationSec = segments
          ? editorSegmentsTotalDurationSec(segments)
          : endSec - startSec;
        if (!reachedEof && durationSec + BOUNDED_DURATION_TOLERANCE_SEC < expectedDurationSec) {
          this.logger.warn(`Editor source ${fingerprint} ditolak (truncated: ${durationSec}s < ${expectedDurationSec}s)`);
          return { ok: false, errorCode: 'truncated' };
        }

        const cacheRoot = await ensureMediaDirectory(this.config.clipsDir, 0o1777, EDITOR_SOURCE_BUCKET, CACHE_DIR);
        const keyStartSec = roundSec(startSec);
        const keyEndSec = roundSec(endSec);
        let meta: CacheMeta;
        if (segments) {
          if (!isValidEditorProxySegmentMap(result.proxySegments) || result.proxySegments.length < 2) {
            return { ok: false, errorCode: 'download_failed' };
          }
          const lastProxy = result.proxySegments[result.proxySegments.length - 1];
          meta = {
            workspaceScope,
            url,
            startSec: keyStartSec,
            endSec: Math.max(keyStartSec + 0.001, roundSec(lastProxy.sourceEndSec)),
            keySegments: segments.map((s) => ({ startSec: roundSec(s.startSec), endSec: roundSec(s.endSec) })),
            proxySegments: [...result.proxySegments],
            ...(result.sourceDisplayPreEncode === true && result.sourceDisplayWidth && result.sourceDisplayHeight
              ? {
                  sourceDisplayWidth: result.sourceDisplayWidth,
                  sourceDisplayHeight: result.sourceDisplayHeight,
                  sourceDisplayPreEncode: true,
                }
              : {}),
            durationSec,
            reachedEof,
            eofVerified: true,
          };
        } else {
          meta = {
            workspaceScope,
            ...(secondaryClipId ? { secondaryClipId } : {}),
            url,
            startSec: keyStartSec,
            endSec: roundSec(Math.min(endSec, startSec + durationSec)),
            keyStartSec,
            keyEndSec,
            ...(result.sourceDisplayPreEncode === true && result.sourceDisplayWidth && result.sourceDisplayHeight
              ? {
                  sourceDisplayWidth: result.sourceDisplayWidth,
                  sourceDisplayHeight: result.sourceDisplayHeight,
                  sourceDisplayPreEncode: true,
                }
              : {}),
            durationSec,
            reachedEof,
            eofVerified: true,
          };
        }
        if (meta.endSec <= meta.startSec || !matchesDirectoryFingerprint(fingerprint, meta)) {
          return { ok: false, errorCode: 'invalid_range' };
        }
        if (boundedSpan && !withinBoundedCacheSpan(meta)) {
          return { ok: false, errorCode: 'invalid_range' };
        }
        const published = await this.publishCacheEntry(cacheRoot, fingerprint, stagedAbsolute, meta, boundedSpan, signal);
        if (!published) {
          return { ok: false, cancelled: signal.aborted, errorCode: 'download_failed' };
        }
        return { ok: true, meta: published };
      } finally {
        signal.removeEventListener('abort', cancelWait);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const errorCode = classifyEditorSourceFailure(reason);
      const detail = error instanceof ServiceUnavailableException ? `: ${error.message}` : '';
      this.logger.warn(`Editor source ${fingerprint} gagal (${errorCode})${detail}`);
      return { ok: false, errorCode };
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
      const persistedMeta = toStoredCacheMeta(meta);
      await copyFile(stagedAbsolute, tempVideo);
      await chmod(tempVideo, 0o644);
      await writeFile(tempMeta, JSON.stringify(persistedMeta), { mode: 0o644 });
      await chmod(tempMeta, 0o644);
      if (signal.aborted) return null;

      const targetDir = path.join(cacheRoot, fingerprint);
      if (await tryRenameUnoccupied(tempDir, targetDir)) {
        cleanupTemp = false;
      } else {
        const winner = await this.adoptValidatedConflictWinner(cacheRoot, fingerprint, meta, boundedSpan);
        if (winner) return winner;

        const stale = await this.readEvictablePreUpgradeDir(fingerprint, meta);
        if (!stale) {
          throw new ServiceUnavailableException('editor_source_publish_conflict');
        }
        const staleTarget = path.join(stale.cacheRoot, fingerprint);
        const evictDir = path.join(stale.cacheRoot, `.evict-${randomUUID()}`);
        let removeEvicted = false;
        try {
          const currentStat = await lstat(staleTarget).catch(() => null);
          if (currentStat && !currentStat.isSymbolicLink()
            && currentStat.dev === stale.dirStat.dev && currentStat.ino === stale.dirStat.ino) {
            try {
              await rename(staleTarget, evictDir);
              removeEvicted = true;
              const movedStat = await lstat(evictDir).catch(() => null);
              if (!movedStat || movedStat.dev !== stale.dirStat.dev || movedStat.ino !== stale.dirStat.ino) {
                await rename(evictDir, staleTarget).catch(() => undefined);
                removeEvicted = false;
                const swappedWinner = await this.adoptValidatedConflictWinner(cacheRoot, fingerprint, meta, boundedSpan);
                if (swappedWinner) return swappedWinner;
                throw new ServiceUnavailableException('editor_source_publish_conflict');
              }
              this.evictCacheFingerprint(fingerprint);
            } catch (evictError) {
              if (evictError instanceof ServiceUnavailableException) throw evictError;
              const evictCode = (evictError as NodeJS.ErrnoException)?.code;
              if (evictCode !== 'ENOENT') {
                throw new ServiceUnavailableException('editor_source_publish_conflict');
              }
            }
          }
          if (await tryRenameUnoccupied(tempDir, targetDir)) {
            cleanupTemp = false;
          } else {
            const retryWinner = await this.adoptValidatedConflictWinner(cacheRoot, fingerprint, meta, boundedSpan);
            if (retryWinner) return retryWinner;
            throw new ServiceUnavailableException('editor_source_publish_conflict');
          }
        } finally {
          if (removeEvicted) {
            await rm(evictDir, { recursive: true, force: true }).catch(() => undefined);
          }
        }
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

  private evictCacheFingerprint(fingerprint: string): void {
    this.cacheIndex.delete(fingerprint);
    for (const [key, state] of this.states) {
      if (state.status === 'ready' && state.fingerprint === fingerprint) {
        this.states.delete(key);
      }
    }
  }

  private async adoptValidatedConflictWinner(
    cacheRoot: string,
    fingerprint: string,
    meta: CacheMeta,
    boundedSpan: boolean,
  ): Promise<CacheMeta | null> {
    const winner = await this.openValidatedGeneration(fingerprint, false, false);
    if (winner && this.matchesScopedMeta(winner.meta, meta.workspaceScope!, meta.url, false)) {
      if (meta.keySegments) {
        if (
          !winner.meta.proxySegments ||
          (!winner.meta.reachedEof && !areSegmentsCoveredByProxyMap(meta.keySegments, winner.meta.proxySegments))
        ) {
          return null;
        }
        await this.recordCacheRootMtime(cacheRoot);
        return winner.meta;
      }
      if (isStitchedCacheMeta(winner.meta)) {
        return null;
      }
      const reqStart = meta.keyStartSec ?? meta.startSec;
      const reqEnd = meta.keyEndSec ?? meta.endSec;
      if (!covers(winner.meta.startSec, winner.meta.endSec, reqStart, reqEnd, winner.meta.reachedEof)) {
        return null;
      }
      if (boundedSpan && !withinBoundedCacheSpan(winner.meta)) {
        throw new ServiceUnavailableException('editor_source_duration_exceeded');
      }
      await this.recordCacheRootMtime(cacheRoot);
      return winner.meta;
    }
    return null;
  }

  private async readEvictablePreUpgradeDir(
    fingerprint: string,
    expectedMeta: CacheMeta,
  ): Promise<{ cacheRoot: string; entryDir: string; dirStat: Awaited<ReturnType<typeof lstat>> } | null> {
    const before = await this.resolveCacheEntryDir(fingerprint);
    if (!before) return null;

    const metaPath = path.join(before.entryDir, 'meta.json');
    const videoPath = path.join(before.entryDir, 'source.mp4');
    const [metaLstatBefore, videoLstatBefore] = await Promise.all([
      lstat(metaPath).catch(() => null),
      lstat(videoPath).catch(() => null),
    ]);
    if (!metaLstatBefore || metaLstatBefore.isSymbolicLink() || !metaLstatBefore.isFile()
      || !videoLstatBefore || videoLstatBefore.isSymbolicLink()
      || !videoLstatBefore.isFile() || videoLstatBefore.size <= 0) {
      return null;
    }
    const metaHandle = await open(metaPath, OPEN_NOFOLLOW_FLAGS).catch(() => null);
    if (!metaHandle) return null;
    let existingMeta: CacheMeta | null = null;
    let metaDev = 0;
    let metaIno = 0;
    try {
      const metaFstat = await metaHandle.stat();
      if (!metaFstat.isFile() || metaFstat.dev !== metaLstatBefore.dev || metaFstat.ino !== metaLstatBefore.ino) {
        return null;
      }
      metaDev = metaFstat.dev;
      metaIno = metaFstat.ino;
      const rawText = await metaHandle.readFile({ encoding: 'utf8' });
      existingMeta = parseCacheMeta(JSON.parse(rawText) as unknown);
    } catch {
      existingMeta = null;
    } finally {
      await metaHandle.close().catch(() => undefined);
    }
    if (!existingMeta || !isPreUpgradeSameOwnerMeta(existingMeta, expectedMeta)) {
      return null;
    }
    const videoHandle = await open(videoPath, OPEN_NOFOLLOW_FLAGS).catch(() => null);
    if (!videoHandle) return null;
    let videoDev = 0;
    let videoIno = 0;
    try {
      const videoFstat = await videoHandle.stat();
      if (!videoFstat.isFile() || videoFstat.size <= 0
        || videoFstat.dev !== videoLstatBefore.dev || videoFstat.ino !== videoLstatBefore.ino) {
        return null;
      }
      videoDev = videoFstat.dev;
      videoIno = videoFstat.ino;
    } catch {
      return null;
    } finally {
      await videoHandle.close().catch(() => undefined);
    }
    const [afterDir, metaLstatAfter, videoLstatAfter] = await Promise.all([
      this.resolveCacheEntryDir(fingerprint),
      lstat(metaPath).catch(() => null),
      lstat(videoPath).catch(() => null),
    ]);
    if (!afterDir
      || afterDir.dirStat.dev !== before.dirStat.dev || afterDir.dirStat.ino !== before.dirStat.ino
      || !metaLstatAfter || metaLstatAfter.isSymbolicLink() || !metaLstatAfter.isFile()
      || metaLstatAfter.dev !== metaDev || metaLstatAfter.ino !== metaIno
      || !videoLstatAfter || videoLstatAfter.isSymbolicLink() || !videoLstatAfter.isFile()
      || videoLstatAfter.size <= 0
      || videoLstatAfter.dev !== videoDev || videoLstatAfter.ino !== videoIno) {
      return null;
    }
    return afterDir;
  }

  private async resolveBucketSubdir(subdir: string): Promise<string | null> {
    try {
      const root = await realpath(this.config.clipsDir);
      const bucket = path.join(root, EDITOR_SOURCE_BUCKET);
      const bucketStat = await lstat(bucket);
      if (bucketStat.isSymbolicLink() || !bucketStat.isDirectory()) return null;
      const target = path.join(bucket, subdir);
      const targetStat = await lstat(target);
      if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) return null;
      return target;
    } catch {
      return null;
    }
  }

  private async resolveCacheRoot(): Promise<string | null> {
    return this.resolveBucketSubdir(CACHE_DIR);
  }

  private async resolveStagingRoot(): Promise<string | null> {
    return this.resolveBucketSubdir(STAGING_DIR);
  }

  private async resolveCacheEntryDir(
    fingerprint: string,
  ): Promise<{ cacheRoot: string; entryDir: string; dirStat: Awaited<ReturnType<typeof lstat>> } | null> {
    if (!isCacheEntryName(fingerprint)) return null;
    const cacheRoot = await this.resolveCacheRoot();
    if (!cacheRoot) return null;
    const entryDir = path.join(cacheRoot, fingerprint);
    if (path.relative(cacheRoot, entryDir) !== fingerprint) return null;
    const dirStat = await lstat(entryDir).catch(() => null);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    return { cacheRoot, entryDir, dirStat };
  }

  private async openValidatedGeneration(
    fingerprint: string,
    keepVideoOpen: boolean,
    deleteExpired: boolean,
  ): Promise<{ meta: CacheMeta; filePath: string; absolutePath: string; size: number; dev: number; ino: number; mtimeMs: number; handle?: FileHandle } | null> {
    const before = await this.resolveCacheEntryDir(fingerprint);
    if (!before) {
      this.evictCacheFingerprint(fingerprint);
      return null;
    }

    const metaPath = path.join(before.entryDir, 'meta.json');
    const metaLstatBefore = await lstat(metaPath).catch(() => null);
    if (!metaLstatBefore || metaLstatBefore.isSymbolicLink() || !metaLstatBefore.isFile()) {
      this.evictCacheFingerprint(fingerprint);
      return null;
    }
    const metaHandle = await open(metaPath, OPEN_NOFOLLOW_FLAGS).catch(() => null);
    if (!metaHandle) {
      this.evictCacheFingerprint(fingerprint);
      return null;
    }
    let meta: CacheMeta | null = null;
    let metaIno = 0;
    let metaDev = 0;
    try {
      const metaFstat = await metaHandle.stat();
      if (!metaFstat.isFile() || metaFstat.dev !== metaLstatBefore.dev || metaFstat.ino !== metaLstatBefore.ino) {
        this.evictCacheFingerprint(fingerprint);
        return null;
      }
      metaDev = metaFstat.dev;
      metaIno = metaFstat.ino;
      const rawText = await metaHandle.readFile({ encoding: 'utf8' });
      meta = parseCacheMeta(JSON.parse(rawText) as unknown);
    } catch {
      meta = null;
    } finally {
      await metaHandle.close().catch(() => undefined);
    }
    if (!meta || !matchesDirectoryFingerprint(fingerprint, meta)) {
      this.evictCacheFingerprint(fingerprint);
      return null;
    }

    const videoPath = path.join(before.entryDir, 'source.mp4');
    const videoLstatBefore = await lstat(videoPath).catch(() => null);
    if (!videoLstatBefore || videoLstatBefore.isSymbolicLink() || !videoLstatBefore.isFile()) {
      this.evictCacheFingerprint(fingerprint);
      return null;
    }
    const videoHandle = await open(videoPath, OPEN_NOFOLLOW_FLAGS).catch(() => null);
    if (!videoHandle) {
      this.evictCacheFingerprint(fingerprint);
      return null;
    }
    let keepHandle = false;
    try {
      const videoFstat = await videoHandle.stat();
      if (!videoFstat.isFile() || videoFstat.size === 0
        || videoFstat.dev !== videoLstatBefore.dev || videoFstat.ino !== videoLstatBefore.ino) {
        this.evictCacheFingerprint(fingerprint);
        return null;
      }

      const [afterDir, metaLstatAfter, videoLstatAfter] = await Promise.all([
        this.resolveCacheEntryDir(fingerprint),
        lstat(metaPath).catch(() => null),
        lstat(videoPath).catch(() => null),
      ]);
      if (!afterDir
        || afterDir.dirStat.dev !== before.dirStat.dev || afterDir.dirStat.ino !== before.dirStat.ino
        || !metaLstatAfter || metaLstatAfter.isSymbolicLink()
        || metaLstatAfter.dev !== metaDev || metaLstatAfter.ino !== metaIno
        || !videoLstatAfter || videoLstatAfter.isSymbolicLink()
        || videoLstatAfter.dev !== videoFstat.dev || videoLstatAfter.ino !== videoFstat.ino) {
        this.evictCacheFingerprint(fingerprint);
        return null;
      }

      if (Date.now() - videoFstat.mtimeMs > CACHE_TTL_MS) {
        this.evictCacheFingerprint(fingerprint);
        if (deleteExpired) {
          await videoHandle.close().catch(() => undefined);
          const current = await this.resolveCacheEntryDir(fingerprint);
          if (current && current.dirStat.dev === before.dirStat.dev && current.dirStat.ino === before.dirStat.ino) {
            await rm(current.entryDir, { recursive: true, force: true }).catch(() => undefined);
          }
        }
        return null;
      }

      this.cacheIndex.set(fingerprint, meta);
      if (keepVideoOpen) {
        keepHandle = true;
        return {
          meta,
          filePath: cacheFilePath(fingerprint),
          absolutePath: videoPath,
          size: videoFstat.size,
          dev: videoFstat.dev,
          ino: videoFstat.ino,
          mtimeMs: videoFstat.mtimeMs,
          handle: videoHandle,
        };
      }
      return {
        meta,
        filePath: cacheFilePath(fingerprint),
        absolutePath: videoPath,
        size: videoFstat.size,
        dev: videoFstat.dev,
        ino: videoFstat.ino,
        mtimeMs: videoFstat.mtimeMs,
      };
    } catch {
      this.evictCacheFingerprint(fingerprint);
      return null;
    } finally {
      if (!keepHandle) {
        await videoHandle.close().catch(() => undefined);
      }
    }
  }

  private async revalidateCachedEntry(
    fingerprint: string,
    workspaceScope: string,
    url: string,
    boundedSpan: boolean,
  ): Promise<{ filePath: string; meta: CacheMeta } | null> {
    const verified = await this.openValidatedGeneration(fingerprint, false, true);
    if (!verified || !this.matchesScopedMeta(verified.meta, workspaceScope, url, boundedSpan)) {
      return null;
    }
    return { filePath: verified.filePath, meta: verified.meta };
  }

  private async openValidatedCacheStream(
    fingerprint: string,
    workspaceScope: string,
    expectedUrl: string,
    boundedSpan: boolean,
  ): Promise<{ handle: FileHandle; size: number } | null> {
    const opened = await this.openValidatedGeneration(fingerprint, true, false);
    if (!opened?.handle) return null;
    if (!this.matchesScopedMeta(opened.meta, workspaceScope, expectedUrl, boundedSpan)) {
      await opened.handle.close().catch(() => undefined);
      return null;
    }
    return { handle: opened.handle, size: opened.size };
  }

  private async hydrateCacheEntry(fingerprint: string): Promise<void> {
    await this.openValidatedGeneration(fingerprint, false, false);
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
    const cacheRoot = await this.resolveCacheRoot();
    if (!cacheRoot) return false;
    const stats = await lstat(cacheRoot).catch(() => null);
    if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) return false;
    if (!force && this.cacheRootMtimeMs === stats.mtimeMs) return false;
    this.cacheRootMtimeMs = stats.mtimeMs;
    const entries = await readdir(cacheRoot).catch(() => null);
    if (!entries) return false;
    const valid = new Set(entries.filter(isCacheEntryName));
    for (const cached of Array.from(this.cacheIndex.keys())) {
      if (!valid.has(cached)) this.evictCacheFingerprint(cached);
    }
    await Promise.all(
      Array.from(valid)
        .filter((name) => force || !this.cacheIndex.has(name))
        .map((name) => this.hydrateCacheEntry(name)),
    );
    return true;
  }

  private async pruneExpiredCache(): Promise<void> {
    const cacheRoot = await this.resolveCacheRoot();
    if (!cacheRoot) return;
    let entries: string[] = [];
    try {
      entries = await readdir(cacheRoot);
    } catch {
      return;
    }
    const now = Date.now();
    for (const name of entries) {
      if (!name.startsWith('.tmp-') && !name.startsWith('.evict-')) continue;
      const dir = path.join(cacheRoot, name);
      const stats = await lstat(dir).catch(() => null);
      if (stats && !stats.isSymbolicLink() && stats.isDirectory() && now - stats.mtimeMs > PUBLISH_TEMP_TTL_MS) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    const ranked: { name: string; mtimeMs: number }[] = [];
    for (const name of entries.filter(isCacheEntryName)) {
      const dir = path.join(cacheRoot, name);
      const dirStats = await lstat(dir).catch(() => null);
      if (!dirStats || dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
        this.evictCacheFingerprint(name);
        continue;
      }
      const file = path.join(dir, 'source.mp4');
      const stats = await lstat(file).catch(() => null);
      if (!stats || stats.isSymbolicLink() || !stats.isFile()) {
        this.evictCacheFingerprint(name);
        if (!stats && now - dirStats.mtimeMs > CACHE_TTL_MS) {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
        continue;
      }
      if (now - stats.mtimeMs > CACHE_TTL_MS) {
        this.evictCacheFingerprint(name);
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      ranked.push({ name, mtimeMs: stats.mtimeMs });
    }
    ranked.sort((a, b) => a.mtimeMs - b.mtimeMs);
    while (ranked.length > CACHE_CAP) {
      const drop = ranked.shift();
      if (!drop) break;
      this.evictCacheFingerprint(drop.name);
      await rm(path.join(cacheRoot, drop.name), { recursive: true, force: true }).catch(() => undefined);
    }
    const retained = new Set(ranked.map(({ name }) => name));
    for (const cached of Array.from(this.cacheIndex.keys())) {
      if (!retained.has(cached)) this.evictCacheFingerprint(cached);
    }
    await Promise.all(ranked.filter(({ name }) => !this.cacheIndex.has(name)).map(({ name }) => this.hydrateCacheEntry(name)));
    this.cacheRootMtimeMs = await stat(cacheRoot).then((s) => s.mtimeMs).catch(() => this.cacheRootMtimeMs);
    const stagingRoot = await this.resolveStagingRoot();
    if (!stagingRoot) return;
    const stagingEntries = await readdir(stagingRoot).catch(() => []);
    for (const name of stagingEntries) {
      const dir = path.join(stagingRoot, name);
      const stats = await lstat(dir).catch(() => null);
      if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) continue;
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
    waitMs: number,
  ): Promise<
    | { kind: 'ready'; result: EditorSourceJobResult }
    | { kind: 'failed'; errorCode: ClipEditorSourceErrorCode }
  > {
    try {
      const value = await job.waitUntilFinished(this.events, waitMs);
      const result = asEditorSourceResult(value);
      if (!result || result.file !== stagedRelative) {
        return { kind: 'failed', errorCode: 'download_failed' };
      }
      return { kind: 'ready', result };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (isBullMqWaitTimeout(reason)) {
        this.logger.warn(`Editor source job ${job.id ?? '?'} wait timeout (${waitMs}ms)`);
        await this.flagCancellation(job);
        return { kind: 'failed', errorCode: 'timeout' };
      }
      const errorCode = classifyEditorSourceFailure(reason);
      this.logger.warn(`Editor source job ${job.id ?? '?'} rejected (${errorCode})`);
      return { kind: 'failed', errorCode };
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

  private handoffStreamHandle(
    handle: FileHandle,
    res: Response,
    wasClosed: () => boolean,
    start?: number,
    end?: number,
  ): boolean {
    if (wasClosed() || isResponseDisconnected(res)) {
      return false;
    }
    const file = handle.createReadStream(
      start === undefined ? { autoClose: true } : { autoClose: true, start, end },
    );
    const cleanup = () => {
      if (!file.destroyed) file.destroy();
    };
    res.once('close', cleanup);
    res.once('error', cleanup);
    file.once('close', () => {
      if (typeof res.removeListener === 'function') {
        res.removeListener('close', cleanup);
        res.removeListener('error', cleanup);
      }
    });
    file.on('error', () => {
      if (!res.headersSent) res.status(404).end();
      else res.destroy();
    });
    if (wasClosed() || isResponseDisconnected(res)) {
      cleanup();
      return true;
    }
    file.pipe(res);
    return true;
  }
}

type ResolveResult = {
  sourceUrl: string | null;
  sourceTimelineOffset?: number;
  sourceSegmentMap?: EditorSourceSegmentMap[];
  sourceDisplayWidth?: number;
  sourceDisplayHeight?: number;
  sourcePrep: ClipEditorSourcePrep | null;
};

function roundSec(sec: number): number {
  const r = Math.round(sec * 1000) / 1000;
  return Object.is(r, -0) ? 0 : r;
}

function formatRangeKey(startSec: number, endSec: number): string {
  return `${roundSec(startSec)}:${roundSec(endSec)}`;
}

function covers(start: number, end: number, reqStart: number, reqEnd: number, reachedEof = false): boolean {
  return start <= reqStart + 0.05 && (end >= reqEnd - 0.05 || reachedEof);
}

export function paddedDownloadRange(start: number, end: number, pad = 15, maxSpan = MAX_SECONDARY_EDITOR_SPAN_SEC): [number, number] {
  if (end - start >= maxSpan) return [roundSec(start), roundSec(Math.min(start + 1800, end))];
  const dlStart = Math.max(0, start - pad);
  return [roundSec(dlStart), roundSec(Math.min(dlStart + maxSpan, end + pad))];
}

export function editorSourceWorkerWaitMs(
  startSec: number,
  endSec: number,
  segments?: readonly MediaCutSegment[],
): number {
  const segSpan = segments && segments.length > 0 ? editorSegmentsTotalDurationSec(segments) : NaN;
  const span = Number.isFinite(segSpan) && segSpan > 0
    ? Math.min(1800, segSpan)
    : Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec
      ? Math.min(1800, endSec - startSec)
      : 0;
  const attemptSec = Math.min(1320, Math.max(180, Math.ceil(60 + span * 0.7)));
  return (attemptSec * 2 + 330) * 1000;
}

export function editorSourceErrorMessage(code: ClipEditorSourceErrorCode): string {
  switch (code) {
    case 'timeout':
      return 'Waktu unduh pratinjau sumber habis untuk rentang ini. Coba rentang lebih pendek atau coba lagi.';
    case 'truncated':
      return 'Unduhan pratinjau terhenti sebelum mencakup rentang yang dipilih. Coba lagi untuk mengunduh ulang.';
    case 'live_unsupported':
      return 'Siaran langsung atau rekaman yang belum selesai belum dapat dipratinjau di sini.';
    case 'invalid_range':
      return 'Rentang yang dipilih berada di luar durasi video sumber.';
    case 'download_failed':
    default:
      return PREP_FAIL;
  }
}

export function classifyEditorSourceFailure(reason: string): ClipEditorSourceErrorCode {
  const match = /editor_source_error:kind=([a-z_]+)/.exec(reason);
  if (match) {
    switch (match[1]) {
      case 'timeout':
        return 'timeout';
      case 'truncated':
        return 'truncated';
      case 'live_unsupported':
        return 'live_unsupported';
      case 'invalid_range':
        return 'invalid_range';
      default:
        return 'download_failed';
    }
  }
  if (/editor_source_timeout|timed out before finishing|timed out after/i.test(reason)) {
    return 'timeout';
  }
  if (/editor_source_truncated/i.test(reason)) {
    return 'truncated';
  }
  if (/playable recording|match-filters|does not pass filter/i.test(reason)) {
    return 'live_unsupported';
  }
  if (/editor_source_empty_range|editor_source_duration_exceeded|rentang video sumber tidak valid/i.test(reason)) {
    return 'invalid_range';
  }
  return 'download_failed';
}

function isBullMqWaitTimeout(reason: string): boolean {
  return /timed out before finishing/i.test(reason);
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

export function segmentsFingerprint(
  url: string,
  segments: readonly MediaCutSegment[],
  secondaryClipId?: string,
  workspaceScope?: string,
): string {
  const hash = createHash('sha256')
    .update('stitched-cuts\0')
    .update(url)
    .update('\0')
    .update(formatEditorSegmentsRangeKey(segments))
    .update('\0')
    .update(secondaryClipId ?? '');
  if (workspaceScope) hash.update('\0').update(workspaceScope);
  return hash.digest('hex').slice(0, 32);
}

function isStitchedCacheMeta(meta: CacheMeta): boolean {
  return Boolean(meta.keySegments || meta.proxySegments);
}

function cacheFilePath(fingerprint: string): string {
  return `${EDITOR_SOURCE_BUCKET}/${CACHE_DIR}/${fingerprint}/source.mp4`;
}

function isResponseDisconnected(res: Response): boolean {
  const socket = (res as { socket?: { destroyed?: boolean } | null }).socket;
  return Boolean(
    res.destroyed
    || res.writableEnded
    || (res as { writableFinished?: boolean }).writableFinished
    || (res as { closed?: boolean }).closed
    || socket?.destroyed === true,
  );
}

function isCacheEntryName(name: string): boolean {
  return !name.startsWith('.') && FINGERPRINT_RE.test(name);
}

function withinBoundedFlightSpan(startSec: number, endSec: number): boolean {
  return endSec - startSec <= MAX_SECONDARY_EDITOR_SPAN_SEC + BOUNDED_SPAN_ROUNDING_TOLERANCE_SEC;
}

function withinBoundedCacheSpan(meta: CacheMeta): boolean {
  if (isStitchedCacheMeta(meta)) return false;
  return withinBoundedFlightSpan(meta.startSec, meta.endSec)
    && meta.durationSec <= MAX_SECONDARY_EDITOR_SPAN_SEC + BOUNDED_DURATION_TOLERANCE_SEC;
}

function matchesDirectoryFingerprint(fingerprint: string, meta: CacheMeta): boolean {
  if (!meta.workspaceScope) return false;
  if (isStitchedCacheMeta(meta)) {
    if (!meta.keySegments || !meta.proxySegments || meta.secondaryClipId !== undefined) {
      return false;
    }
    return segmentsFingerprint(meta.url, meta.keySegments, undefined, meta.workspaceScope) === fingerprint;
  }
  const keyStart = meta.keyStartSec ?? meta.startSec;
  const keyEnd = meta.keyEndSec ?? meta.endSec;
  return sourceFingerprint(meta.url, keyStart, keyEnd, meta.secondaryClipId, meta.workspaceScope) === fingerprint;
}

async function tryRenameUnoccupied(tempDir: string, targetDir: string): Promise<boolean> {
  try {
    await lstat(targetDir);
    return false;
  } catch (statError) {
    if ((statError as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw statError;
    }
  }
  try {
    await rename(tempDir, targetDir);
    return true;
  } catch (renameError) {
    const code = (renameError as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST' || code === 'ENOTEMPTY') {
      return false;
    }
    if ((code === 'ENOTDIR' || code === 'EISDIR')
      && await lstat(targetDir).then(() => true, () => false)) {
      return false;
    }
    throw renameError;
  }
}

function toStoredCacheMeta(meta: CacheMeta): Omit<CacheMeta, 'unverifiedShort'> {
  const { unverifiedShort: _ignored, ...stored } = meta;
  return stored;
}

function isPreUpgradeSameOwnerMeta(existing: CacheMeta, expected: CacheMeta): boolean {
  if (isStitchedCacheMeta(existing) || isStitchedCacheMeta(expected)) {
    return false;
  }
  if (!expected.workspaceScope
    || existing.workspaceScope !== expected.workspaceScope
    || existing.url !== expected.url) {
    return false;
  }
  const keyStart = expected.keyStartSec ?? expected.startSec;
  const keyEnd = expected.keyEndSec ?? expected.endSec;
  if (existing.unverifiedShort
    && (existing.secondaryClipId ?? undefined) === (expected.secondaryClipId ?? undefined)) {
    const exStart = existing.keyStartSec ?? existing.startSec;
    const exEnd = existing.keyEndSec ?? existing.endSec;
    return Math.abs(exStart - keyStart) <= BOUNDED_SPAN_ROUNDING_TOLERANCE_SEC
      && Math.abs(exEnd - keyEnd) <= BOUNDED_SPAN_ROUNDING_TOLERANCE_SEC;
  }
  if (existing.keyStartSec !== undefined
    || existing.keyEndSec !== undefined
    || existing.secondaryClipId !== undefined) {
    return false;
  }
  return Math.abs(existing.startSec - keyStart) <= BOUNDED_SPAN_ROUNDING_TOLERANCE_SEC
    && existing.endSec <= keyEnd + BOUNDED_SPAN_ROUNDING_TOLERANCE_SEC;
}

function parseCacheMeta(raw: unknown): CacheMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const meta = raw as Record<string, unknown>;
  if (typeof meta.url !== 'string' || !meta.url
    || (meta.workspaceScope !== undefined && typeof meta.workspaceScope !== 'string')
    || (meta.secondaryClipId !== undefined && (typeof meta.secondaryClipId !== 'string' || !meta.secondaryClipId))
    || (meta.eofVerified !== undefined && typeof meta.eofVerified !== 'boolean')
    || typeof meta.startSec !== 'number' || typeof meta.endSec !== 'number' || typeof meta.durationSec !== 'number'
    || !Number.isFinite(meta.startSec) || !Number.isFinite(meta.endSec) || !Number.isFinite(meta.durationSec)
    || typeof meta.reachedEof !== 'boolean'
    || meta.startSec < 0 || meta.endSec <= meta.startSec || meta.durationSec <= 0) {
    return null;
  }
  const hasKeyStart = meta.keyStartSec !== undefined;
  const hasKeyEnd = meta.keyEndSec !== undefined;
  if (hasKeyStart !== hasKeyEnd) return null;
  const hasKeySegments = meta.keySegments !== undefined;
  const hasProxySegments = meta.proxySegments !== undefined;
  if (hasKeySegments !== hasProxySegments) return null;
  if (hasKeyStart && hasKeySegments) return null;
  if (hasKeySegments) {
    if (meta.secondaryClipId !== undefined || !Array.isArray(meta.keySegments)) return null;
    const normalizedKeySegments = normalizeEditorSourceSegments(meta.keySegments as MediaCutSegment[]);
    if (
      !normalizedKeySegments ||
      normalizedKeySegments.length < 2 ||
      !isValidEditorProxySegmentMap(meta.proxySegments as EditorSourceSegmentMap[]) ||
      (meta.proxySegments as EditorSourceSegmentMap[]).length < 2
    ) {
      return null;
    }
    const proxySegments = (meta.proxySegments as EditorSourceSegmentMap[]).map((seg) => ({
      sourceStartSec: seg.sourceStartSec,
      sourceEndSec: seg.sourceEndSec,
      proxyStartSec: seg.proxyStartSec,
      proxyEndSec: seg.proxyEndSec,
    }));
    const lastProxy = proxySegments[proxySegments.length - 1];
    if (!meta.reachedEof && meta.durationSec + BOUNDED_DURATION_TOLERANCE_SEC < lastProxy.proxyEndSec) {
      return null;
    }
    return {
      ...(meta.workspaceScope !== undefined ? { workspaceScope: meta.workspaceScope } : {}),
      url: meta.url,
      startSec: meta.startSec,
      endSec: meta.endSec,
      keySegments: normalizedKeySegments,
      proxySegments,
      ...(meta.sourceDisplayPreEncode === true && typeof meta.sourceDisplayWidth === 'number' && meta.sourceDisplayWidth > 0 ? { sourceDisplayWidth: meta.sourceDisplayWidth } : {}),
      ...(meta.sourceDisplayPreEncode === true && typeof meta.sourceDisplayHeight === 'number' && meta.sourceDisplayHeight > 0 ? { sourceDisplayHeight: meta.sourceDisplayHeight } : {}),
      ...(meta.sourceDisplayPreEncode === true ? { sourceDisplayPreEncode: true } : {}),
      durationSec: meta.durationSec,
      reachedEof: meta.reachedEof,
      ...(meta.eofVerified === true ? { eofVerified: true } : {}),
    };
  }
  let keyBounds: { keyStartSec: number; keyEndSec: number } | undefined;
  if (hasKeyStart) {
    if (typeof meta.keyStartSec !== 'number' || typeof meta.keyEndSec !== 'number'
      || !Number.isFinite(meta.keyStartSec) || !Number.isFinite(meta.keyEndSec)
      || meta.keyStartSec < 0 || meta.keyEndSec <= meta.keyStartSec
      || roundSec(meta.startSec) !== roundSec(meta.keyStartSec)
      || meta.endSec > roundSec(meta.keyEndSec) + 0.001) {
      return null;
    }
    keyBounds = { keyStartSec: meta.keyStartSec, keyEndSec: meta.keyEndSec };
  }
  const keyStart = keyBounds?.keyStartSec ?? meta.startSec;
  const keyEnd = keyBounds?.keyEndSec ?? meta.endSec;
  const shortUnverified = meta.eofVerified !== true && (
    meta.durationSec + BOUNDED_DURATION_TOLERANCE_SEC < keyEnd - keyStart
    || meta.durationSec + BOUNDED_DURATION_TOLERANCE_SEC < meta.endSec - meta.startSec
  );
  const effectiveEndSec = roundSec(Math.min(meta.endSec, meta.startSec + meta.durationSec));
  if (effectiveEndSec <= meta.startSec) return null;
  return {
    ...(meta.workspaceScope !== undefined ? { workspaceScope: meta.workspaceScope } : {}),
    ...(meta.secondaryClipId !== undefined ? { secondaryClipId: meta.secondaryClipId } : {}),
    url: meta.url,
    startSec: meta.startSec,
    endSec: effectiveEndSec,
    ...keyBounds,
    ...(meta.sourceDisplayPreEncode === true && typeof meta.sourceDisplayWidth === 'number' && meta.sourceDisplayWidth > 0 ? { sourceDisplayWidth: meta.sourceDisplayWidth } : {}),
    ...(meta.sourceDisplayPreEncode === true && typeof meta.sourceDisplayHeight === 'number' && meta.sourceDisplayHeight > 0 ? { sourceDisplayHeight: meta.sourceDisplayHeight } : {}),
    ...(meta.sourceDisplayPreEncode === true ? { sourceDisplayPreEncode: true } : {}),
    durationSec: meta.durationSec,
    reachedEof: shortUnverified ? false : meta.reachedEof,
    ...(meta.eofVerified === true ? { eofVerified: true } : {}),
    ...(shortUnverified ? { unverifiedShort: true } : {}),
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
  const sourceDisplayWidth = (value as { sourceDisplayWidth?: unknown }).sourceDisplayWidth;
  const sourceDisplayHeight = (value as { sourceDisplayHeight?: unknown }).sourceDisplayHeight;
  const sourceDisplayPreEncode = (value as { sourceDisplayPreEncode?: unknown }).sourceDisplayPreEncode;
  const reachedEof = (value as { reachedEof?: unknown }).reachedEof;
  const proxySegments = (value as { proxySegments?: unknown }).proxySegments;
  if (
    typeof file !== 'string'
    || typeof durationSec !== 'number'
    || !Number.isFinite(durationSec)
    || durationSec <= 0
    || typeof width !== 'number'
    || typeof height !== 'number'
    || (reachedEof !== undefined && typeof reachedEof !== 'boolean')
    || (proxySegments !== undefined && !isValidEditorProxySegmentMap(proxySegments as EditorSourceSegmentMap[]))
  ) {
    return null;
  }
  return {
    file,
    durationSec,
    width,
    height,
    ...(typeof sourceDisplayWidth === 'number' && Number.isFinite(sourceDisplayWidth) && sourceDisplayWidth > 0 ? { sourceDisplayWidth } : {}),
    ...(typeof sourceDisplayHeight === 'number' && Number.isFinite(sourceDisplayHeight) && sourceDisplayHeight > 0 ? { sourceDisplayHeight } : {}),
    ...(sourceDisplayPreEncode === true ? { sourceDisplayPreEncode: true } : {}),
    ...(reachedEof !== undefined ? { reachedEof } : {}),
    ...(proxySegments !== undefined ? { proxySegments: [...(proxySegments as EditorSourceSegmentMap[])] } : {}),
  };
}
