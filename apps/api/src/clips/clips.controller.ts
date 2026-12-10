import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { unlink } from 'node:fs/promises';
import {
  CLIP_IMPORT_CHUNK_BYTES,
  normalizeEditorSourceSegments,
  parseEditorSegmentsQuery,
  type ClipEditorActiveRendersResponse,
  type MediaCutSegment,
  type UserRole,
} from '@clipper/shared';
import { ClipEditorService } from './clip-editor.service';
import { ClipEditorSourceService } from './clip-editor-source.service';
import { ClipMergeService } from './clip-merge.service';
import { CurrentUser } from '../auth/current-user.decorator';
import { DemoService } from '../demo/demo.service';
import type { UploadedMedia } from '../media/media-helpers';
import { ClipCaptionsService } from './clip-captions.service';
import { ClipsService } from './clips.service';
import { BulkDeleteClipsDto, BulkMoveClipsWorkspaceDto } from './dto/bulk-clips.dto';
import { RegenerateCaptionDto } from './dto/regenerate-caption.dto';

@Controller('clips')
export class ClipsController {
  constructor(
    private readonly clips: ClipsService,
    private readonly captions: ClipCaptionsService,
    private readonly editor: ClipEditorService,
    private readonly editorSource: ClipEditorSourceService,
    private readonly demo: DemoService,
    private readonly merges: ClipMergeService,
  ) {}

  @Get()
  list(
    @Query('page') page: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('search') search: string | undefined,
    @CurrentUser() user: { id: string },
    @Query('workspaceId') workspaceId?: string,
    @Query('sort') sort?: string,
  ) {
    const parsedPage = Number.parseInt(page ?? '', 10);
    const parsedLimit = Number.parseInt(limit ?? '', 10);
    return this.clips.list(user.id, {
      page: Number.isFinite(parsedPage) ? parsedPage : 1,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : 24,
      search,
      workspaceId,
      sort,
    });
  }

  /** Harus di atas rute :id agar tidak tertangkap sebagai id clip. */
  @Get('recent')
  recent(
    @Query('limit') limit: string | undefined,
    @CurrentUser() user: { id: string },
    @Query('workspaceId') workspaceId?: string,
  ) {
    const parsed = Number.parseInt(limit ?? '', 10);
    return this.clips.recent(user.id, Number.isFinite(parsed) ? parsed : 8, workspaceId);
  }

  @Patch('bulk-workspace')
  bulkMoveWorkspace(@Body() dto: BulkMoveClipsWorkspaceDto, @CurrentUser() user: { id: string }) {
    return this.clips.bulkMoveWorkspace(user.id, dto);
  }

  @Post('bulk-delete')
  @HttpCode(200)
  bulkDelete(@Body() dto: BulkDeleteClipsDto, @CurrentUser() user: { id: string }) {
    return this.clips.bulkDelete(user.id, dto);
  }

  @Post('import')
  @UseInterceptors(FileInterceptor('file'))
  async importClip(
    @UploadedFile() file: UploadedMedia | undefined,
    @Body() body: Record<string, unknown>,
    @CurrentUser() user: { id: string; role: UserRole },
  ) {
    try {
      this.demo.assertPublishOrSocialAllowed(user.role);
      if (!file) throw new BadRequestException('A video file is required.');
      return await this.clips.importClip(file, body, user.id);
    } finally {
      if (file) await unlink(file.path).catch(() => undefined);
    }
  }

  @Post('import/init')
  initImport(@Body() body: Record<string, unknown>, @CurrentUser() user: { id: string; role: UserRole }) {
    this.demo.assertPublishOrSocialAllowed(user.role);
    return this.clips.initImport(body, user.id);
  }

  @Post('import/:uploadId/chunks/:index')
  @HttpCode(200)
  @UseInterceptors(FileInterceptor('file', {
    limits: { fileSize: CLIP_IMPORT_CHUNK_BYTES + 1, files: 1, fields: 0 },
  }))
  async uploadImportChunk(
    @Param('uploadId') uploadId: string,
    @Param('index') index: string,
    @UploadedFile() file: UploadedMedia | undefined,
    @CurrentUser() user: { id: string; role: UserRole },
  ) {
    try {
      this.demo.assertPublishOrSocialAllowed(user.role);
      if (!file) throw new BadRequestException('A chunk file is required.');
      if (!/^\d+$/.test(index)) throw new BadRequestException('Invalid chunk index.');
      return await this.clips.uploadImportChunk(uploadId, Number(index), file, user.id);
    } finally {
      if (file) await unlink(file.path).catch(() => undefined);
    }
  }

  @Post('import/:uploadId/complete')
  completeImport(@Param('uploadId') uploadId: string, @CurrentUser() user: { id: string; role: UserRole }) {
    this.demo.assertPublishOrSocialAllowed(user.role);
    return this.clips.completeImport(uploadId, user.id);
  }

