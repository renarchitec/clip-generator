import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import type { ClipEditorActiveRendersResponse, UserRole } from '@clipper/shared';
import { ClipEditorService } from './clip-editor.service';
import { ClipEditorSourceService } from './clip-editor-source.service';
import { CurrentUser } from '../auth/current-user.decorator';
import { ClipCaptionsService } from './clip-captions.service';
import { ClipsService } from './clips.service';
import { RegenerateCaptionDto } from './dto/regenerate-caption.dto';

@Controller('clips')
export class ClipsController {
  constructor(
    private readonly clips: ClipsService,
    private readonly captions: ClipCaptionsService,
    private readonly editor: ClipEditorService,
    private readonly editorSource: ClipEditorSourceService,
  ) {}

  @Get()
  list(
    @Query('page') page: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('search') search: string | undefined,
    @CurrentUser() user: { id: string },
  ) {
    const parsedPage = Number.parseInt(page ?? '', 10);
    const parsedLimit = Number.parseInt(limit ?? '', 10);
    return this.clips.list(user.id, {
      page: Number.isFinite(parsedPage) ? parsedPage : 1,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : 24,
      search,
    });
  }

  /** Harus di atas rute :id agar tidak tertangkap sebagai id clip. */
  @Get('recent')
  recent(
    @Query('limit') limit: string | undefined,
    @CurrentUser() user: { id: string },
  ) {
    const parsed = Number.parseInt(limit ?? '', 10);
    return this.clips.recent(user.id, Number.isFinite(parsed) ? parsed : 8);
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

  @Get(':id/editor')
  getEditor(@Param('id') id: string, @CurrentUser() user: { id: string }) {
    return this.editor.get(id, user.id);
  }

  @Get(':id/editor/source')
  streamEditorSource(
    @Param('id') id: string,
    @Headers('range') range: string | undefined,
    @Res() res: Response,
    @CurrentUser() user: { id: string },
  ) {
    return this.editorSource.stream(id, user.id, range, res);
  }

  @Post(':id/editor/source/retry')
  @HttpCode(202)
  async retryEditorSource(
    @Param('id') id: string,
    @CurrentUser() user: { id: string },
  ) {
    const editor = await this.editor.get(id, user.id);
    if (editor.sourceUrl) {
      return editor.sourcePrep ?? { status: 'ready' as const, rangeKey: `${editor.settings.start}:${editor.settings.end}` };
    }
    return this.editorSource.retryPrepare(
      id,
      user.id,
      editor.clip.url,
      editor.settings.start,
      editor.settings.end,
    );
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
    return this.captions.regenerate(id, dto.language, user.id);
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
