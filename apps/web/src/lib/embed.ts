function desktopEmbedSrc(id: string): string | null {
  const win = typeof window === "undefined"
    ? undefined
    : (window as { __DARTCLIP_DESKTOP__?: { apiBaseUrl?: string }; dartclipDesktop?: { apiBaseUrl?: string } })
  const base = (win?.__DARTCLIP_DESKTOP__?.apiBaseUrl ?? win?.dartclipDesktop?.apiBaseUrl ?? "").trim().replace(/\/+$/, "").replace(/\/api$/, "")
  if (base && /^https?:\/\//i.test(base)) {
    const embedOrigin = base.replace(/^(https?:\/\/)(?:127\.0\.0\.1|\[::1\])(?=(?::\d+)?$)/i, "$1localhost")
    return `${embedOrigin}/api/system/embed/youtube/${id}`
  }
  return null
}

export function getDesktopYouTubeReviewUrl(videoId: string, nonce: string): string | null {
  if (!/^[\w-]{11}$/.test(videoId) || !/^[\w-]{8,128}$/.test(nonce)) return null
  const src = desktopEmbedSrc(videoId)
  if (!src || !/^https?:\/\/localhost(?::\d+)?\//i.test(src)) return null
  return `${src}?mode=review&nonce=${nonce}`
}

export function getYouTubeTimestampUrl(videoId: string, sec: number): string {
  return `https://youtu.be/${videoId}?t=${Math.max(0, Math.floor(sec))}`
}

export function getYouTubeVideoId(url: string): string | null {
  try {
    const parsed = new URL(url.trim())
    if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password) return null
    const host = parsed.hostname.replace(/^www\./, "")
    let id: string | null | undefined
    if (host === "youtube.com" || host === "m.youtube.com") {
      id = parsed.pathname === "/watch" ? parsed.searchParams.get("v") : parsed.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)\/?$/)?.[1]
    } else if (host === "youtube-nocookie.com") {
      id = parsed.pathname.match(/^\/embed\/([^/]+)\/?$/)?.[1]
    } else if (host === "youtu.be") {
      id = parsed.pathname.match(/^\/([^/]+)\/?$/)?.[1]
    }
    return id && /^[\w-]{11}$/.test(id) ? id : null
  } catch {
    return null
  }
}

export function getYouTubeThumbnail(url: string): string | null {
  const id = getYouTubeVideoId(url)
  return id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : null
}

export function getVideoEmbed(url: string): { src: string; title: string } | null {
  const id = getYouTubeVideoId(url)
  if (id) return { src: desktopEmbedSrc(id) ?? `https://www.youtube-nocookie.com/embed/${id}`, title: "YouTube video" }
  try {
    const parsed = new URL(url.trim())
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "")
    if (["tiktok.com", "m.tiktok.com"].includes(host)) {
      const id = parsed.pathname.match(/^\/@[^/]+\/video\/(\d+)/)?.[1]
      if (id) return { src: `https://www.tiktok.com/player/v1/${id}`, title: "TikTok video" }
    }
    if (["instagram.com", "m.instagram.com"].includes(host)) {
      const code = parsed.pathname.match(/^\/(?:p|reel)\/([^/]+)/)?.[1]
      if (code) return { src: `https://www.instagram.com/p/${code}/embed`, title: "Instagram video" }
    }
  } catch { /* Empty or malformed URL. */ }
  return null
}
