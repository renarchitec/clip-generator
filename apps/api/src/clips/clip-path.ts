import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, link, lstat, mkdir, open, realpath, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { PrimaryMediaSource } from '@clipper/shared';

async function resolveExistingMediaFile(rootDir: string, relativePath: string): Promise<string | null> {
  if (path.isAbsolute(relativePath) || /[\\:\0]/.test(relativePath) || relativePath.split('/').includes('..')) return null;
  try {
    const [root, absolute] = await Promise.all([realpath(rootDir), realpath(path.join(rootDir, relativePath))]);
    const fromRoot = path.relative(root, absolute);
    if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot) ||
        !(await stat(absolute)).isFile()) return null;
    return absolute;
  } catch {
    return null;
  }
}

async function ensureMediaDirectory(rootDir: string, mode: number, ...components: string[]): Promise<string> {
  if (components.some((part) => !/^[a-z0-9_.-]+$/i.test(part) || part === '.' || part === '..')) {
    throw new Error('Invalid media directory');
  }
  await mkdir(rootDir, { recursive: true });
  let directory = await realpath(rootDir);
  for (const part of components) {
    directory = path.join(directory, part);
    await mkdir(directory, { mode }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const entry = await lstat(directory);
    if (!entry.isDirectory()) throw new Error('Invalid media directory');
    if (mode === 0o1777 && (entry.mode & 0o7777) !== mode) await chmod(directory, mode);
  }
  return directory;
}

export const MERGED_CLIPS_URL = 'Merged clips';
const MERGED_MASTER_DIR = '.merged-masters';
const MASTER_JOB_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const OPEN_NOFOLLOW_READ = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
const publishFlights = new Map<string, Promise<string>>();

export type MergedMasterSource = PrimaryMediaSource & { mergedMaster: true };

export function isMergedMasterSource(source: unknown): source is MergedMasterSource {
  return Boolean(
    source &&
      typeof source === 'object' &&
      !Array.isArray(source) &&
      (source as { mergedMaster?: unknown }).mergedMaster === true,
  );
}

export function isLegacyMergedJob(job: {
  mode?: unknown;
  status?: unknown;
  url?: unknown;
  primarySource?: unknown;
}): boolean {
  return (
    job.mode === 'manual' &&
    job.status === 'done' &&
    job.url === MERGED_CLIPS_URL &&
    job.primarySource == null
  );
}

export function buildMergedMasterSource(durationSec: number): MergedMasterSource {
  return {
    kind: 'clip',
    mergedMaster: true,
    label: MERGED_CLIPS_URL,
    durationSec,
  };
}

export function mergedMasterRelativePath(jobId: string): string | null {
  return MASTER_JOB_ID_RE.test(jobId) ? `${MERGED_MASTER_DIR}/${jobId}.mp4` : null;
}

export async function verifyMergedMasterFile(
  clipsDir: string,
  jobId: string,
): Promise<{ relativePath: string; absolutePath: string; size: number } | null> {
  const relativePath = mergedMasterRelativePath(jobId);
  if (!relativePath) return null;
  const dirStat = await lstat(path.join(clipsDir, MERGED_MASTER_DIR)).catch(() => null);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
  const fileStat = await lstat(path.join(clipsDir, relativePath)).catch(() => null);
  if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size <= 0) {
    return null;
  }
  const absolutePath = await resolveExistingMediaFile(clipsDir, relativePath);
  if (!absolutePath) return null;
  return { relativePath, absolutePath, size: fileStat.size };
}

