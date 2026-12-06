import { getRuntimeLandingConfig } from "./runtime-config.ts"
import type { RuntimeLandingConfig } from "./runtime-config.ts"

export interface LandingFeatureFlags {
  /** Enables macOS & Windows installer CTAs, modal, and download-focused hero/nav/closing buttons. */
  appDownloads: boolean
  /** Enables self-hosted CTA and public GitHub repository links across the landing page. */
  selfHosted: boolean
}

export const DEFAULT_FEATURE_FLAGS: Readonly<LandingFeatureFlags> = {
  appDownloads: false,
  selfHosted: true,
}

export type DistributionMode = "installers" | "repo-open" | "demo-only"

export function getDistributionMode(flags: LandingFeatureFlags): DistributionMode {
  if (flags.appDownloads) return "installers"
  return flags.selfHosted ? "repo-open" : "demo-only"
}

export function parseBooleanFlag(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value
  if (typeof value !== "string") return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on") {
    return true
  }
  if (normalized === "false" || normalized === "0" || normalized === "no" || normalized === "off") {
    return false
  }
  return undefined
}

export interface FeatureFlagSources {
  runtime?: Pick<RuntimeLandingConfig, "enableAppDownloads" | "enableSelfHosted">
  env?: Record<string, unknown>
}

export function resolveFeatureFlags(sources: FeatureFlagSources = {}): LandingFeatureFlags {
  const runtime = sources.runtime
  const env = sources.env

  const appDownloads =
    parseBooleanFlag(runtime?.enableAppDownloads) ??
    parseBooleanFlag(env?.VITE_ENABLE_APP_DOWNLOADS) ??
    DEFAULT_FEATURE_FLAGS.appDownloads

  const selfHosted =
    parseBooleanFlag(runtime?.enableSelfHosted) ??
    parseBooleanFlag(env?.VITE_ENABLE_SELF_HOSTED) ??
    DEFAULT_FEATURE_FLAGS.selfHosted

  return { appDownloads, selfHosted }
}

export function getFeatureFlags(): LandingFeatureFlags {
  const env = (import.meta as ImportMeta & { env?: Record<string, unknown> }).env
  return resolveFeatureFlags({
    runtime: getRuntimeLandingConfig(),
    env,
  })
}