  /** Klip milik pengguna yang sedang dirender editor. Harus di atas rute :id. */
  @Get('editor/renders/active')
  activeEditorRenders(@CurrentUser() user: { id: string }): ClipEditorActiveRendersResponse {
    return {
      clipIds: this.editor.activeClipIds(user.id),
      active: this.editor.activeRenders(user.id),
      finished: this.editor.finishedRenders(user.id),
    };
  }

  @Post('merge')
  @HttpCode(HttpStatus.ACCEPTED)
  merge(@Body() body: unknown, @CurrentUser() user: { id: string; role: UserRole }) {
    return this.merges.start(user.id, user.role, body);
  }

  @Get('merge/:mergeId')
  mergeStatus(@Param('mergeId') mergeId: string, @CurrentUser() user: { id: string }) {
    return this.merges.status(user.id, mergeId);
  }

  @Get(':id/editor')
  getEditor(
    @Param('id') id: string,
    @Query('sourceStart') sourceStart: string | undefined,
    @Query('sourceEnd') sourceEnd: string | undefined,
    @CurrentUser() user: { id: string },
    @Query('secondaryClipId') secondaryClipId?: string,
    @Query('secondaryStart') secondaryStart?: string,
    @Query('secondaryEnd') secondaryEnd?: string,
    @Query('sourceSegments') sourceSegments?: string,
  ) {
    const range = parseSourceRangeQuery(sourceStart, sourceEnd);
    const segments = parseSourceSegmentsQuery(sourceSegments);
    if (range && segments) {
      throw new BadRequestException('sourceSegments tidak dapat digabung dengan sourceStart dan sourceEnd.');
    }
    if (secondaryClipId === undefined && secondaryStart === undefined && secondaryEnd === undefined) {
      return this.editor.get(id, user.id, range, undefined, segments);
    }
    if (typeof secondaryClipId !== 'string' || !secondaryClipId.trim()
      || secondaryStart === undefined || secondaryEnd === undefined) {
      throw new BadRequestException('secondaryClipId, secondaryStart, dan secondaryEnd harus diisi bersamaan.');
    }
    return this.editor.get(
      id,
      user.id,
      range,
      { clipId: secondaryClipId, ...parseSourceRangePair(secondaryStart, secondaryEnd) },
      segments,
    );
  }

  @Get(':id/editor/source')
  streamEditorDirectSource(
    @Param('id') id: string,
    @Headers('range') range: string | undefined,
    @Res() res: Response,
    @CurrentUser() user: { id: string },
  ) {
    return this.editor.streamSource(id, user.id, range, res);
  }

  @Get(':id/editor/source/:fingerprint')
  streamEditorSource(
    @Param('id') id: string,
    @Param('fingerprint') fingerprint: string,
    @Headers('range') range: string | undefined,
    @Res() res: Response,
    @CurrentUser() user: { id: string },
  ) {
    return this.editorSource.stream(id, fingerprint, user.id, range, res);
  }

  @Post(':id/editor/source/retry')
  @HttpCode(202)
  retryEditorSource(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() user: { id: string },
  ) {
    const { range, secondaryClipId, segments } = parseSourceRetryBody(body);
    return this.editor.retrySource(id, user.id, range, secondaryClipId, segments);
  }

  @Get(':id/editor/filmstrip/:sourceKey/:tier/:page')
  serveEditorFilmstrip(
    @Param('id') id: string,
    @Param('sourceKey') sourceKey: string,
    @Param('tier') tier: string,
    @Param('page') page: string,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() res: Response,
    @CurrentUser() user: { id: string },
  ) {
    return this.editor.serveFilmstrip(id, sourceKey, tier, page, user.id, ifNoneMatch, res);
  }

  @Post(':id/editor/caption-cues/prepare')
  async prepareEditorCaptionCues(
    @Param('id') id: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
    @CurrentUser() user: { id: string; role: UserRole },
  ) {
    const out = await this.editor.prepareCaptionCues(id, user.id, user.role, body);
    res.status(out.status === 'preparing' ? HttpStatus.ACCEPTED : HttpStatus.OK);
    return out;
  }

  @Post(':id/editor/composition-preview')
  async prepareEditorCompositionPreview(
    @Param('id') id: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
    @CurrentUser() user: { id: string; role: UserRole },
  ) {
    const out = await this.editor.prepareCompositionPreview(id, user.id, user.role, body);
    res.status(out.status === 'preparing' ? HttpStatus.ACCEPTED : HttpStatus.OK);
    return out;
  }

  @Get(':id/editor/composition-preview/:key')
  getEditorCompositionPreview(
    @Param('id') id: string,
    @Param('key') key: string,
    @CurrentUser() user: { id: string },
  ) {
    return this.editor.getCompositionPreview(id, key, user.id);
  }

  @Get(':id/editor/composition-preview/:key/video')
  streamEditorCompositionPreview(
    @Param('id') id: string,
    @Param('key') key: string,
    @Headers('range') range: string | undefined,
    @Res() res: Response,
    @CurrentUser() user: { id: string },
  ) {
    return this.editor.streamCompositionPreview(id, key, user.id, range, res);
  }

