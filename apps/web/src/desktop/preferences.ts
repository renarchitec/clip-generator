import { SIDEBAR_STORAGE_KEY } from "@/lib/sidebar"

export async function getPreferences(): Promise<{
  language: "en" | "id"
  theme: string
  sidebarMinimized: boolean | null
  umami: { websiteId: string; scriptUrl: string } | null
}> {
  try {
    const language = localStorage.getItem("clipper_language") === "id" ? "id" : "en"
    const savedTheme = localStorage.getItem("clipper_theme")
    const theme = savedTheme === "light" || savedTheme === "dark" ? savedTheme : "system"
    const savedSidebar = localStorage.getItem(SIDEBAR_STORAGE_KEY)
    const sidebarMinimized = savedSidebar === "1" ? true : savedSidebar === "0" ? false : null
    return { language, theme, sidebarMinimized, umami: null }
  } catch {
    return { language: "en", theme: "system", sidebarMinimized: null, umami: null }
  }
}
