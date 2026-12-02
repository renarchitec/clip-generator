import { HttpException, ValidationPipe } from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  ASPECT_RATIOS,
  CAPTION_LANGUAGES,
  TRANSCRIPT_SOURCES,
} from '@clipper/shared';
import type { AuthUser } from '../auth/auth.types';
import type { ClipCaptionsService } from '../clips/clip-captions.service';
import type { ClipsService } from '../clips/clips.service';
import { RegenerateCaptionDto } from '../clips/dto/regenerate-caption.dto';
import type { DemoService } from '../demo/demo.service';
import { CreateJobDto } from '../jobs/dto/create-job.dto';
import type { JobsService } from '../jobs/jobs.service';
import { BatchSchedulePublishDto, PublishClipDto } from '../publish/dto/publish-clip.dto';
import { RefreshMetricsDto } from '../publish/dto/refresh-metrics.dto';
import type { PublicationMetricsService } from '../publish/publication-metrics.service';
import type { PublishService } from '../publish/publish.service';
import type { SocialService } from '../social/social.service';
import { buildTemplateJobPayload, summarizeTemplateSettings } from '../templates/template-job-payload';
import type { TemplatesService } from '../templates/templates.service';

export interface McpDeps {
  jobs: Pick<JobsService, 'create' | 'findAll' | 'findOne' | 'cancel' | 'retry'>;
  clips: Pick<ClipsService, 'list' | 'get'>;
  captions: Pick<ClipCaptionsService, 'regenerate'>;
  publish: Pick<PublishService, 'publish' | 'batchSchedule' | 'listForClip' | 'cancel' | 'retry'>;
  metrics: Pick<PublicationMetricsService, 'refreshClipMetrics' | 'refreshUserMetrics'>;
  social: Pick<SocialService, 'listAccounts'>;
  demo: Pick<DemoService, 'assertPublishOrSocialAllowed'>;
  templates: Pick<TemplatesService, 'list' | 'resolveForJob'>;
  /** Base URL publik (PUBLIC_WEB_URL) untuk membangun downloadUrl absolut. */
  publicWebUrl: string;
}

export const MCP_TOOL_NAMES = [
  'list_social_accounts',
  'list_templates',
  'create_job',
  'list_jobs',
  'get_job',
  'cancel_job',
  'retry_job',
  'list_clips',
  'get_clip',
  'regenerate_caption',
  'publish_clip',
  'schedule_job_publish',
  'list_publications',
  'cancel_publication',
  'retry_publication',
  'refresh_metrics',
] as const;

const LIST_JOBS_LIMIT = 20;

/** Validasi sama persis dengan pipa global HTTP (whitelist + transform + default DTO). */
const pipe = new ValidationPipe({ whitelist: true, transform: true });
async function toDto<T>(metatype: new () => T, value: unknown): Promise<T> {
  return (await pipe.transform(value ?? {}, { type: 'body', metatype })) as T;
}

function ok(data: unknown): CallToolResult {
  const structured = (data && typeof data === 'object' && !Array.isArray(data)
    ? data
    : { items: data }) as Record<string, unknown>;
  return {
    content: [{ type: 'text', text: JSON.stringify(structured) }],
    structuredContent: structured,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (typeof response === 'string') return response;
    const message = (response as { message?: unknown }).message;
    if (Array.isArray(message)) return message.join('; ');
    if (typeof message === 'string') return message;
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

async function run(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: errorMessage(error) }] };
  }
}

const iso = (value: Date | string | null | undefined) =>
  value instanceof Date ? value.toISOString() : (value ?? null);

const id = (label: string) => z.string().min(1).max(64).describe(label);

const tiktokOptions = z
  .object({
    privacyLevel: z.string().describe('TikTok privacy_level from creator info, e.g. PUBLIC_TO_EVERYONE or SELF_ONLY.'),
    disableComment: z.boolean(),
    disableDuet: z.boolean(),
    disableStitch: z.boolean(),
    brandContent: z.boolean(),
    brandOrganic: z.boolean(),
  })
  .describe('Required TikTok Direct Post options when posting to TikTok in direct mode.');

type ToolConfig<S extends z.ZodRawShape> = {
  description: string;
  inputSchema?: S;
  annotations?: { readOnlyHint?: boolean };
};
type LooseRegister = (
  name: string,
  config: Record<string, unknown>,
  cb: (args: never) => Promise<CallToolResult>,
) => unknown;

/**
 * Pembungkus `registerTool`: generik SDK + zod 3.25 memicu TS2589/OOM di tsc,
 * jadi tipe argumen handler diturunkan sendiri lewat `z.infer`. Validasi runtime tetap oleh SDK.
 */
