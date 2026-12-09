import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { MulterModule } from '@nestjs/platform-express';
import { CLIP_IMPORT_SINGLE_MAX_BYTES } from '@clipper/shared';
import { QueueEvents } from 'bullmq';
import { AppConfig } from '../config/app-config.service';
import { QueueModule } from '../queue/queue.module';
import { CAPTION_QUEUE_NAME } from '../queue/queue.constants';
import { redisConnection } from '../queue/redis';
import { CAPTION_QUEUE_EVENTS, ClipCaptionsService } from './clip-captions.service';
import { EditorPreviewController } from './editor-preview.controller';
import { ClipsController } from './clips.controller';
import { ClipEditorFilmstripService } from './clip-editor-filmstrip.service';
import { ClipEditorService } from './clip-editor.service';
import { ClipEditorSourceService } from './clip-editor-source.service';
import { ClipMergeService } from './clip-merge.service';
import { diskUploadStorage, MediaModule } from '../media/media.module';
import { OutrosModule } from '../outros/outros.module';
import { WatermarksModule } from '../watermarks/watermarks.module';
import { PublicMediaController } from './public-media.controller';
import { CLIP_EDITOR_RENDER_LOOKUP, ClipsService } from './clips.service';

@Module({
  // QueueModule menyediakan koneksi BullMQ root; antrean `captions` didaftarkan lokal.
  imports: [
    QueueModule,
    MediaModule,
    WatermarksModule,
    OutrosModule,
    BullModule.registerQueue({ name: CAPTION_QUEUE_NAME }),
    MulterModule.registerAsync({
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        storage: diskUploadStorage(config.clipsDir),
        limits: { fileSize: CLIP_IMPORT_SINGLE_MAX_BYTES + 1, files: 1, fields: 10 },
      }),
    }),
  ],
  controllers: [ClipsController, PublicMediaController, EditorPreviewController],
  providers: [
    ClipsService,
    ClipCaptionsService,
    ClipEditorFilmstripService,
    ClipEditorService,
    ClipEditorSourceService,
    ClipMergeService,
    { provide: CLIP_EDITOR_RENDER_LOOKUP, useExisting: ClipEditorService },
    {
      provide: CAPTION_QUEUE_EVENTS,
      inject: [AppConfig],
      useFactory: (config: AppConfig) =>
        new QueueEvents(CAPTION_QUEUE_NAME, {
          connection: redisConnection(config.redisUrl),
        }),
    },
  ],
  exports: [ClipsService, ClipCaptionsService, ClipEditorService, ClipEditorSourceService],
})
export class ClipsModule {}
