import { createServerFn } from "@tanstack/react-start"
import { getRequestHeader } from "@tanstack/react-start/server"
import { SIDEBAR_COOKIE_KEY } from "@/lib/sidebar"

const DEFAULT_UMAMI_SCRIPT_URL = "https://stats.rencraft.site/script.js"

export const getPreferences = createServerFn({ method: "GET" }).handler(() => {
  const cookie = getRequestHeader("cookie") ?? ""
  const read = (key: string) => cookie.match(new RegExp(`(?:^|;\\s*)${key}=([^;]+)`))?.[1]
  const language = read("clipper_language") === "id" ? "id" : "en"
  const theme = ["light", "dark", "system"].includes(read("clipper_theme") ?? "") ? read("clipper_theme")! : "system"
  const sidebarCookie = read(SIDEBAR_COOKIE_KEY)
  const sidebarMinimized = sidebarCookie === "1" ? true : sidebarCookie === "0" ? false : null
  const websiteId = process.env.UMAMI_WEBSITE_ID?.trim() || ""
  const scriptUrl = process.env.UMAMI_SCRIPT_URL?.trim() || DEFAULT_UMAMI_SCRIPT_URL
  const umami = websiteId ? { websiteId, scriptUrl } : null
  return { language, theme, sidebarMinimized, umami }
})
