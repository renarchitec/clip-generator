import { BadRequestException, Body, Controller, Get, Headers, HttpCode, NotFoundException, Param, Post, Res } from '@nestjs/common';
import { SPLIT_SCREEN_MAX_CLIPS, SPLIT_SYNC_OFFSET_MAX, SPLIT_SYNC_OFFSET_MIN, normalizeSplitSyncOffset } from '@clipper/shared';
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
import { validSecondarySourceEnd } from './clip-editor-settings';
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
const requestSchema = window.extend({
  primarySource: source,
  secondaryClips: z.array(secondary).max(SPLIT_SCREEN_MAX_CLIPS).optional(),
  syncOffsetSec: z.number().finite().optional(),
  splitTimeline: z.array(z.object({
    clipId: id, atStart: time, atEnd: time, sourceStartSec: time.optional(), sourceEndSec: time.optional(),
  }).refine((cut) => cut.atEnd > cut.atStart && validSecondarySourceEnd(cut))).max(30).optional(),
  secondaryRange: window.extend({ clipId: id }).refine(({ start, end }) => end > start).optional(),
  retry: z.boolean().optional(),
  retrySecondaryClipId: id.optional(),
}).refine(({ start, end }) => end > start);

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
    const { primarySource, start, end, secondaryClips = [], splitTimeline, secondaryRange, retry, retrySecondaryClipId } = parsed.data;
    if (new Set(secondaryClips.map((clip) => clip.id)).size !== secondaryClips.length) {
      throw new BadRequestException('ID video sekunder harus unik.');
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
      this.resolve(user.id, primarySource),
      Promise.all(videos.map(async (clip) => {
        const resolved = await this.resolve(user.id, clip);
        const bounds = clip.kind !== 'url' ? null : secondaryRange?.clipId === clip.id
          ? clampSecondaryRange(clip, secondaryRange)
          : secondaryPrepRange({ start, end, splitScreen: { syncOffsetSec } }, clip, splitTimeline);
        return { clip, resolved, bounds };
      })),
    ]);

    const prep = (url: string, from: number, to: number, retry: boolean, clipId?: string) => {
      const scope = workspaceScopeId(user.id);
      return retry
        ? this.editorSource.retryPrepare(scope, user.id, url, from, to, clipId, workspaceSourceStreamPath)
        : this.editorSource.resolveForGet(scope, user.id, url, from, to, clipId, workspaceSourceStreamPath);
    };
    const [result, entries] = await Promise.all([
      primary.direct
        ? { sourceUrl: primary.url, sourceTimelineOffset: 0, sourcePrep: null }
        : prep(primary.url, start, end, retry === true && !retrySecondaryClipId),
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
