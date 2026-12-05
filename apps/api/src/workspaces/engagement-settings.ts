import {
  HOOK_DISPLAY_MODES,
  MICRO_PROMPT_PRESET_IDS,
  isClipGoal,
  normalizeWorkspaceCaptionContext,
  normalizeYoutubeCategoryId,
  type ClipGoal,
  type WorkspaceCaptionContext,
  type WorkspaceEngagementSettings,
} from '@clipper/shared';
import { z } from 'zod';

export const hookDisplayModeSchema = z.enum(HOOK_DISPLAY_MODES);
export const hookOverlayDurationSchema = z.union([z.number().finite().positive(), z.literal('full_clip')]);
export const microPromptSchema = z.object({
  presetId: z.enum(MICRO_PROMPT_PRESET_IDS),
  text: z.string().trim().max(160).refine((text) => !text.includes('\u0000')).optional(),
  enabled: z.boolean().optional(),
});

export const engagementSettingsKeys = [
  'hookDisplayMode', 'hookOverlayDuration', 'microPrompt', 'youtubeCategoryId',
] as const satisfies (keyof WorkspaceEngagementSettings)[];

export function readEngagementSettings(raw: Partial<Record<keyof WorkspaceEngagementSettings, unknown>>): WorkspaceEngagementSettings {
  const mode = hookDisplayModeSchema.safeParse(raw.hookDisplayMode);
  const duration = hookOverlayDurationSchema.safeParse(raw.hookOverlayDuration);
  const prompt = microPromptSchema.safeParse(raw.microPrompt);
  const youtubeCategoryId = normalizeYoutubeCategoryId(raw.youtubeCategoryId);
  return {
    ...(mode.success ? { hookDisplayMode: mode.data } : {}),
    ...(duration.success ? { hookOverlayDuration: duration.data } : {}),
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
