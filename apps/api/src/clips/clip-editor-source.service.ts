import { InjectQueue } from '@nestjs/bullmq';
import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationShutdown,
  ServiceUnavailableException,
} from '@nestjs/common';
import type {
  ClipEditorSourcePrep,
  EditorSourceJobData,
  EditorSourceJobResult,
} from '@clipper/shared';
import type { Job, Queue, QueueEvents } from 'bullmq';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, rm } from 'node:fs/promises';
import type { Response } from 'express';
import { AppConfig } from '../config/app-config.service';
import { CAPTION_QUEUE_NAME } from '../queue/queue.constants';
import { parseRange } from './clips.service';
import { resolveClipPath } from './clip-path';
import { CAPTION_QUEUE_EVENTS } from './clip-captions.service';
import { resolveExistingMediaFile } from '../media/media-helpers';

const EDITOR_SOURCE_DIR = '.editor-source';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const STATE_TTL_MS = 60 * 60 * 1000;
const STATE_CAP = 200;
const MAX_CONCURRENT = 2;
const WORKER_WAIT_MS = 8 * 60 * 1000;

type PrepState = {
  clipId: string;
  userId: string;
  rangeKey: string;
  status: ClipEditorSourcePrep['status'];
  error?: string;
  filePath?: string;
  updatedAt: number;
  inFlight?: Promise<void>;
};

type ResolveResult = {
  sourceUrl: string | null;
  sourceTimelineOffset?: number;
  sourcePrep: ClipEditorSourcePrep | null;
};

@Injectable()
export class ClipEditorSourceService implements OnApplicationShutdown {
  private readonly logger = new Logger(ClipEditorSourceService.name);
  private readonly states = new Map<string, PrepState>();
  private active = 0;

