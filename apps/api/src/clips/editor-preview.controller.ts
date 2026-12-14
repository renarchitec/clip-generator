import { BadRequestException, Body, Controller, Get, Headers, HttpCode, NotFoundException, Param, Post, Res } from '@nestjs/common';
import {
  SPLIT_SCREEN_MAX_CLIPS,
  SPLIT_SYNC_OFFSET_MAX,
  SPLIT_SYNC_OFFSET_MIN,
  clusterEditorSourceSegments,
  normalizeEditorSourceSegments,
  normalizeSplitSyncOffset,
} from '@clipper/shared';
import type { PrimaryMediaSource, WorkspacePreviewSourceResponse } from '@clipper/shared';
import type { Response } from 'express';
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { z } from 'zod';
import { CurrentUser } from '../auth/current-user.decorator';
import { AppConfig } from '../config/app-config.service';
import { resolveExistingMediaFile } from '../media/media-helpers';
import { MediaResolverService } from '../media/media-resolver.service';
import { ClipEditorSourceService, workspaceScopeId, workspaceSourceStreamPath } from './clip-editor-source.service';
import { primarySegmentsSchema, splitPartsSchema, validSecondarySourceEnd } from './clip-editor-settings';
import { canonicalizePrimaryCuts } from './clip-editor-nle.helpers';
import { clampSecondaryRange, secondaryPrepRange } from './clip-editor.service';

const id = z.string().trim().min(1).max(128);
const time = z.number().finite().nonnegative();
const window = z.object({ start: time, end: time });
const source = z.object({
  kind: z.enum(['url', 'upload', 'clip']),
  url: z.string().trim().min(1).max(4096).optional(),
  mediaId: id.optional(),
  clipId: id.optional(),
  durationSec: time.nullish(),
});
const secondary = source.extend({
  id,
  mediaType: z.enum(['video', 'image']).optional(),
  startSec: time.nullish(),
  endSec: time.nullish(),
}).refine(({ startSec, endSec }) => endSec == null || endSec > (startSec ?? 0));
const splitSegmentSchema = z.object({
  clipId: id, atStart: time, atEnd: time, sourceStartSec: time.optional(), sourceEndSec: time.optional(),
}).refine((cut) => cut.atEnd > cut.atStart && validSecondarySourceEnd(cut));

const requestSchema = z.object({
  primarySource: source.optional(),
  start: time.optional(),
  end: time.optional(),
  primarySegments: primarySegmentsSchema.optional(),
  secondaryClips: z.array(secondary).max(SPLIT_SCREEN_MAX_CLIPS).optional(),
  syncOffsetSec: z.number().finite().optional(),
  splitTimeline: z.array(splitSegmentSchema).max(30).optional(),
  resolvedSplitTimeline: z.array(splitSegmentSchema).max(30).optional(),
  splitParts: splitPartsSchema.optional(),
  secondaryRange: window.extend({ clipId: id }).refine(({ start, end }) => end > start).optional(),
  retry: z.boolean().optional(),
  retrySecondaryClipId: id.optional(),
}).refine(({ primarySource, start, end, primarySegments, secondaryClips }) => {
  if (!primarySource) {
    if (!secondaryClips?.length) return false;
    if (start !== undefined || end !== undefined) {
      return start !== undefined && end !== undefined && end > start;
    }
    return true;
  }
  return Boolean(primarySegments?.length) || (start !== undefined && end !== undefined && end > start);
});

const DEFAULT_SECONDARY_ONLY_WINDOW_SEC = 30;

function deriveSecondaryOnlyDurationSec(
  timeline: ReadonlyArray<{ atEnd: number }> | undefined,
  splitParts: ReadonlyArray<{ kind: string; splitTimeline?: ReadonlyArray<{ atEnd: number }> }> | undefined,
  clips: ReadonlyArray<{ startSec?: number | null; endSec?: number | null }>,
): number {
  let maxEnd = 0;
  for (const seg of timeline ?? []) {
    if (seg.atEnd > maxEnd) maxEnd = seg.atEnd;
  }
  for (const part of splitParts ?? []) {
    if (part.kind !== 'broll') continue;
    for (const seg of part.splitTimeline ?? []) {
      if (seg.atEnd > maxEnd) maxEnd = seg.atEnd;
    }
  }
  for (const clip of clips) {
    if (clip.endSec != null) {
      const span = clip.endSec - (clip.startSec ?? 0);
      if (span > maxEnd) maxEnd = span;
    }
  }
  // Fallback when a secondary-only draft request supplies neither primary nor timeline/clip bounds.
  return maxEnd > 0 ? maxEnd : DEFAULT_SECONDARY_ONLY_WINDOW_SEC;
}

@Controller('editor')
export class EditorPreviewController {
  constructor(
    private readonly media: MediaResolverService,
    private readonly editorSource: ClipEditorSourceService,
    private readonly config: AppConfig,
  ) {}

