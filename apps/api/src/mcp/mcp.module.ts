import { Module } from '@nestjs/common';
import { ClipsModule } from '../clips/clips.module';
import { JobsModule } from '../jobs/jobs.module';
import { PublishModule } from '../publish/publish.module';
import { SocialModule } from '../social/social.module';
import { McpController } from './mcp.controller';

@Module({
  imports: [JobsModule, ClipsModule, PublishModule, SocialModule],
  controllers: [McpController],
})
export class McpModule {}
