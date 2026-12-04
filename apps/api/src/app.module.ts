import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AdminModule } from './admin/admin.module';
import { ApiTokensModule } from './api-tokens/api-tokens.module';
import { AuthModule } from './auth/auth.module';
import { BriefsModule } from './briefs/briefs.module';
import { ClipsModule } from './clips/clips.module';
import { AppConfigModule } from './config/app-config.module';
import { validateEnv } from './config/env.validation';
import { McpModule } from './mcp/mcp.module';
import { MediaModule } from './media/media.module';
import { DemoModule } from './demo/demo.module';
import { FeedbackModule } from './feedback/feedback.module';
import { JobsModule } from './jobs/jobs.module';
import { FramesModule } from './frames/frames.module';
import { PreviewsModule } from './previews/previews.module';
import { PrismaModule } from './prisma/prisma.module';
import { PublishModule } from './publish/publish.module';
import { SocialModule } from './social/social.module';
import { SystemModule } from './system/system.module';
import { OutrosModule } from './outros/outros.module';
import { TemplatesModule } from './templates/templates.module';
import { WorkspacesModule } from './workspaces/workspaces.module';
import { YtdlpCookiesModule } from './ytdlp-cookies/ytdlp-cookies.module';
import { WatermarksModule } from './watermarks/watermarks.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    AppConfigModule,
    PrismaModule,
    DemoModule,
    AuthModule,
    AdminModule,
    FeedbackModule,
    JobsModule,
    MediaModule,
    WatermarksModule,
    OutrosModule,
    PreviewsModule,
    FramesModule,
    ClipsModule,
    BriefsModule,
    TemplatesModule,
    WorkspacesModule,
    SocialModule,
    PublishModule,
    SystemModule,
    ApiTokensModule,
    YtdlpCookiesModule,
    McpModule,
  ],
})
export class AppModule {}
