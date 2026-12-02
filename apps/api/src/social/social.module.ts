import { Module } from '@nestjs/common';
import { SocialAppCredentialsService } from './app-credentials.service';
import { OAuthStateStore } from './oauth-state.store';
import { SocialController } from './social.controller';
import {
  InstagramProvider,
  TiktokProvider,
  YoutubeProvider,
} from './social-provider';
import { SocialService } from './social.service';

@Module({
  controllers: [SocialController],
  providers: [
    OAuthStateStore,
    YoutubeProvider,
    TiktokProvider,
    InstagramProvider,
    SocialAppCredentialsService,
    SocialService,
  ],
  exports: [SocialService, SocialAppCredentialsService],
})
export class SocialModule {}
