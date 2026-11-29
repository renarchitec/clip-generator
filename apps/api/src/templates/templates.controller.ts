import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import type { WorkspaceTemplateResponse } from '@clipper/shared';
import type { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import {
  CreateWorkspaceTemplateDto,
  UpdateWorkspaceTemplateDto,
} from './dto/template.dto';
import { TemplatesService } from './templates.service';

@Controller('templates')
export class TemplatesController {
  constructor(private readonly templates: TemplatesService) {}

  @Get()
  list(@CurrentUser() user: AuthUser): Promise<WorkspaceTemplateResponse[]> {
    return this.templates.list(user.id);
  }

  @Post()
  @HttpCode(201)
  create(
    @Body() dto: CreateWorkspaceTemplateDto,
    @CurrentUser() user: AuthUser,
  ): Promise<WorkspaceTemplateResponse> {
    return this.templates.create(user.id, dto);
  }

  @Patch(':id')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateWorkspaceTemplateDto,
    @CurrentUser() user: AuthUser,
  ): Promise<WorkspaceTemplateResponse> {
    return this.templates.update(id, user.id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<void> {
    await this.templates.remove(id, user.id);
  }
}
