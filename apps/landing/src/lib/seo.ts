import { useEffect } from "react"
import { SITE_CONFIG } from "../data/site-config.ts"
import type { Locale } from "../data/translations.ts"
import { resolveAuthorInfo, resolveMediaAsset } from "./cms.ts"
import type { CmsPost } from "./cms.ts"

export interface SeoConfig {
  locale: Locale
  title: string
  description: string
  canonicalUrl: string
  ogType?: "website" | "article"
  ogImage?: string | null
  noIndex?: boolean
  publishedTime?: string | null
  modifiedTime?: string | null
  jsonLd?: Record<string, unknown> | null
}

export const DEFAULT_OG_IMAGE_URL = `${SITE_CONFIG.siteUrl}/demo/platform-demo-poster.jpg`

const JSON_LD_SELECTOR = 'script[type="application/ld+json"][data-dartclip-seo="jsonld"]'

export function sanitizeHttpUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== "string") return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString()
    }
  } catch {
    return null
  }
  return null
}

function upsertMeta(attr: "name" | "property", key: string, value: string | null | undefined) {
  const existing = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`)
  const trimmed = typeof value === "string" ? value.trim() : ""

  if (!trimmed) {
    existing?.remove()
    return
  }

  const el = existing ?? document.createElement("meta")
  el.setAttribute(attr, key)
  el.setAttribute("content", trimmed)
  if (!existing) {
    document.head.appendChild(el)
  }
}

function upsertCanonical(href: string) {
  const existing = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]')
  const safeHref = sanitizeHttpUrl(href)
  if (!safeHref) {
    existing?.remove()
    return
  }
  const el = existing ?? document.createElement("link")
  el.setAttribute("rel", "canonical")
  el.setAttribute("href", safeHref)
  if (!existing) {
    document.head.appendChild(el)
  }
}

function upsertJsonLd(payload: Record<string, unknown> | null | undefined) {
  const existing = document.head.querySelector<HTMLScriptElement>(JSON_LD_SELECTOR)
  if (!payload) {
    existing?.remove()
    return
  }

  const script = existing ?? document.createElement("script")
  script.type = "application/ld+json"
  script.dataset.dartclipSeo = "jsonld"
  // Escape closing script tags so post content can never terminate the script element.
  script.textContent = JSON.stringify(payload).replace(/</g, "\\u003c")
  if (!existing) {
    document.head.appendChild(script)
  }
}

export function formatPostSeoTitle(post: CmsPost): string {
  const seoMeta = post.meta ?? post.seo
  const base = seoMeta?.title?.trim() || post.title.trim()
  return /\|\s*DartClip$/i.test(base) ? base : `${base} | DartClip`
}

export function buildArticleSeo(
  post: CmsPost,
  locale: Locale,
  fallbackDescription: string,
): SeoConfig {
  const seoMeta = post.meta ?? post.seo
  const title = formatPostSeoTitle(post)
  const description =
    seoMeta?.description?.trim() ||
    post.excerpt?.trim() ||
    fallbackDescription
  const canonicalUrl =
    sanitizeHttpUrl(post.canonicalUrl) ??
    `${SITE_CONFIG.siteUrl}/blog/${encodeURIComponent(post.slug)}`
  const seoImage =
    resolveMediaAsset(seoMeta?.image)?.url ||
    resolveMediaAsset(post.coverImage)?.url ||
    null
  const author = resolveAuthorInfo(post.author)
  const headline = seoMeta?.title?.trim() || post.title.trim()

  const jsonLd: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "Article",
    headline,
    description,
    inLanguage: locale,
    mainEntityOfPage: {
      "@type": "WebPage",
      "@id": canonicalUrl,
    },
    ...(post.publishedAt ? { datePublished: post.publishedAt } : {}),
    ...(post.updatedAt || post.publishedAt
      ? { dateModified: post.updatedAt || post.publishedAt }
      : {}),
    ...(seoImage ? { image: [seoImage] } : {}),
    author: author
      ? { "@type": "Person", name: author.name }
      : {
          "@type": "Organization",
          name: SITE_CONFIG.appName,
          url: `${SITE_CONFIG.siteUrl}/`,
        },
    publisher: {
      "@type": "Organization",
      name: SITE_CONFIG.appName,
      url: `${SITE_CONFIG.siteUrl}/`,
    },
  }

  return {
    locale,
    title,
    description,
    canonicalUrl,
    ogType: "article",
    ogImage: seoImage,
    noIndex: post.noIndex === true,
    publishedTime: post.publishedAt ?? null,
    modifiedTime: post.updatedAt ?? post.publishedAt ?? null,
    jsonLd,
  }
}

export function usePageSeo(config: SeoConfig) {
  useEffect(() => {
    if (typeof document === "undefined") return

    const {
      locale,
      title,
      description,
      canonicalUrl,
      ogType = "website",
      ogImage = null,
      noIndex = false,
      publishedTime = null,
      modifiedTime = null,
      jsonLd = null,
    } = config

    document.documentElement.lang = locale
    document.title = title

    upsertMeta("name", "description", description)
    upsertMeta("name", "robots", noIndex ? "noindex, nofollow" : "index, follow")
    upsertCanonical(canonicalUrl)

    upsertMeta("property", "og:title", title)
    upsertMeta("property", "og:description", description)
    upsertMeta("property", "og:type", ogType)
    upsertMeta("property", "og:url", canonicalUrl)
    upsertMeta("property", "og:site_name", SITE_CONFIG.appName)
    upsertMeta("property", "og:image", ogImage)
    upsertMeta("property", "article:published_time", ogType === "article" ? publishedTime : null)
    upsertMeta("property", "article:modified_time", ogType === "article" ? modifiedTime : null)

    upsertMeta("name", "twitter:card", ogImage ? "summary_large_image" : "summary")
    upsertMeta("name", "twitter:title", title)
    upsertMeta("name", "twitter:description", description)
    upsertMeta("name", "twitter:image", ogImage)

    upsertJsonLd(jsonLd)

    return () => {
      document.head.querySelector(JSON_LD_SELECTOR)?.remove()
    }
  }, [
    config.locale,
    config.title,
    config.description,
    config.canonicalUrl,
    config.ogType,
    config.ogImage,
    config.noIndex,
    config.publishedTime,
    config.modifiedTime,
    config.jsonLd,
  ])
}
