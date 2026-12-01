import {
  BadRequestException, Injectable, Logger, ServiceUnavailableException,
} from '@nestjs/common';
import {
  MEDIA_IMAGE_MAX_BYTES,
  type MediaAssetResponse,
  type WebImageOrientation,
  type WebImageProvider,
  type WebImageResult,
  type WebImageSearchResponse,
} from '@clipper/shared';
import { createHash, randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';
import { AppConfig } from '../config/app-config.service';
import type { ImportWebImageDto, SearchWebImagesDto } from './media.dto';
import { ensureMediaDirectory } from './media-helpers';
import { MediaService } from './media.service';

const SEARCH_TIMEOUT_MS = 7_000;
const SEARXNG_TIMEOUT_MS = 6_000;
const DOWNLOAD_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 4;
const WIKIMEDIA_USER_AGENT = 'DartClip/1.0 (https://clipper.rencraft.site; contact@rencraft.site)';
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const WATERMARK_DOMAINS = [
  'gettyimages.',
  'shutterstock.',
  'alamy.',
  'istockphoto.',
  'dreamstime.',
  '123rf.',
  'depositphotos.',
  'vecteezy.',
  'stock.adobe.com',
  'agefotostock.',
  'imago-images.',
];

const UNSUPPORTED_IMAGE_EXT = /\.(svg|ico|gif|bmp|tiff?|avif)(\?.*)?$/i;

export type LookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export function isPublicIpv4(ip: string): boolean {
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b, c] = parts;
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a === 127) return false; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return false; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24
  if (a >= 224) return false; // multicast & reserved
  return true;
}

