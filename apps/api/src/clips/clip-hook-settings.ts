import { DEFAULT_HOOK_OVERLAY_DURATION, LEGACY_HOOK_DISPLAY_MODE, normalizeHookMotion } from '@clipper/shared';
import { readEngagementSettings } from '../workspaces/engagement-settings';

type HookJob = Parameters<typeof readEngagementSettings>[0] & {
  hookBanner: boolean;
  hookMotionEntrance: string;
  hookMotionExit: string;
};

export function readClipHookSettings(editorSettings: unknown, job: HookJob) {
  const settings = (editorSettings as {
    settings?: { hookBanner?: boolean; hookMotion?: unknown } & Parameters<typeof readEngagementSettings>[0];
  } | null)?.settings;
  const inherited = readEngagementSettings(job);
  const overrides = settings ? readEngagementSettings(settings) : undefined;

  return {
    hookBanner: settings?.hookBanner ?? job.hookBanner,
    hookMotion: normalizeHookMotion(settings?.hookMotion ?? {
      entrance: job.hookMotionEntrance,
      exit: job.hookMotionExit,
    }),
    hookDisplayMode: overrides?.hookDisplayMode ?? inherited.hookDisplayMode ?? LEGACY_HOOK_DISPLAY_MODE,
    hookOverlayDuration: overrides?.hookOverlayDuration ?? inherited.hookOverlayDuration ?? DEFAULT_HOOK_OVERLAY_DURATION,
  };
}
