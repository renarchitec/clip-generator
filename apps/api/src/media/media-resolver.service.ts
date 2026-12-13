import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  DEFAULT_THREE_PANEL_BOTTOM_PCT, DEFAULT_THREE_PANEL_TOP_PCT, SPLIT_MATCH_MODES, SPLIT_PANEL_FITS,
  SPLIT_PANEL_PAN_LIMIT, SPLIT_PANEL_ZOOM_MAX, SPLIT_PANEL_ZOOM_MIN,
  SPLIT_SCREEN_MAX_CLIPS, SPLIT_SCREEN_RATIOS, SPLIT_THREE_PANEL_MAX_SIDE_PCT, SPLIT_THREE_PANEL_MIN_CENTER_PCT,
  normalizeSplitSyncOffset, SPLIT_SYNC_OFFSET_MIN, SPLIT_SYNC_OFFSET_MAX, SPLIT_THREE_PANEL_MIN_SIDE_PCT, SPLIT_TWO_PANEL_MAX_PCT, SPLIT_TWO_PANEL_MIN_PCT,
} from '@clipper/shared';
import type {
  AspectRatio,
  ManualRange,
  PrimaryMediaSource,
  SplitScreenClipSource,
  SplitScreenConfig,
  ThreePanelImageSource,
  ThreePanelImages,
} from '@clipper/shared';
import { assertAllowedUrl } from '../jobs/validation';
import { PrismaService } from '../prisma/prisma.service';
import type { MediaActionSourceDto, SplitScreenDto, SplitScreenClipDto } from './media.dto';
import { isImageMime } from './media-helpers';
import { MediaService } from './media.service';

type PanelFrameKey = 'topZoom' | 'topPanX' | 'topPanY' | 'bottomZoom' | 'bottomPanX' | 'bottomPanY';
const PANEL_FRAME_KEYS: readonly PanelFrameKey[] = ['topZoom', 'topPanX', 'topPanY', 'bottomZoom', 'bottomPanX', 'bottomPanY'];

@Injectable()
export class MediaResolverService {
  constructor(private readonly prisma: PrismaService, private readonly media: MediaService) {}

  async resolvePrimarySource(userId: string, url?: string, source?: PrimaryMediaSource | null): Promise<{
    url: string; primarySource: PrimaryMediaSource | null;
  }> {
    if (!source || source.kind === 'url') return { url: assertAllowedUrl(url || source?.url || ''), primarySource: null };
    if (source.kind === 'upload') {
      const asset = await this.media.findOwned(requiredId(source.mediaId), userId);
      if (isImageMime(asset.mimeType)) throw new BadRequestException('Sumber utama harus berupa video.');
      return { url: `media://${asset.id}`, primarySource: {
        kind: 'upload', mediaId: asset.id, filePath: asset.filePath, label: source.label?.trim() || asset.name, durationSec: asset.durationSec,
      } };
    }
    if (source.kind === 'clip') {
      const clip = await this.findClip(requiredId(source.clipId), userId);
      return { url: `clip://${clip.id}`, primarySource: {
        kind: 'clip', clipId: clip.id, filePath: clip.filePath, label: source.label?.trim() || clip.title,
        durationSec: Math.max(0.1, clip.endSec - clip.startSec),
      } };
    }
    throw new BadRequestException('Jenis sumber video tidak valid.');
  }

  async resolveVideoActionSource(userId: string, source: MediaActionSourceDto): Promise<
    { kind: 'url'; url: string } | { kind: 'upload' | 'clip'; filePath: string; durationSec: number }
  > {
    if ([source.url, source.mediaId, source.clipId].filter((value) => value !== undefined).length !== 1) {
      throw new BadRequestException('Gunakan hanya satu sumber video.');
    }
    const { url, primarySource } = await this.resolvePrimarySource(userId, undefined, source);
    if (!primarySource) return { kind: 'url', url };
    const { kind, filePath, durationSec } = primarySource;
    if (kind === 'url' || !filePath || durationSec == null) throw new NotFoundException('File sumber video tidak tersedia.');
    return { kind, filePath, durationSec };
  }