  @Post(':id/editor')
  @HttpCode(202)
  saveEditor(@Param('id') id: string, @Body() body: unknown, @CurrentUser() user: { id: string; role: UserRole }) {
    return this.editor.save(id, user.id, user.role, body);
  }

  @Get(':id/editor/renders/:renderId')
  editorRender(@Param('id') id: string, @Param('renderId') renderId: string, @CurrentUser() user: { id: string }) {
    return this.editor.getRenderStatus(id, user.id, renderId);
  }

  @Post(':id/editor/renders/:renderId/cancel')
  @HttpCode(200)
  cancelEditorRender(@Param('id') id: string, @Param('renderId') renderId: string, @CurrentUser() user: { id: string }) {
    return this.editor.cancelRender(id, user.id, renderId);
  }

  @Get(':id/stream')
  stream(
    @Param('id') id: string,
    @Headers('range') range: string | undefined,
    @Res() res: Response,
    @CurrentUser() user: { id: string },
  ) {
    return this.clips.stream(id, range, res, user.id);
  }

  @Get(':id/thumbnail')
  thumbnail(
    @Param('id') id: string,
    @Res() res: Response,
    @CurrentUser() user: { id: string },
  ) {
    return this.clips.thumbnail(id, res, user.id);
  }

  @Get(':id/download')
  download(
    @Param('id') id: string,
    @Res() res: Response,
    @CurrentUser() user: { id: string },
  ) {
    return this.clips.download(id, res, user.id);
  }

  /** Regenerasi caption sosial dalam bahasa pilihan; 503 caption_unavailable bila LLM gagal. */
  @Post(':id/caption')
  @HttpCode(200)
  regenerateCaption(
    @Param('id') id: string,
    @Body() dto: RegenerateCaptionDto,
    @CurrentUser() user: { id: string },
  ) {
    return this.captions.regenerate(id, dto, user.id);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @Param('id') id: string,
    @CurrentUser() user: { id: string },
  ): Promise<void> {
    await this.clips.remove(id, user.id);
  }
}

function parseSourceRangeQuery(
  sourceStart: string | undefined,
  sourceEnd: string | undefined,
): { start: number; end: number } | undefined {
  if (sourceStart === undefined && sourceEnd === undefined) return undefined;
  if (sourceStart === undefined || sourceEnd === undefined) {
    throw new BadRequestException('sourceStart dan sourceEnd harus diisi bersamaan.');
  }
  return parseSourceRangePair(sourceStart, sourceEnd);
}

function parseSourceSegmentsQuery(sourceSegments: string | undefined): MediaCutSegment[] | undefined {
  if (sourceSegments === undefined) return undefined;
  const parsed = parseEditorSegmentsQuery(sourceSegments);
  if (!parsed || parsed.length < 2) {
    throw new BadRequestException('Rentang segmen pratinjau sumber tidak valid.');
  }
  return parsed;
}

function parseSourceRetryBody(body: unknown): {
  range?: { start: number; end: number };
  secondaryClipId?: string;
  segments?: MediaCutSegment[];
} {
  if (body === undefined) return {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('Body retry tidak valid.');
  }
  const { start, end, secondaryClipId, segments } = body as {
    start?: unknown;
    end?: unknown;
    secondaryClipId?: unknown;
    segments?: unknown;
  };
  if (secondaryClipId !== undefined) {
    if (typeof secondaryClipId !== 'string' || !secondaryClipId) throw new BadRequestException('ID video sekunder tidak valid.');
  }
  if (segments !== undefined) {
    if (start !== undefined || end !== undefined) {
      throw new BadRequestException('segments tidak dapat digabung dengan start dan end.');
    }
    if (secondaryClipId !== undefined) {
      throw new BadRequestException('segments tidak didukung untuk sumber sekunder.');
    }
    if (!Array.isArray(segments) || segments.length < 2) {
      throw new BadRequestException('Rentang segmen pratinjau sumber tidak valid.');
    }
    const normalized = normalizeEditorSourceSegments(segments as MediaCutSegment[]);
    if (!normalized || normalized.length < 2) {
      throw new BadRequestException('Rentang segmen pratinjau sumber tidak valid.');
    }
    return { segments: normalized };
  }
  if (start === undefined && end === undefined) return { secondaryClipId };
  if (typeof start !== 'number' || typeof end !== 'number') {
    throw new BadRequestException('Body retry membutuhkan start dan end numerik.');
  }
  return { secondaryClipId, range: parseSourceRangePair(String(start), String(end)) };
}

function parseSourceRangePair(rawStart: string, rawEnd: string): { start: number; end: number } {
  const start = Number(rawStart);
  const end = Number(rawEnd);
  if (typeof rawStart !== 'string' || typeof rawEnd !== 'string' || !rawStart.trim() || !rawEnd.trim()
    || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
    throw new BadRequestException('Rentang pratinjau sumber tidak valid.');
  }
  return { start, end };
}