  @Post('preview-source')
  @HttpCode(200)
  async preview(@Body() body: unknown, @CurrentUser() user: { id: string }): Promise<WorkspacePreviewSourceResponse> {
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Permintaan pratinjau sumber tidak valid.');
    const { primarySource, start: rawStart, end: rawEnd, primarySegments: rawPrimarySegments, secondaryClips = [], splitTimeline, resolvedSplitTimeline, splitParts, secondaryRange, retry, retrySecondaryClipId } = parsed.data;
    if (new Set(secondaryClips.map((clip) => clip.id)).size !== secondaryClips.length) {
      throw new BadRequestException('ID video sekunder harus unik.');
    }
    const effectiveTimeline = splitTimeline?.length ? splitTimeline : resolvedSplitTimeline;
    let primarySegments = rawPrimarySegments;
    let start = rawStart ?? 0;
    let end = rawEnd ?? deriveSecondaryOnlyDurationSec(effectiveTimeline, splitParts, secondaryClips);
    if (rawPrimarySegments) {
      const canonical = canonicalizePrimaryCuts(rawPrimarySegments);
      if (!canonical) {
        throw new BadRequestException('Potongan sumber utama tidak valid.');
      }
      primarySegments = canonical;
      start = canonical[0].startSec;
      end = canonical[canonical.length - 1].endSec;
    }

    const videos = secondaryClips.filter((clip) => clip.mediaType !== 'image');
    for (const selection of [secondaryRange?.clipId, retrySecondaryClipId]) {
      if (selection && !videos.some((clip) => clip.id === selection && clip.kind === 'url')) {
        throw new NotFoundException('Video sekunder editor tidak tersedia.');
      }
    }

    const offset = parsed.data.syncOffsetSec ?? 0;
    const syncOffsetSec = normalizeSplitSyncOffset(Math.max(SPLIT_SYNC_OFFSET_MIN, Math.min(SPLIT_SYNC_OFFSET_MAX, offset)));
    const [primary, secondaries] = await Promise.all([
      primarySource ? this.resolve(user.id, primarySource) : Promise.resolve(null),
      Promise.all(videos.map(async (clip) => {
        const resolved = await this.resolve(user.id, clip);
        const bounds = clip.kind !== 'url' ? null : secondaryRange?.clipId === clip.id
          ? clampSecondaryRange(clip, secondaryRange)
          : secondaryPrepRange({ start, end, primarySegments, splitScreen: { syncOffsetSec } }, clip, effectiveTimeline, splitParts);
        return { clip, resolved, bounds };
      })),
    ]);

    const scope = workspaceScopeId(user.id);
    const prep = (url: string, from: number, to: number, retryFlag: boolean, clipId?: string) => {
      return retryFlag
        ? this.editorSource.retryPrepare(scope, user.id, url, from, to, clipId, workspaceSourceStreamPath)
        : this.editorSource.resolveForGet(scope, user.id, url, from, to, clipId, workspaceSourceStreamPath);
    };
    const prepPrimary = () => {
      if (!primary) {
        return Promise.resolve({ sourceUrl: null, sourcePrep: null });
      }
      if (primary.direct) {
        return Promise.resolve({ sourceUrl: primary.url, sourceTimelineOffset: 0, sourcePrep: null });
      }
      const retryPrimary = retry === true && !retrySecondaryClipId;
      if (primarySegments && primarySegments.length >= 2) {
        const clusters = clusterEditorSourceSegments(primarySegments);
        if (clusters.length >= 2) {
          const normalized = normalizeEditorSourceSegments(clusters);
          if (normalized && normalized.length >= 2) {
            return this.editorSource.resolveSegmentsForGet(
              scope,
              user.id,
              primary.url,
              normalized,
              workspaceSourceStreamPath,
              retryPrimary,
            );
          }
        }
      }
      return prep(primary.url, start, end, retryPrimary);
    };
    const [result, entries] = await Promise.all([
      prepPrimary(),
      Promise.all(secondaries.map(async ({ clip, resolved, bounds }) => {
        if (!bounds) return [clip.id, { url: resolved.url, timelineOffset: clip.startSec ?? 0, prep: null }] as const;
        const result = await prep(resolved.url, bounds.start, bounds.end, retrySecondaryClipId === clip.id, clip.id);
        return [clip.id, { url: result.sourceUrl, timelineOffset: result.sourceTimelineOffset, prep: result.sourcePrep }] as const;
      })),
    ]);
    return { ...result, ...(entries.length ? { secondarySources: Object.fromEntries(entries) } : {}) };
  }

  @Get('preview-source/:fingerprint')
  stream(
    @Param('fingerprint') fingerprint: string,
    @CurrentUser() user: { id: string },
    @Headers('range') range: string | undefined,
    @Res() res: Response,
  ) {
    return this.editorSource.stream(workspaceScopeId(user.id), fingerprint, user.id, range, res);
  }

  private async resolve(userId: string, source: PrimaryMediaSource) {
    const { url, primarySource } = await this.media.resolvePrimarySource(userId, undefined, source);
    if (!primarySource) return { url, direct: false };
    const filePath = primarySource.filePath;
    const file = filePath && await resolveExistingMediaFile(this.config.clipsDir, filePath);
    if (!file || !['.mp4', '.m4v', '.webm', '.mov'].includes(extname(file).toLowerCase())
        || !(await stat(file).catch(() => null))?.size) {
      throw new NotFoundException('File sumber video tidak tersedia.');
    }
    return { direct: true, url: primarySource.kind === 'upload'
      ? `/api/media/${encodeURIComponent(primarySource.mediaId!)}/file`
      : `/api/clips/${encodeURIComponent(primarySource.clipId!)}/stream` };
  }
}
