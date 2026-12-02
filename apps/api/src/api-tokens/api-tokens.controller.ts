import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { ApiTokensService } from './api-tokens.service';
import { CreateApiTokenDto } from './dto/create-api-token.dto';

/** Pengelolaan token API hanya lewat sesi login, supaya token bocor tidak bisa menerbitkan token baru. */
function assertSessionAuth(request: Request): void {
  if (request.authKind !== 'session') {
    throw new ForbiddenException('Token API hanya bisa dikelola dari sesi login di aplikasi web.');
  }
}

@Controller('api-tokens')
export class ApiTokensController {
  constructor(private readonly tokens: ApiTokensService) {}

  @Get()
  list(@Req() request: Request, @CurrentUser() user: AuthUser) {
    assertSessionAuth(request);
    return this.tokens.list(user.id);
  }

  @Post()
  @HttpCode(201)
  create(
    @Req() request: Request,
    @Body() dto: CreateApiTokenDto,
    @CurrentUser() user: AuthUser,
  ) {
    assertSessionAuth(request);
    return this.tokens.create(user, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  async revoke(
    @Req() request: Request,
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<void> {
    assertSessionAuth(request);
    await this.tokens.revoke(id, user.id);
  }
}
