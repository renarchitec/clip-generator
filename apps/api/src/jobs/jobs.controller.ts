import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  MessageEvent,
  Param,
  Patch,
  Post,
  Query,
  Sse,
} from '@nestjs/common';
import { Observable, concat, map, of } from 'rxjs';
import type { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { JobEventsService } from '../queue/job-events.service';
import { CreateJobDto } from './dto/create-job.dto';
import { BulkDeleteJobsDto, SetJobWorkspaceDto } from './dto/set-job-workspace.dto';
import { UpdateJobDto } from './dto/update-job.dto';
import { JobsService } from './jobs.service';
import { LiveSourceService } from './live-source.service';

@Controller('jobs')
export class JobsController {
  constructor(
    private readonly jobs: JobsService,
    private readonly jobEvents: JobEventsService,
    private readonly liveSource: LiveSourceService,
  ) {}

  @Post()
  create(@Body() dto: CreateJobDto, @CurrentUser() user: AuthUser) {
    return this.jobs.create(dto, user.id, user.role);
  }

  @Get()
  findAll(@CurrentUser() user: { id: string }, @Query('workspaceId') workspaceId?: string) {
    return this.jobs.findAll(user.id, { workspaceId });
  }

  /** Deteksi info channel sumber (oEmbed allowlist + parser URL) untuk live preview source watermark. */
  @Get('source-info')
  async sourceInfo(
    @CurrentUser() user: { id: string },
    @Query('url') url?: string,
    @Query('live') live?: string,
  ) {
    if (!url || !/^https?:\/\//i.test(url.trim())) {
      throw new BadRequestException('Parameter url wajib berupa URL http/https yang valid.');
    }
    const [channel, source] = await Promise.all([
      this.jobs.getSourceInfo(url),
      live === '1' ? this.liveSource.probe(url.trim(), user.id) : undefined,
    ]);
    return { ...channel, ...source };
  }

  /** Hapus massal job terminal (done/failed/cancelled); ID aktif, asing, atau hilang dilewati. */
  @Post('bulk-delete')
  @HttpCode(200)
  bulkDelete(@Body() dto: BulkDeleteJobsDto, @CurrentUser() user: AuthUser) {
    return this.jobs.bulkDelete(user.id, dto.jobIds, user.role);
  }

  @Get(':id')
  findOne(@Param('id') id: string, @CurrentUser() user: { id: string }) {
    return this.jobs.findOne(id, user.id);
  }

  /** Ubah konfigurasi job yang sudah ada dan jalankan ulang dengan Job ID yang sama. */
  @Patch(':id')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateJobDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.jobs.update(id, dto, user.id, user.role);
  }

  @Patch(':id/workspace')
  setWorkspace(
    @Param('id') id: string,
    @Body() dto: SetJobWorkspaceDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.jobs.setWorkspace(user.id, id, dto.workspaceId);
  }

  /** Idempoten: job yang sudah selesai/gagal/dibatalkan dikembalikan apa adanya. */
  @Post(':id/cancel')
  cancel(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.jobs.cancel(id, user.id, user.role);
  }

  /** Buat job baru dari konfigurasi job lama; hanya job failed/cancelled. */
  @Post(':id/retry')
  retry(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.jobs.retry(id, user.id, user.role);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @Param('id') id: string,
    @CurrentUser() user: { id: string },
  ): Promise<void> {
    await this.jobs.remove(id, user.id);
  }

  @Sse(':id/events')
  async stream(
    @Param('id') id: string,
    @CurrentUser() user: { id: string },
  ): Promise<Observable<MessageEvent>> {
    // State sekarang dikirim lebih dulu supaya klien SSE tidak perlu request terpisah.
    const current = await this.jobs.snapshot(id, user.id);

    if (
      current.status === 'done' ||
      current.status === 'failed' ||
      current.status === 'cancelled'
    ) {
      return of({ data: current } as MessageEvent);
    }

    return concat(
      of({ data: current } as MessageEvent),
      this.jobEvents.watch(id).pipe(map((snapshot) => ({ data: snapshot }))),
    );
  }
}