  constructor(
    private readonly config: AppConfig,
    @InjectQueue(CAPTION_QUEUE_NAME) private readonly queue: Queue<EditorSourceJobData>,
    @Inject(CAPTION_QUEUE_EVENTS) private readonly events: QueueEvents,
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
  ): Promise<ResolveResult> {
    const rangeKey = formatRangeKey(startSec, endSec);
    const cached = await this.readCachedFingerprint(url, startSec, endSec);
    if (cached) {
      this.states.set(clipId, {
        clipId,
        userId,
        rangeKey,
        status: 'ready',
        filePath: cached,
        updatedAt: Date.now(),
      });
      return this.ready(clipId, rangeKey, startSec);
    }

    const current = this.states.get(clipId);
    if (current?.userId === userId && current.rangeKey === rangeKey && current.status === 'ready' && current.filePath) {
      return this.ready(clipId, rangeKey, startSec);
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

    void this.startPrepare(clipId, userId, url, startSec, endSec, rangeKey);
    return { sourceUrl: null, sourceTimelineOffset: startSec, sourcePrep: { status: 'preparing', rangeKey } };
  }

  async stream(
    clipId: string,
    userId: string,
    rangeHeader: string | undefined,
    res: Response,
  ): Promise<void> {
    const state = this.states.get(clipId);
    if (!state || state.userId !== userId || state.status !== 'ready' || !state.filePath) {
      throw new NotFoundException('Video sumber editor tidak tersedia.');
    }
    const absolute = resolveClipPath(this.config.clipsDir, state.filePath);
    if (!absolute) throw new NotFoundException('Video sumber editor tidak tersedia.');
    const stats = await lstat(absolute).catch(() => null);
    if (!stats?.isFile() || stats.size === 0) throw new NotFoundException('Video sumber editor tidak tersedia.');

    const size = stats.size;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('Content-Type', 'video/mp4');

    if (!rangeHeader) {
      res.setHeader('Content-Length', size);
      createReadStream(absolute).pipe(res);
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
      createReadStream(absolute).pipe(res);
      return;
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    res.setHeader('Content-Length', range.end - range.start + 1);
    createReadStream(absolute, { start: range.start, end: range.end }).pipe(res);
  }

  async retryPrepare(
    clipId: string,
    userId: string,
    url: string,
    startSec: number,
    endSec: number,
  ): Promise<ClipEditorSourcePrep> {
    const rangeKey = formatRangeKey(startSec, endSec);
    const cached = await this.readCachedFingerprint(url, startSec, endSec);
    if (cached) {
      this.states.set(clipId, {
        clipId,
        userId,
        rangeKey,
        status: 'ready',
        filePath: cached,
        updatedAt: Date.now(),
      });
      return { status: 'ready', rangeKey };
    }
  void this.startPrepare(clipId, userId, url, startSec, endSec, rangeKey, true);
    return { status: 'preparing', rangeKey };
  }

  private ready(clipId: string, rangeKey: string, startSec: number): ResolveResult {
    return {
      sourceUrl: `/clips/${encodeURIComponent(clipId)}/editor/source`,
      sourceTimelineOffset: startSec,
      sourcePrep: { status: 'ready', rangeKey },
    };
  }

  private startPrepare(
    clipId: string,
    userId: string,
    url: string,
    startSec: number,
    endSec: number,
    rangeKey: string,
    force = false,
  ) {
    this.pruneStates();
    const existing = this.states.get(clipId);
    if (!force && existing?.status === 'preparing' && existing.rangeKey === rangeKey) return;
    if (this.active >= MAX_CONCURRENT) {
      this.states.set(clipId, {
        clipId,
        userId,
        rangeKey,
        status: 'failed',
        error: 'Terlalu banyak unduhan sumber. Coba lagi sebentar.',
        updatedAt: Date.now(),
      });
      return;
    }

    const run = this.runPrepare(clipId, userId, url, startSec, endSec, rangeKey);
    this.states.set(clipId, {
      clipId,
      userId,
      rangeKey,
      status: 'preparing',
      updatedAt: Date.now(),
      inFlight: run,
    });
    void run.catch(() => undefined);
  }

  private async runPrepare(
    clipId: string,
    userId: string,
    url: string,
    startSec: number,
    endSec: number,
    rangeKey: string,
  ): Promise<void> {
    this.active++;
    const fingerprint = sourceFingerprint(url, startSec, endSec);
    const requestDir = `${EDITOR_SOURCE_DIR}/${fingerprint}`;
    const outPath = `${requestDir}/source.mp4`;
  let job: Job<EditorSourceJobData> | undefined;
    try {
      await ensureEditorSourceDir(this.config.clipsDir, requestDir);
      job = await this.queue.add('editor-source', {
        url,
        startSec,
        endSec,
        outPath,
      }, {
        jobId: `editor-source-${randomUUID()}`,
        attempts: 1,
        removeOnComplete: { age: 3600 },
        removeOnFail: { age: 3600 },
      });
      const result = asEditorSourceResult(await job.waitUntilFinished(this.events, WORKER_WAIT_MS));
      if (!result || result.file !== outPath) {
        throw new ServiceUnavailableException('editor_source_invalid');
      }
      const absolute = await resolveExistingMediaFile(this.config.clipsDir, outPath);
      if (!absolute) throw new ServiceUnavailableException('editor_source_missing');
      const stats = await lstat(absolute);
      if (stats.size === 0) throw new ServiceUnavailableException('editor_source_empty');

      this.states.set(clipId, {
        clipId,
        userId,
        rangeKey,
        status: 'ready',
        filePath: outPath,
        updatedAt: Date.now(),
      });
    } catch (error) {
      this.logger.warn(`Editor source ${clipId} gagal: ${String(error)}`);
      await rm(resolveClipPath(this.config.clipsDir, requestDir) ?? '', { recursive: true, force: true }).catch(() => undefined);
      this.states.set(clipId, {
        clipId,
        userId,
        rangeKey,
        status: 'failed',
        error: 'Video sumber asli tidak dapat disiapkan. Coba lagi.',
        updatedAt: Date.now(),
      });
    } finally {
      this.active = Math.max(0, this.active - 1);
      if (job?.getState) {
        const state = await job.getState().catch(() => 'unknown');
        if (state === 'failed' || state === 'completed') void job.remove().catch(() => undefined);
      }
    }
  }

  private async readCachedFingerprint(url: string, startSec: number, endSec: number): Promise<string | null> {
    const rel = `${EDITOR_SOURCE_DIR}/${sourceFingerprint(url, startSec, endSec)}/source.mp4`;
    const absolute = await resolveExistingMediaFile(this.config.clipsDir, rel);
    if (!absolute) return null;
    const stats = await lstat(absolute).catch(() => null);
    if (!stats?.isFile() || stats.size === 0) return null;
    if (Date.now() - stats.mtimeMs > CACHE_TTL_MS) {
      await rm(absolute, { force: true }).catch(() => undefined);
      return null;
    }
    return rel;
  }

  private pruneStates() {
    const now = Date.now();
    for (const [clipId, state] of this.states) {
      if (state.status !== 'preparing' && now - state.updatedAt > STATE_TTL_MS) this.states.delete(clipId);
    }
    for (const [clipId, state] of this.states) {
      if (this.states.size < STATE_CAP) break;
      if (state.status !== 'preparing') this.states.delete(clipId);
    }
  }
}

function formatRangeKey(startSec: number, endSec: number): string {
  const start = Math.round(startSec * 1000) / 1000;
  const end = Math.round(endSec * 1000) / 1000;
  return `${start}:${end}`;
}

function sourceFingerprint(url: string, startSec: number, endSec: number): string {
  const digest = createHash('sha256')
    .update(url)
    .update('\0')
    .update(formatRangeKey(startSec, endSec))
    .digest('hex');
  return digest.slice(0, 32);
}

async function ensureEditorSourceDir(rootDir: string, relativeDir: string): Promise<string> {
  const base = resolveClipPath(rootDir, EDITOR_SOURCE_DIR);
  if (!base) throw new ServiceUnavailableException('editor_source_unavailable');
  await mkdir(base, { recursive: true });
  const target = resolveClipPath(rootDir, relativeDir);
  if (!target || !target.startsWith(base)) throw new ServiceUnavailableException('editor_source_unavailable');
  await mkdir(target, { recursive: true });
  return target;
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