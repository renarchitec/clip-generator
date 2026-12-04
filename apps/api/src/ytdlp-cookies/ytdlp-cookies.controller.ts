import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Put,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import type { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { YtdlpCookiesService } from './ytdlp-cookies.service';

function assertSessionAuth(request: Request): void {
  if (request.authKind !== 'session') {
    throw new ForbiddenException('Cookies can only be managed from a login session.');
  }
}

@Controller('ytdlp-cookies')
export class YtdlpCookiesController {
  constructor(private readonly cookies: YtdlpCookiesService) {}

  @Get()
  status(@Req() request: Request, @CurrentUser() user: AuthUser) {
    assertSessionAuth(request);
    return this.cookies.status(user.id);
  }

  @Put()
  save(@Req() request: Request, @Body() body: unknown, @CurrentUser() user: AuthUser) {
    assertSessionAuth(request);
    return this.cookies.save(user.id, body);
  }

  @Delete()
  @HttpCode(204)
  async clear(@Req() request: Request, @CurrentUser() user: AuthUser) {
    assertSessionAuth(request);
    await this.cookies.clear(user.id);
  }
}
