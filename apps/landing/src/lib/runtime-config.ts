export interface RuntimeLandingConfig {
  umamiWebsiteId?: string
  umamiScriptUrl?: string
  enableAppDownloads?: boolean | string
  enableSelfHosted?: boolean | string
  cmsUrl?: string
}

declare global {
  interface Window {
    __DARTCLIP_CONFIG__?: RuntimeLandingConfig
    umami?: {
      track?: (event: string, data?: Record<string, unknown>) => void
    }
  }
}

export function getRuntimeLandingConfig(): RuntimeLandingConfig | undefined {
  if (typeof window === "undefined") return undefined
  return window.__DARTCLIP_CONFIG__
}
