import { Global, Module } from '@nestjs/common';
import { YtdlpCookiesController } from './ytdlp-cookies.controller';
import { YtdlpCookiesService } from './ytdlp-cookies.service';

@Global()
@Module({
  controllers: [YtdlpCookiesController],
  providers: [YtdlpCookiesService],
  exports: [YtdlpCookiesService],
})
export class YtdlpCookiesModule {}
