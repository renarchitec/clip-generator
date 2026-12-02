import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { SocialPlatform } from '@clipper/shared';
import type { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { AppConfig } from '../config/app-config.service';
import { DemoService } from '../demo/demo.service';
import { SocialAppCredentialsService } from './app-credentials.service';
import { buildSettingsRedirect } from './oauth';
import { SocialProviderError } from './social-provider';
import { SocialService } from './social.service';

@Controller('social')
export class SocialController {
  constructor(
    private readonly social: SocialService,
    private readonly credentials: SocialAppCredentialsService,
    private readonly config: AppConfig,
    private readonly demo: DemoService,
  ) {}

  @Get('app-credentials')
  appCredentials(@CurrentUser() user: AuthUser) {
    return this.credentials.view(user.id);
  }

  @Put('app-credentials')
  saveAppCredentials(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    this.demo.assertPublishOrSocialAllowed(user.role);
    return this.credentials.save(user.id, body);
  }

  @Get('providers')
  providers(@CurrentUser() user: AuthUser) {
    return this.social.listProviders(user.id);
  }

  @Get('accounts')
  accounts(@CurrentUser() user: AuthUser) {
    if (user.role === 'demo') return [];
    return this.social.listAccounts(user.id);
  }

  @Delete('accounts/:id')
  @HttpCode(204)
  async removeAccount(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<void> {
    this.demo.assertPublishOrSocialAllowed(user.role);
    await this.social.removeAccount(id, user.id);
  }

  @Get('accounts/:id/tiktok/creator-info')
  tiktokCreatorInfo(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
  ) {
    this.demo.assertPublishOrSocialAllowed(user.role);
    return this.social.tiktokCreatorInfo(id, user.id);
  }

  @Get('youtube/connect')
  youtubeConnect(
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
  ): Promise<void> {
    this.demo.assertPublishOrSocialAllowed(user.role);
    return this.connect(req, res, user.id, 'youtube');
  }

  @Get('youtube/callback')
  youtubeCallback(
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
    @Query('code') code?: string,
    @Query('state') state?: string,
  ): Promise<void> {
    this.demo.assertPublishOrSocialAllowed(user.role);
    return this.callback(res, user.id, 'youtube', code, state);
  }

  @Get('tiktok/connect')
  tiktokConnect(
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
  ): Promise<void> {
    this.demo.assertPublishOrSocialAllowed(user.role);
    return this.connect(req, res, user.id, 'tiktok');
  }

  @Get('tiktok/callback')
  tiktokCallback(
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
    @Query('code') code?: string,
    @Query('state') state?: string,
    @Query('error') providerError?: string,
  ): Promise<void> {
    this.demo.assertPublishOrSocialAllowed(user.role);
    // TikTok mengirim ?error=access_denied bila pengguna menolak.
    if (providerError) {
      this.redirectError(res, new SocialProviderError('access_denied'), 'oauth_failed');
      return Promise.resolve();
    }
    return this.callback(res, user.id, 'tiktok', code, state);
  }

  @Get('instagram/connect')
  instagramConnect(
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
  ): Promise<void> {
    this.demo.assertPublishOrSocialAllowed(user.role);
    return this.connect(req, res, user.id, 'instagram');
  }

  @Get('instagram/callback')
  instagramCallback(
    @Res() res: Response,
    @CurrentUser() user: AuthUser,
    @Query('code') code?: string,
    @Query('state') state?: string,
    @Query('error') providerError?: string,
  ): Promise<void> {
    this.demo.assertPublishOrSocialAllowed(user.role);
    // Instagram mengirim ?error=access_denied bila pengguna menolak.
    if (providerError) {
      const code =
        providerError === 'access_denied' ? 'access_denied' : 'oauth_failed';
      this.redirectError(res, new SocialProviderError(code), 'oauth_failed');
      return Promise.resolve();
    }
    return this.callback(res, user.id, 'instagram', code, state);
  }

  private async connect(
    req: Request,
    res: Response,
    userId: string,
    platform: SocialPlatform,
  ): Promise<void> {
    const accept = req.headers.accept;
    const json = (Array.isArray(accept) ? accept.join(',') : accept ?? '').includes('application/json');
    try {
      const url = await this.social.connectUrl(userId, platform);
      if (json) {
        res.status(200).json({ url });
        return;
      }
      res.redirect(302, url);
    } catch (error) {
      if (json) {
        const candidate = error instanceof SocialProviderError ? error.code : 'oauth_start';
        const code = /^[a-z_]{1,40}$/.test(candidate) ? candidate : 'oauth_start';
        res.status(400).json({ message: code });
        return;
      }
      this.redirectError(res, error, 'oauth_start');
    }
  }

  private async callback(
    res: Response,
    userId: string,
    platform: SocialPlatform,
    code: string | undefined,
    state: string | undefined,
  ): Promise<void> {
    try {
      await this.social.completeCallback(userId, platform, code, state);
      res.redirect(
        302,
        buildSettingsRedirect(this.config.publicWebUrl, { connected: platform }),
      );
    } catch (error) {
      this.redirectError(res, error, 'oauth_failed');
    }
  }

  private redirectError(res: Response, error: unknown, fallback: string): void {
    const candidate = error instanceof SocialProviderError ? error.code : fallback;
    const code = /^[a-z_]{1,40}$/.test(candidate) ? candidate : fallback;
    res.redirect(
      302,
      buildSettingsRedirect(this.config.publicWebUrl, { social_error: code }),
    );
  }
}