  async resolveSplitScreen(
    userId: string,
    config: SplitScreenDto | null | undefined,
    opts: { aspectRatio: AspectRatio; twoSpeakers?: boolean; facecam?: boolean; allowPartialThreePanel?: boolean },
  ): Promise<SplitScreenConfig | null> {
    if (!config?.enabled) return null;
    if (opts.aspectRatio !== '9:16' || opts.twoSpeakers || opts.facecam) {
      throw new BadRequestException('Split screen hanya untuk 9:16 tanpa dua pembicara atau facecam.');
    }
    const { ratio, topPct, bottomPct, swap, primaryFit, secondaryFit, topFit, bottomFit, secondaryVolume, matchMode, clips } = config;
    if (!SPLIT_SCREEN_RATIOS.includes(ratio) || !SPLIT_PANEL_FITS.includes(primaryFit) ||
        !SPLIT_PANEL_FITS.includes(secondaryFit) ||
        (topFit !== undefined && !SPLIT_PANEL_FITS.includes(topFit)) ||
        (bottomFit !== undefined && !SPLIT_PANEL_FITS.includes(bottomFit)) ||
        !SPLIT_MATCH_MODES.includes(matchMode) ||
        typeof swap !== 'boolean' || !Number.isFinite(secondaryVolume)) {
      throw new BadRequestException('Pengaturan split screen tidak valid.');
    }
    const proportions: Pick<SplitScreenConfig, 'topPct' | 'bottomPct'> = {};
    const panelFits: Pick<SplitScreenConfig, 'topFit' | 'bottomFit'> = {};
    const panelFrames: Pick<SplitScreenConfig, PanelFrameKey> = {};
    const isThreePanel = config.layout === 'three_panel';
    const offset = config.syncOffsetSec;
    if (!isThreePanel && offset != null && (!Number.isFinite(offset) || offset < SPLIT_SYNC_OFFSET_MIN || offset > SPLIT_SYNC_OFFSET_MAX)) {
      throw new BadRequestException('Offset sinkronisasi split screen tidak valid.');
    }
    const syncOffsetSec = isThreePanel ? undefined : normalizeSplitSyncOffset(offset);
    if (!isThreePanel && config.loopSecondary !== undefined && typeof config.loopSecondary !== 'boolean') {
      throw new BadRequestException('Pengaturan loop split screen tidak valid.');
    }
    const loopSecondary = !isThreePanel && config.loopSecondary === true ? true : undefined;
    if (isThreePanel) {
      if ((topPct !== undefined && (!Number.isInteger(topPct) || topPct < SPLIT_THREE_PANEL_MIN_SIDE_PCT || topPct > SPLIT_THREE_PANEL_MAX_SIDE_PCT)) ||
          (bottomPct !== undefined && (!Number.isInteger(bottomPct) || bottomPct < SPLIT_THREE_PANEL_MIN_SIDE_PCT || bottomPct > SPLIT_THREE_PANEL_MAX_SIDE_PCT))) {
        throw new BadRequestException('Porsi panel atas dan bawah harus antara 10% dan 60%.');
      }
      const effectiveTop = topPct ?? DEFAULT_THREE_PANEL_TOP_PCT;
      const effectiveBottom = bottomPct ?? DEFAULT_THREE_PANEL_BOTTOM_PCT;
      if (effectiveTop + effectiveBottom > 100 - SPLIT_THREE_PANEL_MIN_CENTER_PCT) {
        throw new BadRequestException('Panel video utama minimal 20%.');
      }
      if (topPct !== undefined) proportions.topPct = topPct;
      if (bottomPct !== undefined) proportions.bottomPct = bottomPct;
      if (topFit !== undefined) panelFits.topFit = topFit;
      if (bottomFit !== undefined) panelFits.bottomFit = bottomFit;
      for (const key of PANEL_FRAME_KEYS) {
        const value = config[key];
        if (value === undefined) continue;
        const [min, max] = key.endsWith('Zoom')
          ? [SPLIT_PANEL_ZOOM_MIN, SPLIT_PANEL_ZOOM_MAX]
          : [-SPLIT_PANEL_PAN_LIMIT, SPLIT_PANEL_PAN_LIMIT];
        if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
          throw new BadRequestException('Zoom atau posisi banner tidak valid.');
        }
        panelFrames[key] = value;
      }
    } else if (topPct !== undefined) {
      if (!Number.isInteger(topPct) || topPct < SPLIT_TWO_PANEL_MIN_PCT || topPct > SPLIT_TWO_PANEL_MAX_PCT) {
        throw new BadRequestException('Porsi tata letak split screen harus antara 20% dan 80%.');
      }
      proportions.topPct = topPct;
    }
    const minClips = isThreePanel && opts.allowPartialThreePanel ? 0 : 1;
    const maxClips = isThreePanel ? 2 : SPLIT_SCREEN_MAX_CLIPS;
    if (!Array.isArray(clips) || clips.length < minClips || clips.length > maxClips) {
      throw new BadRequestException(
        isThreePanel
          ? 'Layout tiga panel membutuhkan dua gambar unggahan.'
          : `Split screen butuh 1–${SPLIT_SCREEN_MAX_CLIPS} klip.`,
      );
    }
    const ids = clips.map((clip, index) => clip.id?.trim() || `b${index + 1}`);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('ID klip split screen harus unik.');
    const resolved = await Promise.all(clips.map((clip, index) => this.resolveSecondary(userId, clip, ids[index])));
    if (isThreePanel) {
      if (resolved.some((c) => c.kind !== 'upload' || c.mediaType !== 'image')) {
        throw new BadRequestException('Layout tiga panel membutuhkan dua gambar unggahan.');
      }
      if (!opts.allowPartialThreePanel && resolved.length !== 2) {
        throw new BadRequestException('Layout tiga panel membutuhkan dua gambar unggahan.');
      }
      if (opts.allowPartialThreePanel && resolved.length === 1 && !['panel-top', 'panel-bottom'].includes(resolved[0].id)) {
        throw new BadRequestException('ID panel tiga gambar harus panel-top atau panel-bottom.');
      }
    }
    return {
      ...(config.layout ? { layout: config.layout } : {}),
      ...proportions,
      enabled: true, ratio, swap, primaryFit, secondaryFit, ...panelFits, ...panelFrames, matchMode,
      secondaryVolume: Math.max(0, Math.min(1, secondaryVolume)),
      ...(syncOffsetSec !== undefined ? { syncOffsetSec } : {}),
      ...(loopSecondary ? { loopSecondary: true } : {}),
      clips: resolved,
    };
  }

  async resolveThreePanelRanges(
    userId: string,
    ranges: ManualRange[],
    splitScreen: SplitScreenConfig | null,
  ): Promise<ManualRange[]> {
    if (!splitScreen?.enabled || splitScreen.layout !== 'three_panel') {
      return ranges.map(({ panelImages: _ignored, ...rest }) => rest);
    }
    const globalTop = threePanelDefault(splitScreen, 'top');
    const globalBottom = threePanelDefault(splitScreen, 'bottom');
    const assetCache = new Map<string, Promise<Awaited<ReturnType<MediaService['findOwned']>>>>();
    const resolveImage = async (source: ThreePanelImageSource): Promise<ThreePanelImageSource> => {
      if (source.kind !== 'upload') {
        throw new BadRequestException('Gambar panel tiga layar harus berupa gambar unggahan.');
      }
      const mediaId = requiredId(source.mediaId);
      let pending = assetCache.get(mediaId);
      if (!pending) {
        pending = this.media.findOwned(mediaId, userId);
        assetCache.set(mediaId, pending);
      }
      const asset = await pending;
      if (!isImageMime(asset.mimeType)) {
        throw new BadRequestException('Gambar panel tiga layar harus berupa gambar unggahan.');
      }
      return {
        kind: 'upload',
        mediaType: 'image',
        mediaId: asset.id,
        filePath: asset.filePath,
        label: source.label?.trim() || asset.name,
      };
    };

    return Promise.all(
      ranges.map(async (range) => {
        if (range.splitParts?.length) {
          const resolvedParts = await Promise.all(
            range.splitParts.map(async (part) => {
              if (part.kind !== 'banners') {
                throw new BadRequestException('Layout tiga panel hanya mengizinkan bagian banners.');
              }
              const top = part.panelImages?.top ? await resolveImage(part.panelImages.top) : undefined;
              const bottom = part.panelImages?.bottom ? await resolveImage(part.panelImages.bottom) : undefined;
              if (!(top ?? globalTop) || !(bottom ?? globalBottom)) {
                throw new BadRequestException('Setiap momen pada layout tiga panel membutuhkan gambar atas dan bawah.');
              }
              const panelImages: ThreePanelImages | undefined = top || bottom
                ? { ...(top ? { top } : {}), ...(bottom ? { bottom } : {}) }
                : undefined;
              return {
                kind: 'banners' as const,
                primaryCutIndices: [...part.primaryCutIndices],
                ...(panelImages ? { panelImages } : {}),
              };
            }),
          );
          const { panelImages: _old, ...rest } = range;
          return { ...rest, splitParts: resolvedParts };
        }
        const top = range.panelImages?.top ? await resolveImage(range.panelImages.top) : undefined;
        const bottom = range.panelImages?.bottom ? await resolveImage(range.panelImages.bottom) : undefined;
        if (!(top ?? globalTop) || !(bottom ?? globalBottom)) {
          throw new BadRequestException('Setiap momen pada layout tiga panel membutuhkan gambar atas dan bawah.');
        }
        const { panelImages: _old, ...rest } = range;
        if (!top && !bottom) return rest;
        const panelImages: ThreePanelImages = {
          ...(top ? { top } : {}),
          ...(bottom ? { bottom } : {}),
        };
        return { ...rest, panelImages };
      }),
    );
  }

  private async resolveSecondary(userId: string, source: SplitScreenClipDto, id: string): Promise<SplitScreenClipSource> {
    const { kind, startSec, endSec } = source;
    if ([startSec, endSec].some((sec) => sec != null && (!Number.isFinite(sec) || sec < 0)) ||
        (startSec != null && endSec != null && endSec <= startSec)) {
      throw new BadRequestException('Rentang klip split screen tidak valid.');
    }
    const label = source.label?.trim();
    const description = source.description?.trim() || null;
    const momentPrompt = source.momentPrompt?.trim();
    const timing = { ...(startSec != null ? { startSec } : {}), ...(endSec != null ? { endSec } : {}),
      ...(momentPrompt ? { momentPrompt } : {}) };
    if (kind === 'url') {
      const url = assertAllowedUrl(source.url || '');
      if (source.mediaType === 'image') return { id, kind, mediaType: 'image', url, label: label || url, description };
      return { id, kind, url, label: label || url, description, ...timing };
    }
    if (kind === 'upload') {
      const asset = await this.media.findOwned(requiredId(source.mediaId), userId);
      if (isImageMime(asset.mimeType)) return { id, kind, mediaType: 'image', mediaId: asset.id, filePath: asset.filePath,
        durationSec: 0, label: label || asset.name, description };
      return { id, kind, mediaId: asset.id, filePath: asset.filePath, durationSec: asset.durationSec,
        label: label || asset.name, description, ...timing };
    }
    if (kind === 'clip') {
      const clip = await this.findClip(requiredId(source.clipId), userId);
      return { id, kind, clipId: clip.id, filePath: clip.filePath, durationSec: Math.max(0.1, clip.endSec - clip.startSec),
        label: label || clip.title, description: description || clip.transcript || clip.caption || null, ...timing };
    }
    throw new BadRequestException('Jenis klip split screen tidak valid.');
  }

  private async findClip(id: string, userId: string) {
    const clip = await this.prisma.clip.findFirst({ where: { id, deletedAt: null, job: { userId } } });
    if (!clip) throw new NotFoundException(`Klip ${id} tidak ditemukan.`);
    return clip;
  }
}

function threePanelDefault(
  split: SplitScreenConfig,
  side: 'top' | 'bottom',
): SplitScreenClipSource | undefined {
  if (split.clips.length === 2) {
    const byId = split.clips.find((clip) => clip.id === `panel-${side}`);
    return byId ?? split.clips[side === 'top' ? 0 : 1];
  }
  return split.clips.find((clip) => clip.id === `panel-${side}`);
}

function requiredId(id: string | undefined): string {
  if (!id?.trim()) throw new BadRequestException('ID sumber video wajib diisi.');
  return id.trim();
}