function addTool<S extends z.ZodRawShape>(
  server: McpServer,
  name: (typeof MCP_TOOL_NAMES)[number],
  config: ToolConfig<S>,
  cb: (args: z.infer<z.ZodObject<S>>) => Promise<CallToolResult>,
): void {
  (server.registerTool.bind(server) as unknown as LooseRegister)(name, config, cb as (args: never) => Promise<CallToolResult>);
}

const privacy = z.enum(['public', 'unlisted', 'private']);
const publishMode = z.enum(['direct', 'inbox']);

/** Satu McpServer per request; semua tool memakai identitas `user` dari AuthGuard. */
export function buildMcpServer(deps: McpDeps, user: AuthUser): McpServer {
  const server = new McpServer({ name: 'dartclip', version: '1.0.0' });
  const userId = user.id;
  const assertPublish = () => deps.demo.assertPublishOrSocialAllowed(user.role);
  const downloadUrl = (clipId: string) =>
    `${deps.publicWebUrl.replace(/\/+$/, '')}/api/clips/${clipId}/download`;

  addTool(server, 'list_social_accounts',
    {
      description:
        'List the social media accounts (YouTube, TikTok, Instagram) connected to this DartClip user. Use the returned account ids as publish targets.',
      annotations: { readOnlyHint: true },
    },
    () => run(async () => ({ accounts: user.role === 'demo' ? [] : await deps.social.listAccounts(userId) })),
  );

  addTool(server, 'list_templates',
    {
      description:
        'List the saved workspace templates (presets for layout, captions, hook, watermarks, outro, language). The default template is applied automatically by create_job; when the user names a template, call this first and pass its id as create_job templateId.',
      annotations: { readOnlyHint: true },
    },
    () =>
      run(async () => ({
        templates: (await deps.templates.list(userId)).map((template) => ({
          id: template.id,
          name: template.name,
          isDefault: template.isDefault,
          summary: summarizeTemplateSettings(template.settings),
        })),
      })),
  );

  addTool(server, 'create_job',
    {
      description:
        'Start a clip generation job from a YouTube, TikTok or Instagram video URL. Mode "auto" lets AI pick the best moments; "manual" renders the given time ranges. Settings come from a workspace template: templateId if given (see list_templates), otherwise the user\'s default template unless useDefaultTemplate is false. Explicit arguments override the template. Returns the job id and the applied template; poll get_job until status is done.',
      inputSchema: {
        url: z.string().url().describe('Source video URL (YouTube, TikTok or Instagram).'),
        templateId: z.string().min(1).max(64).optional().describe('Workspace template id from list_templates. Use it when the user names a template.'),
        useDefaultTemplate: z.boolean().optional().describe('Apply the default template when templateId is omitted (default true). Set false for plain defaults.'),
        mode: z.enum(['auto', 'manual']).optional().describe('auto = AI picks moments; manual = use ranges. Default: template mode, else auto.'),
        clipCount: z.number().int().min(1).max(10).optional().describe('Number of clips for auto mode (default: template, else 3).'),
        targetDurationSec: z.number().int().min(15).max(180).optional().describe('Target clip length in seconds (default: template, else 45).'),
        ranges: z
          .array(
            z.object({
              start: z.number().min(0).describe('Start time in seconds.'),
              end: z.number().min(0).describe('End time in seconds.'),
              title: z.string().max(70).optional(),
              hookText: z.string().max(80).optional(),
            }),
          )
          .optional()
          .describe('Required for manual mode: time ranges to cut.'),
        description: z.string().max(2000).optional().describe('Content brief: what kind of moments to look for. Replaces the template brief.'),
        aspectRatio: z.enum(ASPECT_RATIOS).optional().describe('Output aspect ratio (default: template, else 9:16).'),
        captionLanguage: z.enum(CAPTION_LANGUAGES).optional().describe('Social caption language: auto (follow transcript), id, en.'),
        customHashtags: z
          .union([z.string().max(500), z.array(z.string().max(100)).max(30)])
          .optional()
          .describe('Extra hashtags added to every clip caption. Replaces the template hashtags.'),
        transcriptSource: z.enum(TRANSCRIPT_SOURCES).optional().describe('Transcript source (default: template, else youtube captions).'),
      },
    },
    ({ templateId, useDefaultTemplate, ...args }) =>
      run(async () => {
        const resolved = await deps.templates.resolveForJob(userId, {
          templateId,
          useDefault: useDefaultTemplate !== false,
        });
        let body: Record<string, unknown> = { ...args, mode: args.mode ?? 'auto' };
        let skipped: string[] = [];
        if (resolved) {
          const built = buildTemplateJobPayload(resolved.template.settings, args, {
            isDemo: user.role === 'demo',
            watermarkKinds: resolved.watermarkKinds,
            outroIds: resolved.outroIds,
          });
          body = { url: args.url, ...built.payload };
          skipped = built.skipped;
        }
        const dto = await toDto(CreateJobDto, body);
        const job = await deps.jobs.create(dto, userId, user.role);
        return {
          id: job.id,
          status: job.status,
          mode: job.mode,
          url: job.url,
          createdAt: iso(job.createdAt),
          templateId: resolved?.template.id ?? null,
          templateName: resolved?.template.name ?? null,
          ...(skipped.length ? { templateSkipped: skipped } : {}),
        };
      }),
  );

  addTool(server, 'list_jobs',
    {
      description: `List the ${LIST_JOBS_LIMIT} most recent clip generation jobs with status and progress.`,
      annotations: { readOnlyHint: true },
    },
    () =>
      run(async () => {
        const jobs = await deps.jobs.findAll(userId, { take: LIST_JOBS_LIMIT });
        return {
          jobs: jobs.map((job) => ({
            id: job.id,
            url: job.url,
            status: job.status,
            stage: job.stage,
            progress: job.progress,
            error: job.error,
            clipsCount: job.clipsCount,
            createdAt: iso(job.createdAt),
          })),
        };
      }),
  );

  addTool(server, 'get_job',
    {
      description: 'Get one job: status (queued, running, done, failed, cancelled), progress 0-100, error, and its clips.',
      inputSchema: { jobId: id('Job id.') },
      annotations: { readOnlyHint: true },
    },
    ({ jobId }) =>
      run(async () => {
        const job = await deps.jobs.findOne(jobId, userId);
        return {
          id: job.id,
          url: job.url,
          status: job.status,
          stage: job.stage,
          progress: job.progress,
          message: job.message,
          error: job.error,
          createdAt: iso(job.createdAt),
          finishedAt: iso(job.finishedAt),
          clips: job.clips.map((clip) => ({
            id: clip.id,
            title: clip.title,
            durationSec: Math.round((clip.endSec - clip.startSec) * 10) / 10,
            viralScore: clip.viralScore,
          })),
        };
      }),
  );

  addTool(server, 'cancel_job',
    {
      description: 'Cancel a queued or running job. Finished jobs are returned unchanged.',
      inputSchema: { jobId: id('Job id.') },
    },
    ({ jobId }) =>
      run(async () => {
        const job = await deps.jobs.cancel(jobId, userId, user.role);
        return { id: job.id, status: job.status };
      }),
  );

  addTool(server, 'retry_job',
    {
      description: 'Create a new job from the settings of a failed or cancelled job. Returns the new job id.',
      inputSchema: { jobId: id('Failed or cancelled job id.') },
    },
    ({ jobId }) =>
      run(async () => {
        const job = await deps.jobs.retry(jobId, userId, user.role);
        return { id: job.id, status: job.status };
      }),
  );

  addTool(server, 'list_clips',
    {
      description: 'List finished clips across all jobs, newest first, with pagination and title/URL search.',
      inputSchema: {
        page: z.number().int().min(1).optional(),
        limit: z.number().int().min(1).max(48).optional().describe('Page size (default 24).'),
        search: z.string().max(200).optional().describe('Filter by clip title or source URL.'),
      },
      annotations: { readOnlyHint: true },
    },
    ({ page, limit, search }) =>
      run(async () => {
        const result = await deps.clips.list(userId, { page, limit, search });
        return {
          ...result,
          items: result.items.map((clip) => ({
            id: clip.id,
            jobId: clip.job.id,
            title: clip.title,
            durationSec: Math.round((clip.endSec - clip.startSec) * 10) / 10,
            viralScore: clip.viralScore,
            createdAt: iso(clip.createdAt),
          })),
        };
      }),
  );

  addTool(server, 'get_clip',
    {
      description:
        'Get one clip with title, duration, viral score, hook, caption, hashtags, per-platform captions, publications, and downloadUrl (requires the same Bearer token).',
      inputSchema: { clipId: id('Clip id.') },
      annotations: { readOnlyHint: true },
    },
    ({ clipId }) =>
      run(async () => {
        const clip = await deps.clips.get(clipId, userId);
        return {
          id: clip.id,
          jobId: clip.job.id,
          sourceUrl: clip.job.url,
          aspectRatio: clip.job.aspectRatio,
          title: clip.title,
          durationSec: Math.round((clip.endSec - clip.startSec) * 10) / 10,
          viralScore: clip.viralScore,
          hookText: clip.hookText,
          caption: clip.caption,
          hashtags: clip.hashtags,
          platformCaptions: clip.platformCaptions,
          publications: clip.publications,
          downloadUrl: downloadUrl(clip.id),
          createdAt: iso(clip.createdAt),
        };
      }),
  );

  addTool(server, 'regenerate_caption',
    {
      description: 'Regenerate the social caption and hashtags of a clip with AI in the chosen language. May take up to a minute.',
      inputSchema: {
        clipId: id('Clip id.'),
        language: z.enum(CAPTION_LANGUAGES).describe('auto, id or en.'),
      },
    },
    ({ clipId, language }) =>
      run(async () => {
        const dto = await toDto(RegenerateCaptionDto, { language });
        return deps.captions.regenerate(clipId, dto.language, userId);
      }),
  );

  addTool(server, 'publish_clip',
    {
      description:
        'Publish (upload) a clip to one or more connected social accounts, now or at scheduledAt. YouTube targets need title and privacy; TikTok direct posts need tiktok options.',
      inputSchema: {
        clipId: id('Clip id.'),
        scheduledAt: z.string().optional().describe('ISO 8601 time to publish all targets; omit to publish now.'),
        coverTimestampMs: z.number().int().min(0).optional().describe('Video frame (ms) used as cover/thumbnail.'),
        targets: z
          .array(
            z.object({
              accountId: id('Social account id from list_social_accounts.'),
              title: z.string().optional().describe('Video title (required for YouTube).'),
              caption: z.string().describe('Post caption / description.'),
              privacy: privacy.optional().describe('YouTube privacy (required for YouTube).'),
              mode: publishMode.optional().describe('TikTok: direct post or inbox draft.'),
              tiktok: tiktokOptions.optional(),
              madeForKids: z.boolean().optional(),
              scheduledAt: z.string().optional().describe('ISO 8601 time for this target only.'),
            }),
          )
          .min(1)
          .max(5),
      },
    },
    ({ clipId, ...body }) =>
      run(async () => {
        assertPublish();
        const dto = await toDto(PublishClipDto, body);
        return { publications: await deps.publish.publish(clipId, dto, userId) };
      }),
  );

  addTool(server, 'schedule_job_publish',
    {
      description:
        'Schedule all (or selected) clips of a finished job to the given accounts, spaced intervalHours apart starting at startAt.',
      inputSchema: {
        jobId: id('Finished job id.'),
        clipIds: z.array(z.string()).max(20).optional().describe('Subset of clip ids; omit for all clips.'),
        accountIds: z.array(z.string()).min(1).max(5),
        startAt: z.string().optional().describe('ISO 8601 time of the first post; omit to start now.'),
        intervalHours: z.number().min(0.5).max(168),
        privacy: privacy.optional(),
        madeForKids: z.boolean().optional(),
        tiktokMode: publishMode.optional(),
        tiktok: tiktokOptions.optional(),
      },
    },
    ({ jobId, ...body }) =>
      run(async () => {
        assertPublish();
        const dto = await toDto(BatchSchedulePublishDto, body);
        return deps.publish.batchSchedule(jobId, dto, userId);
      }),
  );

  addTool(server, 'list_publications',
    {
      description: 'List publications (uploads to social platforms) of one clip with status, URLs, and metrics.',
      inputSchema: { clipId: id('Clip id.') },
      annotations: { readOnlyHint: true },
    },
    ({ clipId }) =>
      run(async () => ({
        publications: user.role === 'demo' ? [] : await deps.publish.listForClip(clipId, userId),
      })),
  );

  addTool(server, 'cancel_publication',
    {
      description: 'Cancel a scheduled or queued publication.',
      inputSchema: { publicationId: id('Publication id.') },
    },
    ({ publicationId }) =>
      run(async () => {
        assertPublish();
        return deps.publish.cancel(publicationId, userId);
      }),
  );

  addTool(server, 'retry_publication',
    {
      description: 'Retry a failed publication.',
      inputSchema: { publicationId: id('Publication id.') },
    },
    ({ publicationId }) =>
      run(async () => {
        assertPublish();
        return deps.publish.retry(publicationId, userId);
      }),
  );

  addTool(server, 'refresh_metrics',
    {
      description:
        'Refresh view/like/comment counts from the platforms. Pass clipId for one clip, clipIds for several, or nothing for all of the user\'s publications. Rate limited.',
      inputSchema: {
        clipId: z.string().min(1).max(64).optional(),
        clipIds: z.array(z.string()).max(50).optional(),
      },
    },
    ({ clipId, clipIds }) =>
      run(async () => {
        assertPublish();
        if (clipId) return deps.metrics.refreshClipMetrics(userId, clipId);
        const dto = await toDto(RefreshMetricsDto, { clipIds });
        return deps.metrics.refreshUserMetrics(userId, dto.clipIds);
      }),
  );

  return server;
}
