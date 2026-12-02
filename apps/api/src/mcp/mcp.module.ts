import { Module } from '@nestjs/common';
import { ClipsModule } from '../clips/clips.module';
import { JobsModule } from '../jobs/jobs.module';
import { PublishModule } from '../publish/publish.module';
import { SocialModule } from '../social/social.module';
import { TemplatesModule } from '../templates/templates.module';
import { McpController } from './mcp.controller';

@Module({
  imports: [JobsModule, ClipsModule, PublishModule, SocialModule, TemplatesModule],
  controllers: [McpController],
})
export class McpModule {}
