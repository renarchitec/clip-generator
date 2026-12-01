import { Body, Controller, Get, Post } from '@nestjs/common';
import type { FeedbackItemResponse, MyFeedbackResponse } from '@clipper/shared';
import type { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/current-user.decorator';
import { CreateFeedbackDto } from './dto/create-feedback.dto';
import { FeedbackService } from './feedback.service';

@Controller('feedback')
export class FeedbackController {
  constructor(private readonly feedback: FeedbackService) {}

  @Post()
  create(
    @Body() dto: CreateFeedbackDto,
    @CurrentUser() user: AuthUser,
  ): Promise<FeedbackItemResponse> {
    return this.feedback.create(user.id, dto);
  }

  @Get('me')
  listMine(@CurrentUser() user: AuthUser): Promise<MyFeedbackResponse> {
    return this.feedback.listForUser(user.id);
  }
}
