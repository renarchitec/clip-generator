/**
 * Deteksi metadata channel sumber dari URL (oEmbed YouTube/TikTok allowlist +
 * ekstraksi path URL murni tanpa fetch ke host sembarangan agar bebas SSRF).
 */
import {
  normalizeSourceWatermark,
  normalizeSourceWatermarkPlatform,
  type SourceChannelInfo,
  type SourceWatermarkConfig,
} from '@clipper/shared';

const OEMBED_TIMEOUT_MS = 2500;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;

interface CacheEntry {
  info: SourceChannelInfo;
  expiresAt: number;
}

const sourceInfoCache = new Map<string, CacheEntry>();

const EMPTY_INFO: SourceChannelInfo = {
  channelName: null,
  channelUrl: null,
  displayUrl: null,
  platform: null,
  title: null,
};

function cleanText(raw: unknown, maxLen = 120): string | null {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen).trim();
  return cleaned || null;
}

export function formatCleanChannelUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase().replace(/^(?:www|m)\./, '');
    const path = parsed.pathname.replace(/\/+$/, '');
    const combined = path && path !== '/' ? `${host}${path}` : host;
    return cleanText(combined, 120);
  } catch {
    return null;
  }
}

export function canonicalYoutubeWatchUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase().replace(/^(?:www|m)\./, '');
    if (host === 'youtu.be') {
      const id = parsed.pathname.split('/').filter(Boolean)[0];
      return id && /^[\w-]{11}$/.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
    }
    if (host === 'youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
      const id =
        parsed.pathname === '/watch'
          ? parsed.searchParams.get('v')
          : parsed.pathname.match(/^\/(?:shorts|embed|live)\/([^/?]+)/)?.[1];
      return id && /^[\w-]{11}$/.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
    }
  } catch {
    return null;
  }
  return null;
}

function isTiktokUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl.trim()).hostname.toLowerCase().replace(/^(?:www|m)\./, '');
    return host === 'tiktok.com' || host === 'vm.tiktok.com' || host === 'vt.tiktok.com';
  } catch {
    return false;
  }
}

export function parseSourceInfoFromUrl(rawUrl: string): SourceChannelInfo {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ...EMPTY_INFO };
    const host = parsed.hostname.toLowerCase().replace(/^(?:www|m)\./, '');
    const segments = parsed.pathname.split('/').filter(Boolean);

    if (host === 'youtube.com' || host === 'youtu.be' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
      if (segments[0]?.startsWith('@')) {
        const handle = segments[0];
        const channelUrl = `https://www.youtube.com/${handle}`;
        return {
          channelName: cleanText(handle, 120),
          channelUrl,
          displayUrl: formatCleanChannelUrl(channelUrl),
          platform: 'youtube',
          title: null,
        };
      }
      if ((segments[0] === 'channel' || segments[0] === 'c' || segments[0] === 'user') && segments[1]) {
        const channelUrl = `https://www.youtube.com/${segments[0]}/${segments[1]}`;
        return {
          channelName: segments[0] === 'channel' ? null : cleanText(segments[1], 120),
          channelUrl,
          displayUrl: formatCleanChannelUrl(channelUrl),
          platform: 'youtube',
          title: null,
        };
      }
      return { ...EMPTY_INFO, platform: 'youtube' };
    }

    if (host === 'tiktok.com' || host === 'vm.tiktok.com' || host === 'vt.tiktok.com') {
      const handle = segments[0]?.startsWith('@') ? segments[0] : null;
      if (handle) {
        const channelUrl = `https://www.tiktok.com/${handle}`;
        return {
          channelName: cleanText(handle, 120),
          channelUrl,
          displayUrl: formatCleanChannelUrl(channelUrl),
          platform: 'tiktok',
          title: null,
        };
      }
      return { ...EMPTY_INFO, platform: 'tiktok' };
    }

    if (host === 'instagram.com') {
      const first = segments[0];
      const reserved = new Set(['p', 'reel', 'reels', 'tv', 'stories', 'explore', 'accounts', 'share']);
      if (first && !reserved.has(first.toLowerCase())) {
        const channelUrl = `https://www.instagram.com/${first}`;
        return {
          channelName: cleanText(`@${first}`, 120),
          channelUrl,
          displayUrl: formatCleanChannelUrl(channelUrl),
          platform: 'instagram',
          title: null,
        };
      }
      return { ...EMPTY_INFO, platform: 'instagram' };
    }

    if (host === 'twitch.tv') {
      const first = segments[0];
      const reserved = new Set(['videos', 'directory', 'downloads', 'settings', 'clip', 'clips']);
      if (first && !reserved.has(first.toLowerCase())) {
        const channelUrl = `https://www.twitch.tv/${first}`;
        return {
          channelName: cleanText(first, 120),
          channelUrl,
          displayUrl: formatCleanChannelUrl(channelUrl),
          platform: 'twitch',
          title: null,
        };
      }
      return { ...EMPTY_INFO, platform: 'twitch' };
    }

    if (host === 'kick.com') {
      const first = segments[0];
      const reserved = new Set(['video', 'categories', 'browse']);
      if (first && !reserved.has(first.toLowerCase())) {
        const channelUrl = `https://kick.com/${first}`;
        return {
          channelName: cleanText(first, 120),
          channelUrl,
          displayUrl: formatCleanChannelUrl(channelUrl),
          platform: 'kick',
          title: null,
        };
      }
      return { ...EMPTY_INFO, platform: 'kick' };
    }

    if (host === 'x.com' || host === 'twitter.com') {
      const first = segments[0];
      const reserved = new Set(['i', 'home', 'explore', 'search', 'share', 'intent', 'hashtag']);
      if (first && !reserved.has(first.toLowerCase())) {
        const channelUrl = `https://x.com/${first}`;
        return {
          channelName: cleanText(`@${first}`, 120),
          channelUrl,
          displayUrl: formatCleanChannelUrl(channelUrl),
          platform: 'x',
          title: null,
        };
      }
      return { ...EMPTY_INFO, platform: 'x' };
    }

    if (host === 'facebook.com' || host === 'fb.watch') {
      const first = segments[0];
      const reserved = new Set(['watch', 'reel', 'reels', 'share', 'videos', 'video.php', 'story.php']);
      if (host === 'facebook.com' && first && !reserved.has(first.toLowerCase())) {
        const channelUrl = `https://www.facebook.com/${first}`;
        return {
          channelName: cleanText(first, 120),
          channelUrl,
          displayUrl: formatCleanChannelUrl(channelUrl),
          platform: 'facebook',
          title: null,
        };
      }
      return { ...EMPTY_INFO, platform: 'facebook' };
    }

    return { ...EMPTY_INFO, platform: host };
  } catch {
    return { ...EMPTY_INFO };
  }
}

