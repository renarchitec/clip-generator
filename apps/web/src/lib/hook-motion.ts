export const hookMotionPresets = ["none", "fade", "zoom", "slide"] as const
export type HookMotionPreset = (typeof hookMotionPresets)[number]
export type HookMotionPair = { entrance: HookMotionPreset; exit: HookMotionPreset }

export const DEFAULT_HOOK_MOTION: HookMotionPair = { entrance: "none", exit: "none" }

function parseHookMotionPreset(value: unknown): HookMotionPreset {
  return hookMotionPresets.find((preset) => preset === value) ?? "none"
}

export function parseHookMotion(value: unknown): HookMotionPair {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const pair = value as Partial<HookMotionPair>
    return {
      entrance: parseHookMotionPreset(pair.entrance),
      exit: parseHookMotionPreset(pair.exit),
    }
  }
  return { ...DEFAULT_HOOK_MOTION }
}

export function isNoHookMotion(pair: HookMotionPair): boolean {
  return pair.entrance === "none" && pair.exit === "none"
}
