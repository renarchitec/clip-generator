import { stat } from 'node:fs/promises';
import path from 'node:path';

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