async function fetchJsonWithTimeout(
  endpoint: string,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OEMBED_TIMEOUT_MS);
  try {
    const res = await fetchImpl(endpoint, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    return data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function cacheGet(key: string): SourceChannelInfo | null {
  const entry = sourceInfoCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    sourceInfoCache.delete(key);
    return null;
  }
  return entry.info;
}

function cacheSet(key: string, info: SourceChannelInfo): void {
  if (sourceInfoCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = sourceInfoCache.keys().next().value;
    if (oldest) sourceInfoCache.delete(oldest);
  }
  sourceInfoCache.set(key, { info, expiresAt: Date.now() + CACHE_TTL_MS });
}

export function clearSourceInfoCache(): void {
  sourceInfoCache.clear();
}

export async function fetchSourceChannelInfo(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SourceChannelInfo> {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return { ...EMPTY_INFO };

  const cached = cacheGet(trimmed);
  if (cached) return cached;

  const parsedFallback = parseSourceInfoFromUrl(trimmed);
  let resolved: SourceChannelInfo = parsedFallback;

  const ytWatch = canonicalYoutubeWatchUrl(trimmed);
  if (ytWatch) {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(ytWatch)}&format=json`;
    const body = await fetchJsonWithTimeout(oembedUrl, fetchImpl);
    if (body) {
      const channelName = cleanText(body.author_name, 120) ?? parsedFallback.channelName;
      const channelUrl = cleanText(body.author_url, 240) ?? parsedFallback.channelUrl;
      const displayUrl = formatCleanChannelUrl(channelUrl) ?? parsedFallback.displayUrl;
      const title = cleanText(body.title, 200);
      resolved = {
        channelName,
        channelUrl,
        displayUrl,
        platform: 'youtube',
        title,
      };
    }
  } else if (isTiktokUrl(trimmed)) {
    const oembedUrl = `https://www.tiktok.com/oembed?url=${encodeURIComponent(trimmed)}`;
    const body = await fetchJsonWithTimeout(oembedUrl, fetchImpl);
    if (body) {
      const channelName = cleanText(body.author_name, 120) ?? parsedFallback.channelName;
      const channelUrl = cleanText(body.author_url, 240) ?? parsedFallback.channelUrl;
      const displayUrl = formatCleanChannelUrl(channelUrl) ?? parsedFallback.displayUrl;
      const title = cleanText(body.title, 200);
      resolved = {
        channelName,
        channelUrl,
        displayUrl,
        platform: 'tiktok',
        title,
      };
    }
  }

  // Only cache when we actually resolved something useful (so transient oEmbed blips can recover quickly).
  if (resolved.channelName || resolved.displayUrl) {
    cacheSet(trimmed, resolved);
  }
  return resolved;
}

export async function resolveSourceWatermarkForJob(
  raw: unknown,
  url: string,
  primarySourceKind: 'url' | 'upload' | 'clip',
  fetchImpl: typeof fetch = fetch,
): Promise<SourceWatermarkConfig | null> {
  const normalized = normalizeSourceWatermark(raw, { stripResolved: true });
  if (!normalized) return null;

  const hasHttpUrl = primarySourceKind === 'url' && /^https?:\/\//i.test(url.trim());

  if (normalized.format === 'custom') {
    if (hasHttpUrl && normalized.icon === 'auto') {
      const detectedPlatform = normalizeSourceWatermarkPlatform(parseSourceInfoFromUrl(url).platform);
      return detectedPlatform ? { ...normalized, resolvedPlatform: detectedPlatform } : normalized;
    }
    return normalized;
  }

  if (!hasHttpUrl) {
    return normalized;
  }

  const info = await fetchSourceChannelInfo(url, fetchImpl);
  const resolvedValue =
    normalized.format === 'channel_name'
      ? info.channelName ?? info.displayUrl
      : info.displayUrl ?? info.channelName;
  const resolvedPlatform = normalizeSourceWatermarkPlatform(info.platform);

  return {
    ...normalized,
    ...(resolvedValue ? { resolvedText: resolvedValue } : {}),
    ...(resolvedPlatform ? { resolvedPlatform } : {}),
  };
}