export async function publishMergedMasterFile(
  clipsDir: string,
  jobId: string,
  sourceRelativePath: string,
): Promise<string> {
  const relativePath = mergedMasterRelativePath(jobId);
  if (!relativePath) throw new NotFoundException('Video sumber editor tidak tersedia.');
  const flightKey = `${path.resolve(clipsDir)}:${jobId}`;
  const active = publishFlights.get(flightKey);
  if (active) return active;

  const task = (async () => {
    const existing = await verifyMergedMasterFile(clipsDir, jobId);
    if (existing) return existing.relativePath;

    const rawSource = resolveClipPath(clipsDir, sourceRelativePath);
    const srcStat = rawSource ? await lstat(rawSource).catch(() => null) : null;
    if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isFile() || srcStat.size <= 0) {
      throw new NotFoundException('Video sumber editor tidak tersedia.');
    }
    const sourceAbsolute = await resolveExistingMediaFile(clipsDir, sourceRelativePath);
    if (!sourceAbsolute) {
      throw new NotFoundException('Video sumber editor tidak tersedia.');
    }

    const mastersDir = await ensureMediaDirectory(clipsDir, 0o755, MERGED_MASTER_DIR);
    const dest = path.join(mastersDir, `${jobId}.mp4`);
    try {
      await link(sourceAbsolute, dest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        const tmp = path.join(mastersDir, `.tmp-${jobId}-${randomUUID()}.mp4`);
        try {
          const inHandle = await open(sourceAbsolute, OPEN_NOFOLLOW_READ);
          try {
            const outHandle = await open(
              tmp,
              fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
              0o644,
            );
            let written = 0;
            try {
              const buf = Buffer.allocUnsafe(64 * 1024);
              for (;;) {
                const { bytesRead } = await inHandle.read(buf, 0, buf.length, null);
                if (bytesRead <= 0) break;
                let offset = 0;
                while (offset < bytesRead) {
                  const { bytesWritten } = await outHandle.write(buf, offset, bytesRead - offset, null);
                  offset += bytesWritten;
                }
                written += bytesRead;
              }
              if (written <= 0) throw new Error('Empty merged master copy');
              await outHandle.sync();
            } finally {
              await outHandle.close();
            }
          } finally {
            await inHandle.close();
          }

          try {
            await link(tmp, dest);
          } catch (linkError) {
            if ((linkError as NodeJS.ErrnoException).code !== 'EEXIST') {
              const destStat = await lstat(dest).catch((err: NodeJS.ErrnoException) =>
                err.code === 'ENOENT' ? 'missing' : null,
              );
              if (destStat === 'missing') {
                await rename(tmp, dest);
              }
            }
          }
        } finally {
          await unlink(tmp).catch(() => undefined);
        }
      }
    }

    const verified = await verifyMergedMasterFile(clipsDir, jobId);
    if (!verified || verified.relativePath !== relativePath) {
      throw new ServiceUnavailableException('Video sumber editor tidak tersedia.');
    }
    return verified.relativePath;
  })();

  publishFlights.set(flightKey, task);
  try {
    return await task;
  } finally {
    if (publishFlights.get(flightKey) === task) publishFlights.delete(flightKey);
  }
}

export async function removeMergedMasterFile(clipsDir: string, jobId: string): Promise<void> {
  const relativePath = mergedMasterRelativePath(jobId);
  if (!relativePath) return;
  const dirStat = await lstat(path.join(clipsDir, MERGED_MASTER_DIR)).catch(() => null);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
  const target = resolveClipPath(clipsDir, relativePath);
  if (!target) return;
  const fileStat = await lstat(target).catch(() => null);
  if (fileStat && !fileStat.isSymbolicLink() && fileStat.isFile()) {
    await unlink(target).catch(() => undefined);
  }
}

/**
 * Resolve `filePath` relatif terhadap `base`, tapi hanya bila hasilnya tetap di
 * dalam `base`. Mengembalikan null bila path mencoba keluar (path traversal).
 */
export function resolveClipPath(
  base: string,
  filePath: string,
): string | null {
  const root = path.resolve(base);
  const target = path.resolve(root, filePath);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  return target;
}

export function hookThumbnailFilePath(clipFilePath: string): string {
  return `${clipFilePath}.hook.png`;
}

export async function findHookThumbnail(base: string, clipFilePath: string) {
  const filePath = hookThumbnailFilePath(clipFilePath);
  const absolutePath = resolveClipPath(base, filePath);
  if (!absolutePath) return null;
  const stats = await stat(absolutePath).catch(() => null);
  return stats?.isFile() && stats.size > 0 ? { filePath, absolutePath, size: stats.size } : null;
}
