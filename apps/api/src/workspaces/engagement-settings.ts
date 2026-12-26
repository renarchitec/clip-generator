import {
  HOOK_DISPLAY_MODES,
  HOOK_OVERLAY_DURATION_PRESETS,
  HOOK_OVERLAY_POSITIONS,
  CLIP_GOALS,
  MICRO_PROMPT_PRESET_IDS,
  isClipGoal,
  normalizeWorkspaceCaptionContext,
  normalizeYoutubeCategoryId,
  type ClipGoal,
  type HookOverlayDuration,
  type WorkspaceCaptionContext,
  type WorkspaceEngagementSettings,
} from '@clipper/shared';
import { z } from 'zod';

export const hookDisplayModeSchema = z.enum(HOOK_DISPLAY_MODES);
export const hookOverlayPositionSchema = z.enum(HOOK_OVERLAY_POSITIONS).nullable();
export const hookOverlayDurationSchema = z.custom<HookOverlayDuration>(
  (value) => value === 'full_clip' || HOOK_OVERLAY_DURATION_PRESETS.some((seconds) => value === seconds),
);
export const microPromptSchema = z.object({
  presetId: z.enum(MICRO_PROMPT_PRESET_IDS),
  text: z.string().trim().max(160).refine((text) => !text.includes('\u0000')).optional(),
  enabled: z.boolean().optional(),
});

const score = z.number().int().min(0).max(100);
export const clipScoresSchema = z.object({
  hookStrength: score,
  debatePotential: score,
  shareSavePotential: score,
  followWorthiness: score,
});
export const hookVariantsSchema = z.array(z.object({
  archetype: z.enum(['hot_take', 'breakdown', 'relate', 'series']),
  text: z.string().trim().min(1).max(80),
})).max(3);

const clipEngagementSchema = z.object({
  scores: clipScoresSchema.optional(),
  primaryGoalFit: z.enum(CLIP_GOALS).optional(),
  selectionReason: z.string().trim().max(200).optional(),
  hookVariants: hookVariantsSchema.optional(),
  microPrompt: microPromptSchema.optional(),
});

export function readClipEngagement(raw: unknown) {
  const parsed = clipEngagementSchema.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

export const engagementSettingsKeys = [
  'hookDisplayMode', 'hookOverlayDuration', 'microPrompt', 'youtubeCategoryId',
] as const satisfies (keyof WorkspaceEngagementSettings)[];

export function readEngagementSettings(raw: Partial<Record<keyof WorkspaceEngagementSettings, unknown>>): WorkspaceEngagementSettings {
  const mode = hookDisplayModeSchema.safeParse(raw.hookDisplayMode);
  const duration = hookOverlayDurationSchema.safeParse(raw.hookOverlayDuration);
  const position = hookOverlayPositionSchema.safeParse(raw.hookOverlayPosition);
  const prompt = microPromptSchema.safeParse(raw.microPrompt);
  const youtubeCategoryId = normalizeYoutubeCategoryId(raw.youtubeCategoryId);
  return {
    ...(mode.success ? { hookDisplayMode: mode.data } : {}),
    ...(duration.success ? { hookOverlayDuration: duration.data } : {}),
    ...(position.success ? { hookOverlayPosition: position.data } : {}),
    ...(prompt.success ? { microPrompt: prompt.data } : {}),
    ...(youtubeCategoryId ? { youtubeCategoryId } : {}),
  };
}

export function selectionPayload(
  workspaceContext: WorkspaceCaptionContext,
  clipGoal: unknown,
) {
  const goal = isClipGoal(clipGoal) ? clipGoal : workspaceContext.defaultClipGoal;
  return {
    ...(goal ? { clipGoal: goal } : {}),
    ...(Object.keys(workspaceContext).length ? { workspaceContext } : {}),
  };
}

export function selectionContext(
  { niche, channelHandle, brandVoice }: Pick<WorkspaceCaptionContext, 'niche' | 'channelHandle' | 'brandVoice'>,
  defaults: unknown,
): WorkspaceCaptionContext {
  return {
    ...normalizeWorkspaceCaptionContext(defaults),
    ...normalizeWorkspaceCaptionContext({ niche, channelHandle, brandVoice }),
  };
}

export function readJobEngagement(raw: Parameters<typeof readEngagementSettings>[0] & {
  clipGoal?: unknown;
  workspaceContext?: unknown;
}): WorkspaceEngagementSettings & { clipGoal?: ClipGoal; workspaceContext?: WorkspaceCaptionContext } {
  const workspaceContext = normalizeWorkspaceCaptionContext(raw.workspaceContext);
  return { ...readEngagementSettings(raw), ...selectionPayload(workspaceContext, raw.clipGoal) };
}
