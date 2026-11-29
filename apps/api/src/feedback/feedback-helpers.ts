import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_COMMENT_MAX,
  FEEDBACK_SOURCES,
  type FeedbackCategory,
  type FeedbackSource,
} from '@clipper/shared';

export function normalizeFeedbackCategory(
  raw?: string | null,
): FeedbackCategory {
  if (raw && (FEEDBACK_CATEGORIES as readonly string[]).includes(raw)) {
    return raw as FeedbackCategory;
  }
  return 'general';
}

export function normalizeFeedbackSource(raw?: string | null): FeedbackSource {
  if (raw && (FEEDBACK_SOURCES as readonly string[]).includes(raw)) {
    return raw as FeedbackSource;
  }
  return 'menu';
}

export function sanitizeFeedbackComment(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, FEEDBACK_COMMENT_MAX);
  return trimmed.length > 0 ? trimmed : null;
}

export function sanitizeFeedbackPagePath(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, 120);
  if (!trimmed || !trimmed.startsWith('/')) return null;
  return trimmed;
}

export interface FeedbackRatingBucket {
  rating: number;
  count: number;
}

export function summarizeFeedbackRatings(buckets: FeedbackRatingBucket[]): {
  total: number;
  averageRating: number | null;
  distribution: Record<1 | 2 | 3 | 4 | 5, number>;
} {
  const distribution: Record<1 | 2 | 3 | 4 | 5, number> = {
    1: 0,
    2: 0,
    3: 0,
    4: 0,
    5: 0,
  };
  let total = 0;
  let weightedSum = 0;

  for (const bucket of buckets) {
    const rating = Math.trunc(bucket.rating);
    const count = Math.max(0, Math.trunc(bucket.count));
    if (rating < 1 || rating > 5 || count === 0) continue;
    distribution[rating as 1 | 2 | 3 | 4 | 5] += count;
    total += count;
    weightedSum += rating * count;
  }

  return {
    total,
    averageRating:
      total > 0 ? Math.round((weightedSum / total) * 100) / 100 : null,
    distribution,
  };
}