export function isPublicIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase().split('%')[0];
  if (normalized === '::' || normalized === '::1') return false;
  // IPv4-mapped IPv6: ::ffff:a.b.c.d or ::ffff:xxxx:xxxx
  const mappedDotted = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mappedDotted) return isPublicIpv4(mappedDotted[1]);
  const mappedHex = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isPublicIpv4(v4);
  }
  const firstHextet = normalized.split(':')[0];
  if (!firstHextet) return false; // e.g. ::xxxx
  const value = parseInt(firstHextet, 16);
  if (Number.isNaN(value)) return false;
  if ((value & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((value & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((value & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (normalized.startsWith('2001:db8:')) return false; // documentation
  return true;
}

export function isPublicIp(address: string): boolean {
  const version = net.isIP(address);
  if (version === 4) return isPublicIpv4(address);
  if (version === 6) return isPublicIpv6(address);
  return false;
}

export async function assertSafeExternalUrl(
  rawUrl: string,
  lookup: LookupFn = (host) => dnsLookup(host, { all: true }),
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BadRequestException('URL gambar tidak valid.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BadRequestException('URL gambar harus menggunakan HTTP atau HTTPS.');
  }
  if (parsed.username || parsed.password) {
    throw new BadRequestException('URL gambar tidak boleh memuat kredensial.');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new BadRequestException('Host URL gambar tidak diizinkan.');
  }
  if (net.isIP(host)) {
    if (!isPublicIp(host)) throw new BadRequestException('Alamat IP tujuan tidak diizinkan.');
    return parsed;
  }
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(host);
  } catch {
    throw new BadRequestException('Host URL gambar tidak dapat dijangkau.');
  }
  if (!records.length || records.some((r) => !isPublicIp(r.address))) {
    throw new BadRequestException('Alamat tujuan tidak diizinkan.');
  }
  return parsed;
}

export function parseResolution(raw: unknown): { width?: number; height?: number } {
  if (typeof raw !== 'string') return {};
  const match = raw.match(/(\d{2,5})\s*[x×]\s*(\d{2,5})/i);
  if (!match) return {};
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return {};
  return { width, height };
}

function normalizeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const candidate = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function extractDomain(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return undefined;
  }
}

function isWatermarkedHost(domain: string | undefined, imageUrl: string): boolean {
  const hay = `${domain ?? ''} ${imageUrl}`.toLowerCase();
  return WATERMARK_DOMAINS.some((pattern) => hay.includes(pattern));
}

function stableId(provider: WebImageProvider, imageUrl: string): string {
  return `${provider}_${createHash('sha1').update(imageUrl).digest('hex').slice(0, 12)}`;
}

function cleanTitle(raw: unknown, fallback: string): string {
  const text = typeof raw === 'string'
    ? raw.replace(/^File:/i, '').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  return (text || fallback).slice(0, 120);
}

export function normalizeSearxngResults(payload: unknown, fallbackQuery: string): WebImageResult[] {
  const rawResults = (payload as { results?: unknown[] } | null)?.results;
  if (!Array.isArray(rawResults)) return [];
  const items: WebImageResult[] = [];
  for (const entry of rawResults) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const imageUrl = normalizeHttpUrl(rec.img_src ?? rec.image_url);
    if (!imageUrl || UNSUPPORTED_IMAGE_EXT.test(imageUrl)) continue;
    const thumbnailUrl = normalizeHttpUrl(rec.thumbnail_src ?? rec.thumbnail) ?? imageUrl;
    const sourceUrl = normalizeHttpUrl(rec.url);
    const { width, height } = parseResolution(rec.resolution);
    const sourceDomain = extractDomain(sourceUrl) ?? extractDomain(imageUrl);
    items.push({
      id: stableId('searxng', imageUrl),
      title: cleanTitle(rec.title, fallbackQuery),
      imageUrl,
      thumbnailUrl,
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(sourceDomain ? { sourceDomain } : {}),
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      provider: 'searxng',
    });
  }
  return items;
}

export function normalizeSerperResults(payload: unknown, fallbackQuery: string): WebImageResult[] {
  const rawImages = (payload as { images?: unknown[] } | null)?.images;
  if (!Array.isArray(rawImages)) return [];
  const items: WebImageResult[] = [];
  for (const entry of rawImages) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const imageUrl = normalizeHttpUrl(rec.imageUrl);
    if (!imageUrl || UNSUPPORTED_IMAGE_EXT.test(imageUrl)) continue;
    const thumbnailUrl = normalizeHttpUrl(rec.thumbnailUrl) ?? imageUrl;
    const sourceUrl = normalizeHttpUrl(rec.link);
    const width = typeof rec.imageWidth === 'number' && rec.imageWidth > 0 ? Math.round(rec.imageWidth) : undefined;
    const height = typeof rec.imageHeight === 'number' && rec.imageHeight > 0 ? Math.round(rec.imageHeight) : undefined;
    const sourceDomain =
      (typeof rec.domain === 'string' && rec.domain.trim() ? rec.domain.trim().toLowerCase() : undefined) ??
      extractDomain(sourceUrl) ??
      extractDomain(imageUrl);
    items.push({
      id: stableId('serper', imageUrl),
      title: cleanTitle(rec.title, fallbackQuery),
      imageUrl,
      thumbnailUrl,
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(sourceDomain ? { sourceDomain } : {}),
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      provider: 'serper',
    });
  }
  return items;
}

export function normalizeWikimediaResults(payload: unknown, fallbackQuery: string): WebImageResult[] {
  const pages = (payload as { query?: { pages?: Record<string, unknown> } } | null)?.query?.pages;
  if (!pages || typeof pages !== 'object') return [];
  const items: WebImageResult[] = [];
  for (const page of Object.values(pages)) {
    if (!page || typeof page !== 'object') continue;
    const rec = page as {
      title?: string;
      imageinfo?: Array<{
        url?: string;
        thumburl?: string;
        descriptionurl?: string;
        width?: number;
        height?: number;
        size?: number;
        mime?: string;
      }>;
    };
    const info = rec.imageinfo?.[0];
    if (!info) continue;
    const mime = (info.mime ?? '').toLowerCase();
    if (mime !== 'image/jpeg' && mime !== 'image/png' && mime !== 'image/webp') continue;
    const width = typeof info.width === 'number' ? info.width : undefined;
    const height = typeof info.height === 'number' ? info.height : undefined;
    if ((width && width < 280) || (height && height < 180)) continue;
    const rawOriginal = normalizeHttpUrl(info.url);
    const thumbUrl = normalizeHttpUrl(info.thumburl);
    if (!rawOriginal && !thumbUrl) continue;
    // Prefer a 1600px rendition when the original Wikimedia asset is near/above the 15 MiB limit.
    const oversized = typeof info.size === 'number' && info.size > 12 * 1024 * 1024;
    const imageUrl = oversized && thumbUrl
      ? thumbUrl.replace(/\/\d+px-/, '/1600px-')
      : (rawOriginal ?? thumbUrl!);
    const thumbnailUrl = thumbUrl ?? imageUrl;
    const sourceUrl = normalizeHttpUrl(info.descriptionurl);
    items.push({
      id: stableId('wikimedia', imageUrl),
      title: cleanTitle(rec.title, fallbackQuery),
      imageUrl,
      thumbnailUrl,
      ...(sourceUrl ? { sourceUrl } : {}),
      sourceDomain: 'commons.wikimedia.org',
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      provider: 'wikimedia',
    });
  }
  return items;
}

export function rankWebImageResults(
  items: WebImageResult[],
  orientation: WebImageOrientation = 'landscape',
  limit = 12,
): WebImageResult[] {
  const seen = new Set<string>();
  const deduped: WebImageResult[] = [];
  for (const item of items) {
    const key = item.imageUrl.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }

  const score = (item: WebImageResult, index: number): number => {
    let points = 0;
    if (isWatermarkedHost(item.sourceDomain, item.imageUrl)) points -= 40;
    const { width, height } = item;
    if (width && height) {
      const ratio = width / height;
      if (width < 320 || height < 200) points -= 25;
      else if (width >= 800) points += 8;
      if (orientation === 'landscape') {
        if (ratio >= 1.15 && ratio <= 2.4) points += 18;
        else if (ratio < 0.85) points -= 10;
      } else if (orientation === 'portrait') {
        if (ratio <= 0.9) points += 18;
        else if (ratio > 1.3) points -= 10;
      }
    }
    // Preserve provider relevance order as a tiebreaker.
    return points - index * 0.15;
  };

  return deduped
    .map((item, index) => ({ item, score: score(item, index) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.item);
}

@Injectable()
export class WebImageService {
  private readonly logger = new Logger(WebImageService.name);

  constructor(
    private readonly config: AppConfig,
    private readonly media: MediaService,
  ) {}

  async search(dto: SearchWebImagesDto): Promise<WebImageSearchResponse> {
    const query = dto.query.trim();
    const orientation: WebImageOrientation = dto.orientation ?? 'landscape';
    const source = dto.source ?? 'auto';
    const limit = dto.limit ?? 12;

    const collected: WebImageResult[] = [];
    const providersUsed: WebImageProvider[] = [];

    if (source !== 'wikimedia') {
      if (this.config.searxngBaseUrl) {
        const searxItems = await this.searchSearxng(query);
        if (searxItems.length) {
          providersUsed.push('searxng');
          collected.push(...searxItems);
        }
      }
      if (collected.length < 4 && this.config.serperApiKey) {
        const serperItems = await this.searchSerper(query, Math.max(limit, 12));
        if (serperItems.length) {
          providersUsed.push('serper');
          collected.push(...serperItems);
        }
      }
    }

    if (source === 'wikimedia' || (source === 'auto' && collected.length < 4)) {
      const wikiItems = await this.searchWikimedia(query, Math.min(limit * 2, 24));
      if (wikiItems.length) {
        providersUsed.push('wikimedia');
        collected.push(...wikiItems);
      }
    }

    const ranked = rankWebImageResults(collected, orientation, limit);
    const primaryProvider: WebImageProvider = providersUsed[0] ?? (source === 'wikimedia' ? 'wikimedia' : 'searxng');

    return {
      query,
      provider: primaryProvider,
      providersUsed,
      results: ranked,
    };
  }

  async importFromUrl(dto: ImportWebImageDto, userId: string): Promise<MediaAssetResponse> {
    await this.media.assertQuota(userId);
    const candidates = [dto.url.trim()];
    const fallback = dto.fallbackUrl?.trim();
    if (fallback && fallback !== candidates[0]) candidates.push(fallback);

    let lastError: unknown;
    for (const candidateUrl of candidates) {
      try {
        return await this.downloadAndStore(candidateUrl, dto.name, userId);
      } catch (error) {
        lastError = error;
        // Never bypass SSRF/quota errors by falling back silently unless it's a remote fetch failure.
        if (error instanceof BadRequestException && /tidak diizinkan|kredensial|Maksimal/i.test(error.message)) {
          throw error;
        }
      }
    }
    if (lastError instanceof BadRequestException) throw lastError;
    throw new BadRequestException('Gambar tidak dapat diunduh dari URL tersebut. Coba gambar lain.');
  }

  private async downloadAndStore(
    rawUrl: string,
    rawName: string | undefined,
    userId: string,
  ): Promise<MediaAssetResponse> {
    const parent = await ensureMediaDirectory(this.config.clipsDir, 0o700, '.tmp-media-local');
    const requestDir = await ensureMediaDirectory(parent, 0o700, `web-${randomUUID()}`);
    const tempFile = path.join(requestDir, 'image');

    try {
      const { response, finalUrl } = await this.fetchWithSafeRedirects(rawUrl);
      const lengthHeader = Number(response.headers.get('content-length') ?? '0');
      if (Number.isFinite(lengthHeader) && lengthHeader > MEDIA_IMAGE_MAX_BYTES) {
        throw new BadRequestException('File gambar maksimal 15 MiB.');
      }
      if (!response.body) {
        throw new BadRequestException('Respons gambar kosong.');
      }

      const reader = response.body.getReader();
      const writer = createWriteStream(tempFile, { mode: 0o600 });
      let received = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          received += value.byteLength;
          if (received > MEDIA_IMAGE_MAX_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw new BadRequestException('File gambar maksimal 15 MiB.');
          }
          if (!writer.write(value)) {
            await new Promise<void>((resolve, reject) => {
              writer.once('drain', resolve);
              writer.once('error', reject);
            });
          }
        }
        await new Promise<void>((resolve, reject) => {
          writer.end((err?: Error | null) => (err ? reject(err) : resolve()));
        });
      } catch (err) {
        writer.destroy();
        throw err;
      }

      const urlPathName = path.parse(decodeURIComponent(finalUrl.pathname || '')).name;
      const fallbackName = cleanTitle(urlPathName, 'Web image');
      return await this.media.storeImage(tempFile, rawName, userId, fallbackName);
    } finally {
      await rm(requestDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async fetchWithSafeRedirects(rawUrl: string): Promise<{ response: Response; finalUrl: URL }> {
    let current = rawUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const target = await assertSafeExternalUrl(current);
      const isWikimedia = target.hostname.endsWith('wikimedia.org') || target.hostname.endsWith('wikipedia.org');
      const response = await fetch(target.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        headers: {
          'User-Agent': isWikimedia ? WIKIMEDIA_USER_AGENT : BROWSER_USER_AGENT,
          Accept: 'image/webp,image/png,image/jpeg,image/*;q=0.8',
        },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => undefined);
        if (!location) throw new BadRequestException('Redirect URL gambar tidak valid.');
        current = new URL(location, target).toString();
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new ServiceUnavailableException(`image_fetch_${response.status}`);
      }
      return { response, finalUrl: target };
    }
    throw new BadRequestException('Terlalu banyak redirect pada URL gambar.');
  }

  private async searchSearxng(query: string): Promise<WebImageResult[]> {
    const base = this.config.searxngBaseUrl;
    if (!base) return [];
    try {
      const url = new URL('/search', `${base}/`);
      url.searchParams.set('q', query);
      url.searchParams.set('categories', 'images');
      url.searchParams.set('format', 'json');
      url.searchParams.set('safesearch', '1');
      const response = await fetch(url.toString(), {
        signal: AbortSignal.timeout(SEARXNG_TIMEOUT_MS),
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        this.logger.warn(`SearXNG image search returned HTTP ${response.status}`);
        return [];
      }
      const data: unknown = await response.json();
      return normalizeSearxngResults(data, query);
    } catch (error) {
      this.logger.warn(`SearXNG image search unavailable: ${(error as Error).message}`);
      return [];
    }
  }

  private async searchSerper(query: string, num: number): Promise<WebImageResult[]> {
    const apiKey = this.config.serperApiKey;
    if (!apiKey) return [];
    try {
      const response = await fetch('https://google.serper.dev/images', {
        method: 'POST',
        signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
        headers: {
          'X-API-KEY': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ q: query, num }),
      });
      if (!response.ok) {
        this.logger.warn(`Serper image search returned HTTP ${response.status}`);
        return [];
      }
      const data: unknown = await response.json();
      return normalizeSerperResults(data, query);
    } catch (error) {
      this.logger.warn(`Serper image search failed: ${(error as Error).message}`);
      return [];
    }
  }

  private async searchWikimedia(query: string, limit: number): Promise<WebImageResult[]> {
    try {
      const url = new URL('https://commons.wikimedia.org/w/api.php');
      url.searchParams.set('action', 'query');
      url.searchParams.set('generator', 'search');
      url.searchParams.set('gsrsearch', query);
      url.searchParams.set('gsrnamespace', '6');
      url.searchParams.set('gsrlimit', String(Math.min(Math.max(limit, 1), 30)));
      url.searchParams.set('prop', 'imageinfo');
      url.searchParams.set('iiprop', 'url|size|mime');
      url.searchParams.set('iiurlwidth', '640');
      url.searchParams.set('format', 'json');
      const response = await fetch(url.toString(), {
        signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
        headers: {
          'User-Agent': WIKIMEDIA_USER_AGENT,
          Accept: 'application/json',
        },
      });
      if (!response.ok) {
        this.logger.warn(`Wikimedia image search returned HTTP ${response.status}`);
        return [];
      }
      const data: unknown = await response.json();
      return normalizeWikimediaResults(data, query);
    } catch (error) {
      this.logger.warn(`Wikimedia image search failed: ${(error as Error).message}`);
      return [];
    }
  }
}
