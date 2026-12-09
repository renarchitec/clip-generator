export const QUEUE_EVENTS = 'QUEUE_EVENTS';

/**
 * Harus sama dengan QUEUE_NAME di packages/shared/src/index.ts.
 * Paket shared hanya berisi TypeScript, jadi konstanta nilainya tidak bisa
 * di-require saat runtime; yang diimpor dari sana hanya tipe.
 */
export const QUEUE_NAME = 'clip-jobs';
export const CLIP_MERGE_JOB_PREFIX = 'clip-merge-';

export function isClipMergeJobId(id: string): boolean {
  return id.startsWith(CLIP_MERGE_JOB_PREFIX);
}

export function isClipEditorRenderId(id: string): boolean {
  return /^clip-editor-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
}

export function isClipEditorAuxJobId(id: string): boolean {
  return /^clip-editor-(?:captions|composition)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
}

export function abandonedEditorRenderKey(id: string): string {
  return `clip-editor-abandoned:${id}`;
}

export function abandonedEditorCompositionKey(id: string): string {
  return `clip-editor-comp-abandoned:${id}`;
}

/**
 * Antrean terpisah untuk pratinjau momen. Harus sama dengan PREVIEW_QUEUE_NAME
 * di packages/shared/src/index.ts dan worker/clipper/models.py.
 */
export const PREVIEW_QUEUE_NAME = 'previews';

/** Antrean render satu frame untuk pratinjau watermark. */
export const FRAME_QUEUE_NAME = 'clip-frames';

/**
 * Kunci Redis untuk sinyal pembatalan; worker memeriksanya di batas tahap.
 * Harus sama dengan CANCEL_KEY di worker/clipper/models.py.
 */
export function cancelKey(jobId: string): string {
  return `cancel:${jobId}`;
}

/** BullMQ memakai klien ioredis: `SET key value EX ttl`, bukan opsi `{ EX }` node-redis. */
export async function setCancelFlag(client: unknown, jobId: string, ttlSec = 3600): Promise<void> {
  const redis = client as {
    set: (key: string, value: string, ...rest: unknown[]) => Promise<unknown>;
  };
  await redis.set(cancelKey(jobId), '1', 'EX', ttlSec);
}

/**
 * ID BullMQ per siklus eksekusi job. Run pertama memakai UUID job langsung agar
 * kompatibel dengan job lama; run hasil edit memakai `<jobId>_r<runSeq>` agar
 * tidak bertabrakan di Redis dengan run sebelumnya dan tetap valid di BullMQ
 * (BullMQ menolak karakter `:` pada custom jobId).
 */
export function bullJobIdForRun(jobId: string, runSeq: number = 1): string {
  return runSeq <= 1 ? jobId : `${jobId}_r${runSeq}`;
}

/** Ambil UUID job database dari BullMQ jobId (`<uuid>` atau `<uuid>_r<n>`). */
export function parseDbJobId(bullJobId: string): string {
  const match = bullJobId.match(/^(.+?)(?:_r|:r)\d+$/);
  if (match) return match[1];
  const sep = bullJobId.indexOf(':');
  return sep === -1 ? bullJobId : bullJobId.slice(0, sep);
}

/** Awalan nama file klip untuk run ulang agar tidak menimpa klip lama yang dipertahankan. */
export function clipFilePrefixForRun(runSeq: number = 1): string | undefined {
  return runSeq <= 1 ? undefined : `r${runSeq}-`;
}

/** Cek apakah filePath klip berasal dari siklus eksekusi `runSeq` tertentu. */
export function clipBelongsToRun(
  filePath: string | null | undefined,
  runSeq: number = 1,
): boolean {
  if (!filePath) return runSeq <= 1;
  const base = filePath.split('/').pop() ?? filePath;
  const prefix = clipFilePrefixForRun(runSeq);
  if (!prefix) {
    return !/^r\d+-/.test(base);
  }
  return base.startsWith(prefix);
}

/** Hitung sisa klip yang masih diproses pada run aktif saat ini. */
export function computePendingClipsCount(job: {
  status: string;
  mode: string;
  runSeq?: number;
  clipCount?: number;
  ranges?: unknown;
  clips: ReadonlyArray<{ filePath?: string | null; deletedAt?: Date | string | null }>;
}): number {
  if (job.status !== 'queued' && job.status !== 'running') return 0;
  const expected =
    job.mode === 'manual' && Array.isArray(job.ranges) && job.ranges.length > 0
      ? job.ranges.length
      : (job.clipCount ?? 3);
  const runSeq = job.runSeq ?? 1;
  const producedInRun = job.clips.filter((clip) =>
    !clip.deletedAt && clipBelongsToRun(clip.filePath, runSeq),
  ).length;
  return Math.max(0, expected - producedInRun);
}

/**
 * Antrean publikasi ke platform sosial; diproses oleh API (PublishProcessor).
 * Harus sama dengan PUBLISH_QUEUE_NAME di packages/shared/src/index.ts.
 */
export const PUBLISH_QUEUE_NAME = 'publish';

/**
 * Antrean regenerasi caption satu klip; dikonsumsi worker Python (kredensial LLM
 * hanya ada di worker). Harus sama dengan CAPTION_QUEUE_NAME di
 * packages/shared/src/index.ts dan worker/clipper/models.py.
 */
export const CAPTION_QUEUE_NAME = 'captions';

/** Batas tunggu hasil regenerasi caption sebelum API membalas 503 (ms). */
export const CAPTION_WAIT_TIMEOUT_MS = 60_000;
