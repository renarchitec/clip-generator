import {
  HOOK_TEMPLATES,
  normalizeHookTemplate,
  type HookTemplate,
} from "@clipper/shared"

export const hookTemplates = HOOK_TEMPLATES
export type { HookTemplate }

export const classicHookTemplates = HOOK_TEMPLATES.slice(0, 9) as readonly HookTemplate[]
export const tactileHookTemplates = HOOK_TEMPLATES.slice(9) as readonly HookTemplate[]

const TACTILE_SET = new Set<HookTemplate>(tactileHookTemplates)

export function isTactileHookTemplate(template: HookTemplate): boolean {
  return TACTILE_SET.has(template)
}

export function parseHookTemplate(value: unknown): HookTemplate {
  return normalizeHookTemplate(value)
}
