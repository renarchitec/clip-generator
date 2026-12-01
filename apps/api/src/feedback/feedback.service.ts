import {
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  FEEDBACK_DAILY_LIMIT,
  type FeedbackItemResponse,
  type MyFeedbackResponse,
} from '@clipper/shared';
import { DemoService } from '../demo/demo.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateFeedbackDto } from './dto/create-feedback.dto';
import {
  normalizeFeedbackCategory,
  normalizeFeedbackSource,
  sanitizeFeedbackComment,
  sanitizeFeedbackPagePath,
} from './feedback-helpers';

const USER_FEEDBACK_LIST_LIMIT = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class FeedbackService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly demo?: DemoService,
  ) {}

  async create(
    userId: string,
    dto: CreateFeedbackDto,
  ): Promise<FeedbackItemResponse> {
    const since = new Date(Date.now() - DAY_MS);
    const recentCount = await this.prisma.feedback.count({
      where: {
        userId,
        createdAt: { gte: since },
      },
    });
    if (recentCount >= FEEDBACK_DAILY_LIMIT) {
      throw new HttpException(
        'Batas pengiriman masukan harian tercapai. Terima kasih atas masukan kamu, coba lagi besok.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    let jobId: string | null = null;
    if (dto.jobId) {
      const job = await this.prisma.job.findFirst({
        where: { id: dto.jobId, userId },
        select: { id: true },
      });
      if (!job) {
        throw new NotFoundException(`Job ${dto.jobId} tidak ditemukan.`);
      }
      jobId = job.id;
    }

    const category = normalizeFeedbackCategory(dto.category);
    const source = normalizeFeedbackSource(dto.source);
    const comment = sanitizeFeedbackComment(dto.comment);
    const pagePath = sanitizeFeedbackPagePath(dto.pagePath);

    const created = await this.prisma.feedback.create({
      data: {
        userId,
        jobId,
        rating: dto.rating,
        category,
        comment,
        source,
        pagePath,
      },
      select: {
        id: true,
        rating: true,
        category: true,
        comment: true,
        jobId: true,
        source: true,
        pagePath: true,
        createdAt: true,
      },
    });

    await this.demo?.recordEvent(userId, 'feedback_submitted', {
      rating: created.rating,
      category: created.category,
      source: created.source,
      hasComment: Boolean(created.comment),
      ...(created.jobId ? { jobId: created.jobId } : {}),
    });

    return {
      id: created.id,
      rating: created.rating,
      category: normalizeFeedbackCategory(created.category),
      comment: created.comment,
      jobId: created.jobId,
      source: normalizeFeedbackSource(created.source),
      pagePath: created.pagePath,
      createdAt: created.createdAt.toISOString(),
    };
  }

  async listForUser(userId: string): Promise<MyFeedbackResponse> {
    const rows = await this.prisma.feedback.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: USER_FEEDBACK_LIST_LIMIT,
      select: {
        id: true,
        rating: true,
        category: true,
        comment: true,
        jobId: true,
        source: true,
        pagePath: true,
        createdAt: true,
      },
    });

    return {
      items: rows.map((row) => ({
        id: row.id,
        rating: row.rating,
        category: normalizeFeedbackCategory(row.category),
        comment: row.comment,
        jobId: row.jobId,
        source: normalizeFeedbackSource(row.source),
        pagePath: row.pagePath,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }
}
