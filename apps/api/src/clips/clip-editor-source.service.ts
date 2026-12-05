import { InjectQueue } from '@nestjs/bullmq';
import { YtdlpCookiesService } from '../ytdlp-cookies/ytdlp-cookies.service';
import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationShutdown,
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
import { createReadStream } from 'node:fs';
import { chmod, copyFile, readdir, rm, stat } from 'node:fs/promises';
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
const STATE_TTL_MS = 60 * 60 * 1000;
const STATE_CAP = 200;
const MAX_CONCURRENT = 2;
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
  updatedAt: number;
};

type FlightResult = { ok: true; filePath: string } | { ok: false };

type FingerprintFlight = {
  promise: Promise<FlightResult>;
  runId: string;
  generation: number;
};

@Injectable()
export class ClipEditorSourceService implements OnApplicationShutdown {
  private readonly logger = new Logger(ClipEditorSourceService.name);
  private readonly states = new Map<string, PrepState>();
  private readonly flights = new Map<string, FingerprintFlight>();
  private active = 0;

  constructor(
    private readonly config: AppConfig,
    @InjectQueue(CAPTION_QUEUE_NAME) private readonly queue: Queue<EditorSourceJobData>,
    @Inject(CAPTION_QUEUE_EVENTS) private readonly events: QueueEvents,
    @Optional() private readonly ytdlpCookies?: YtdlpCookiesService,
  ) {}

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
  ): Promise<ResolveResult> {
    await this.pruneExpiredCache();
    const rangeKey = formatRangeKey(startSec, endSec);
    const fingerprint = sourceFingerprint(url, startSec, endSec, secondaryClipId);
    const cached = await this.readCachedFile(fingerprint);
    const stateKey = prepStateKey(clipId, fingerprint);
    if (cached) {
      this.states.set(stateKey, {
        clipId,
        userId,
        fingerprint,
        rangeKey,
        status: 'ready',
        filePath: cached,
        updatedAt: Date.now(),
      });
      return this.ready(clipId, rangeKey, startSec, fingerprint);
    }

    const current = this.states.get(stateKey);
    if (current?.userId === userId && current.rangeKey === rangeKey && current.status === 'ready') {
      const verified = current.filePath && await this.verifyCacheFile(current.filePath);
      if (verified) return this.ready(clipId, rangeKey, startSec, fingerprint);
      this.states.delete(stateKey);
    }
    if (current?.userId === userId && current.rangeKey === rangeKey && current.status === 'preparing') {
      return { sourceUrl: null, sourceTimelineOffset: startSec, sourcePrep: { status: 'preparing', rangeKey } };
    }
    if (current?.userId === userId && current.rangeKey === rangeKey && current.status === 'failed') {
      return {
        sourceUrl: null,
        sourceTimelineOffset: startSec,
        sourcePrep: { status: 'failed', rangeKey, error: current.error },
      };
    }

    void this.ensurePrepare(clipId, userId, url, startSec, endSec, rangeKey, fingerprint);
    return { sourceUrl: null, sourceTimelineOffset: startSec, sourcePrep: { status: 'preparing', rangeKey } };
  }

  async stream(
    clipId: string,
    fingerprint: string,
    userId: string,
    rangeHeader: string | undefined,
    res: Response,
  ): Promise<void> {
    if (!FINGERPRINT_RE.test(fingerprint)) {
      throw new NotFoundException('Video sumber editor tidak tersedia.');
    }
    const stateKey = prepStateKey(clipId, fingerprint);
    const state = this.states.get(stateKey);
    if (!state || state.userId !== userId || state.fingerprint !== fingerprint
      || state.status !== 'ready' || !state.filePath) {
      throw new NotFoundException('Video sumber editor tidak tersedia.');
    }
    const verified = await this.verifyCacheFile(state.filePath);
    if (!verified) {
      this.states.delete(stateKey);
      throw new NotFoundException('Video sumber editor tidak tersedia.');
    }
    const absolute = verified;
    const stats = await stat(absolute);

    const size = stats.size;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('Content-Type', 'video/mp4');

    if (!rangeHeader) {
      res.setHeader('Content-Length', size);
      this.send(absolute, res);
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
      this.send(absolute, res);
      return;
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    res.setHeader('Content-Length', range.end - range.start + 1);
    this.send(absolute, res, range.start, range.end);
  }

  async retryPrepare(
    clipId: string,
    userId: string,
    url: string,
    startSec: number,
    endSec: number,
    secondaryClipId?: string,
  ): Promise<ClipEditorSourcePrep> {
    const rangeKey = formatRangeKey(startSec, endSec);
    const fingerprint = sourceFingerprint(url, startSec, endSec, secondaryClipId);
    const stateKey = prepStateKey(clipId, fingerprint);
    const cached = await this.readCachedFile(fingerprint);
    if (cached) {
      this.states.set(stateKey, {
        clipId,
        userId,
        fingerprint,
        rangeKey,
        status: 'ready',
        filePath: cached,
        updatedAt: Date.now(),
      });
      return { status: 'ready', rangeKey };
    }
    const current = this.states.get(stateKey);
    if (current?.status === 'preparing' && current.rangeKey === rangeKey) {
      return { status: 'preparing', rangeKey };
    }
    void this.ensurePrepare(clipId, userId, url, startSec, endSec, rangeKey, fingerprint, true);
    return { status: 'preparing', rangeKey };
  }

  /** Exposed for contract tests that assert worker-writable staging modes. */
  async prepareStagingDirectory(runId: string): Promise<{ absolute: string; outPath: string }> {
    const stagingRoot = await ensureMediaDirectory(this.config.clipsDir, 0o755, EDITOR_SOURCE_BUCKET, STAGING_DIR);
    const directory = await ensureMediaDirectory(stagingRoot, 0o1777, runId);
    const outPath = `${EDITOR_SOURCE_BUCKET}/${STAGING_DIR}/${runId}/source.mp4`;
    return { absolute: directory, outPath };
  }

  private ready(clipId: string, rangeKey: string, startSec: number, fingerprint: string): ResolveResult {
    return {
      sourceUrl: editorSourceStreamPath(clipId, fingerprint),
      sourceTimelineOffset: startSec,
      sourcePrep: { status: 'ready', rangeKey },
    };
  }

  private ensurePrepare(
    clipId: string,
    userId: string,
    url: string,
    startSec: number,
    endSec: number,
    rangeKey: string,
    fingerprint: string,
    retry = false,
  ) {
    this.pruneStates();
    const stateKey = prepStateKey(clipId, fingerprint);
    const existingFlight = this.flights.get(fingerprint);
    if (existingFlight) {
      this.states.set(stateKey, {
        clipId,
        userId,
        fingerprint,
        rangeKey,
        status: 'preparing',
        updatedAt: Date.now(),
      });
      void this.bindClipToFlight(clipId, userId, rangeKey, fingerprint, existingFlight.promise);
      return;
    }

    const current = this.states.get(stateKey);
    if (!retry && current?.status === 'preparing' && current.rangeKey === rangeKey) return;

    if (this.active >= MAX_CONCURRENT) {
      this.states.set(stateKey, {
        clipId,
        userId,
        fingerprint,
        rangeKey,
        status: 'failed',
        error: 'Terlalu banyak unduhan sumber. Coba lagi sebentar.',
        updatedAt: Date.now(),
      });
      return;
    }

    const runId = randomUUID();
    const generation = Date.now();
    const promise = this.runPrepare(fingerprint, runId, generation, url, startSec, endSec, userId);
    this.flights.set(fingerprint, { promise, runId, generation });
    this.states.set(stateKey, {
      clipId,
      userId,
      fingerprint,
      rangeKey,
      status: 'preparing',
      updatedAt: Date.now(),
    });
    void this.bindClipToFlight(clipId, userId, rangeKey, fingerprint, promise);
    void promise.finally(() => {
      const flight = this.flights.get(fingerprint);
      if (flight?.runId === runId) this.flights.delete(fingerprint);
    });
  }

  private async bindClipToFlight(
    clipId: string,
    userId: string,
    rangeKey: string,
    fingerprint: string,
    promise: Promise<FlightResult>,
  ) {
    const result = await promise.catch(() => ({ ok: false } as FlightResult));
    const stateKey = prepStateKey(clipId, fingerprint);
    const latest = this.states.get(stateKey);
    if (!latest || latest.userId !== userId) return;
    if (result.ok) {
      this.states.set(stateKey, {
        clipId,
        userId,
        fingerprint,
        rangeKey,
        status: 'ready',
        filePath: result.filePath,
        updatedAt: Date.now(),
      });
      return;
    }
    if (await this.readCachedFile(fingerprint)) {
      const cached = await this.readCachedFile(fingerprint);
      if (cached) {
        this.states.set(stateKey, {
          clipId,
          userId,
          fingerprint,
          rangeKey,
          status: 'ready',
          filePath: cached,
          updatedAt: Date.now(),
        });
        return;
      }
    }
    if (latest.status === 'preparing' && latest.rangeKey === rangeKey) {
      this.states.set(stateKey, {
        ...latest,
        status: 'failed',
        error: 'Video sumber asli tidak dapat disiapkan. Coba lagi.',
        updatedAt: Date.now(),
      });
    }
  }

  private async runPrepare(
    fingerprint: string,
    runId: string,
    generation: number,
    url: string,
    startSec: number,
    endSec: number,
    userId?: string,
  ): Promise<FlightResult> {
    this.active++;
    const cachedBefore = await this.readCachedFile(fingerprint);
    if (cachedBefore) {
      this.active = Math.max(0, this.active - 1);
      return { ok: true, filePath: cachedBefore };
    }

    let job: Job<EditorSourceJobData> | undefined;
    let stagingDir: string | undefined;
    let stagedRelative: string | undefined;
    try {
      const staging = await this.prepareStagingDirectory(runId);
      stagingDir = staging.absolute;
      stagedRelative = staging.outPath;
      job = await this.queue.add('editor-source', {
        url,
        startSec,
        endSec,
        outPath: stagedRelative,
        ...(userId ? ((await this.ytdlpCookies?.payload(userId)) ?? {}) : {}),
      }, {
        jobId: `editor-source-${runId}`,
        attempts: 1,
        removeOnComplete: { age: 3600 },
        removeOnFail: { age: 3600 },
      });
      const result = await this.waitEditorSourceResult(job, stagedRelative);
      if (!result) {
        throw new ServiceUnavailableException('editor_source_timeout');
      }
      if (!validEditorDimensions(result.width, result.height)) {
        throw new ServiceUnavailableException('editor_source_invalid_dimensions');
      }
      const stagedAbsolute = await resolveExistingMediaFile(this.config.clipsDir, stagedRelative);
      if (!stagedAbsolute) throw new ServiceUnavailableException('editor_source_missing');
      const stagedStats = await stat(stagedAbsolute);
      if (stagedStats.size === 0) throw new ServiceUnavailableException('editor_source_empty');

      const cacheRelative = cacheFilePath(fingerprint);
      const cacheDir = await ensureMediaDirectory(
        await ensureMediaDirectory(this.config.clipsDir, 0o755, EDITOR_SOURCE_BUCKET),
        0o755,
        CACHE_DIR,
        fingerprint,
      );
      const cacheAbsolute = path.join(cacheDir, 'source.mp4');
      const flight = this.flights.get(fingerprint);
      if (!flight || flight.generation !== generation) {
        return { ok: false };
      }
      const existing = await resolveExistingMediaFile(this.config.clipsDir, cacheRelative);
      if (!existing) {
        await copyFile(stagedAbsolute, cacheAbsolute);
        await chmod(cacheAbsolute, 0o644);
      }
      const verified = await this.readCachedFile(fingerprint);
      if (!verified) throw new ServiceUnavailableException('editor_source_promote_failed');
      return { ok: true, filePath: verified };
    } catch (error) {
      this.logger.warn(`Editor source ${fingerprint} gagal: ${String(error)}`);
      if (job && typeof job.getState === 'function') {
        const state = await job.getState().catch(() => 'unknown');
        if ((state === 'waiting' || state === 'delayed') && typeof job.remove === 'function') {
          await job.remove().catch(() => undefined);
        }
      }
      return { ok: false };
    } finally {
      if (job) await this.releaseDownloadSlot(job);
      else this.active = Math.max(0, this.active - 1);
      if (stagingDir) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
      if (job && typeof job.getState === 'function') {
        const state = await job.getState().catch(() => 'unknown');
        if ((state === 'completed' || state === 'failed') && typeof job.remove === 'function') {
          void job.remove().catch(() => undefined);
        }
      }
    }
  }

  private async readCachedFile(fingerprint: string): Promise<string | null> {
    const rel = cacheFilePath(fingerprint);
    const absolute = await resolveExistingMediaFile(this.config.clipsDir, rel);
    if (!absolute) return null;
    const stats = await stat(absolute).catch(() => null);
    if (!stats?.isFile() || stats.size === 0) return null;
    if (Date.now() - stats.mtimeMs > CACHE_TTL_MS) {
      await rm(path.dirname(absolute), { recursive: true, force: true }).catch(() => undefined);
      return null;
    }
    return rel;
  }

  private async verifyCacheFile(relative: string): Promise<string | null> {
    const absolute = await resolveExistingMediaFile(this.config.clipsDir, relative);
    if (!absolute) return null;
    const stats = await stat(absolute).catch(() => null);
    return stats?.isFile() && stats.size > 0 ? absolute : null;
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
    const ranked: { name: string; mtimeMs: number }[] = [];
    for (const name of entries) {
      const dir = path.join(cacheRoot, name);
      const file = path.join(dir, 'source.mp4');
      const stats = await stat(file).catch(() => null);
      if (!stats?.isFile()) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      if (Date.now() - stats.mtimeMs > CACHE_TTL_MS) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      ranked.push({ name, mtimeMs: stats.mtimeMs });
    }
    ranked.sort((a, b) => a.mtimeMs - b.mtimeMs);
    while (ranked.length > CACHE_CAP) {
      const drop = ranked.shift();
      if (!drop) break;
      await rm(path.join(cacheRoot, drop.name), { recursive: true, force: true }).catch(() => undefined);
    }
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
      const jobId = job.id;
      if (jobId) {
        await this.queue.client
          .then((client) => setCancelFlag(client, jobId, 3600))
          .catch((error) => {
            this.logger.warn(`Gagal set cancel ${jobId}: ${String(error)}`);
          });
      }
      return null;
    }
  }

  private async releaseDownloadSlot(job: Job<EditorSourceJobData>): Promise<void> {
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
      const jobId = job.id;
      if (jobId) {
        await this.queue.client
          .then((client) => setCancelFlag(client, jobId, 3600))
          .catch((error) => this.logger.warn(`Gagal set ulang cancel ${jobId}: ${String(error)}`));
      }
    }
    this.active = Math.max(0, this.active - 1);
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

  private send(absolutePath: string, res: Response, start?: number, end?: number): void {
    const file = createReadStream(absolutePath, start === undefined ? undefined : { start, end });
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

function formatRangeKey(startSec: number, endSec: number): string {
  const start = Math.round(startSec * 1000) / 1000;
  const end = Math.round(endSec * 1000) / 1000;
  return `${start}:${end}`;
}

export function prepStateKey(clipId: string, fingerprint: string): string {
  return `${clipId}:${fingerprint}`;
}

export function editorSourceStreamPath(clipId: string, fingerprint: string): string {
  return `/clips/${encodeURIComponent(clipId)}/editor/source/${encodeURIComponent(fingerprint)}`;
}

export function sourceFingerprint(url: string, startSec: number, endSec: number, secondaryClipId?: string): string {
  return createHash('sha256')
    .update('exact-cut\0')
    .update(url)
    .update('\0')
    .update(formatRangeKey(startSec, endSec))
    .update('\0')
    .update(secondaryClipId ?? '')
    .digest('hex').slice(0, 32);
}

function cacheFilePath(fingerprint: string): string {
  return `${EDITOR_SOURCE_BUCKET}/${CACHE_DIR}/${fingerprint}/source.mp4`;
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
  if (typeof file !== 'string' || typeof durationSec !== 'number' || typeof width !== 'number' || typeof height !== 'number') {
    return null;
  }
  return { file, durationSec, width, height };
}