import { useEffect } from "react"
import seoData from "../../seo-data.json" with { type: "json" }
import { SITE_CONFIG } from "../data/site-config.ts"
import type { Locale } from "../data/translations.ts"
import { resolveAuthorInfo, resolveMediaAsset } from "./cms.ts"
import type { CmsPost } from "./cms.ts"

export interface SeoConfig {
  locale: Locale
  title: string
  description: string
  canonicalUrl?: string | null
  ogType?: "website" | "article"
  ogImage?: string | null
  ogImageAlt?: string | null
  noIndex?: boolean
  publishedTime?: string | null
  modifiedTime?: string | null
  jsonLd?: Record<string, unknown> | null
}

export const DEFAULT_OG_IMAGE_URL = `${SITE_CONFIG.siteUrl}${seoData.site.defaultOgImage.path}`
export const DEFAULT_OG_IMAGE_WIDTH = String(seoData.site.defaultOgImage.width)
export const DEFAULT_OG_IMAGE_HEIGHT = String(seoData.site.defaultOgImage.height)
export const DEFAULT_OG_IMAGE_TYPE = seoData.site.defaultOgImage.type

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

export function getOgLocale(locale: Locale): {
  primary: "id_ID" | "en_US"
  alternate: "en_US" | "id_ID"
} {
  return locale === "id"
    ? { primary: "id_ID", alternate: "en_US" }
    : { primary: "en_US", alternate: "id_ID" }
}

export function getHomeOgImageAlt(locale: Locale): string {
  return seoData.locales[locale].ogImageAlt
}

export function getBlogOgImageAlt(locale: Locale): string {
  return seoData.locales[locale].blogOgImageAlt
}

export function getChangelogOgImageAlt(locale: Locale): string {
  return seoData.locales[locale].changelogOgImageAlt
}

export function buildChangelogJsonLd(
  locale: Locale,
  siteUrl = SITE_CONFIG.siteUrl,
): Record<string, unknown> {
  const localeData = seoData.locales[locale]
  return {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    "@id": `${siteUrl}/changelog#collection`,
    name: localeData.changelogMeta.title,
    description: localeData.changelogMeta.description,
    url: `${siteUrl}/changelog`,
    inLanguage: locale,
    isPartOf: { "@id": `${siteUrl}/#website` },
    publisher: {
      "@type": "Organization",
      "@id": `${siteUrl}/#organization`,
      name: SITE_CONFIG.appName,
      url: `${siteUrl}/`,
    },
  }
}

export function resolveOgImageMeta(
  ogImage: string | null | undefined,
  ogImageAlt: string | null | undefined,
  defaultOgImageUrl = DEFAULT_OG_IMAGE_URL,
): {
  url: string | null
  alt: string | null
  width: string | null
  height: string | null
  type: string | null
} {
  const url = sanitizeHttpUrl(ogImage)
  if (!url) {
    return { url: null, alt: null, width: null, height: null, type: null }
  }
  const isDefault = url === defaultOgImageUrl
  const alt = typeof ogImageAlt === "string" && ogImageAlt.trim() ? ogImageAlt.trim() : null
  return {
    url,
    alt,
    width: isDefault ? DEFAULT_OG_IMAGE_WIDTH : null,
    height: isDefault ? DEFAULT_OG_IMAGE_HEIGHT : null,
    type: isDefault ? DEFAULT_OG_IMAGE_TYPE : null,
  }
}

export function serializeJsonLd(payload: Record<string, unknown> | null | undefined): string {
  if (!payload) return ""
  // Escape closing script tags so post or FAQ content can never terminate the script element.
  return JSON.stringify(payload).replace(/</g, "\\u003c")
}

export function buildHomeJsonLd(
  locale: Locale,
  siteUrl = SITE_CONFIG.siteUrl,
): Record<string, unknown> {
  const localeData = seoData.locales[locale]
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": `${siteUrl}/#organization`,
        name: SITE_CONFIG.appName,
        url: siteUrl,
        logo: `${siteUrl}${SITE_CONFIG.logoPath}`,
        sameAs: [SITE_CONFIG.repoUrl],
      },
      {
        "@type": "WebSite",
        "@id": `${siteUrl}/#website`,
        name: SITE_CONFIG.appName,
        url: siteUrl,
        inLanguage: ["id", "en"],
        publisher: { "@id": `${siteUrl}/#organization` },
      },
      {
        "@type": "SoftwareApplication",
        "@id": `${siteUrl}/#software`,
        name: SITE_CONFIG.appName,
        url: siteUrl,
        description: localeData.meta.description,
        inLanguage: locale,
        applicationCategory: "MultimediaApplication",
        operatingSystem: SITE_CONFIG.operatingSystem,
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
        },
        downloadUrl: SITE_CONFIG.releasesUrl,
        codeRepository: SITE_CONFIG.repoUrl,
        license: SITE_CONFIG.licenseUrl,
        publisher: { "@id": `${siteUrl}/#organization` },
      },
      {
        "@type": "FAQPage",
        "@id": `${siteUrl}/#faq`,
        inLanguage: locale,
        mainEntity: localeData.faqItems.map((item) => ({
          "@type": "Question",
          name: item.question,
          acceptedAnswer: {
            "@type": "Answer",
            text: item.answer,
          },
        })),
      },
    ],
  }
}

function upsertMeta(attr: "name" | "property", key: string, value: string | null | undefined) {
  const matches = document.head.querySelectorAll<HTMLMetaElement>(`meta[${attr}="${key}"]`)
  const trimmed = typeof value === "string" ? value.trim() : ""

  if (!trimmed) {
    for (const el of matches) el.remove()
    return
  }

  const [first, ...duplicates] = matches
  for (const dup of duplicates) dup.remove()
  const el = first ?? document.createElement("meta")
  el.setAttribute(attr, key)
  el.setAttribute("content", trimmed)
  if (!first) {
    document.head.appendChild(el)
  }
}

function upsertCanonical(href: string | null | undefined) {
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

function upsertJsonLd(serialized: string) {
  const matches = document.head.querySelectorAll<HTMLScriptElement>(JSON_LD_SELECTOR)
  if (!serialized) {
    for (const el of matches) el.remove()
    return
  }

  const [first, ...duplicates] = matches
  for (const dup of duplicates) dup.remove()
  const script = first ?? document.createElement("script")
  script.type = "application/ld+json"
  script.dataset.dartclipSeo = "jsonld"
  script.textContent = serialized
  if (!first) {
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
  const fallbackAlt = post.title.trim()
  const seoImageAsset =
    resolveMediaAsset(seoMeta?.image, fallbackAlt) ||
    resolveMediaAsset(post.coverImage, fallbackAlt) ||
    null
  const seoImage = seoImageAsset?.url ?? null
  const seoImageAlt = seoImageAsset?.alt ?? null
  const author = resolveAuthorInfo(post.author)
  const headline = seoMeta?.title?.trim() || fallbackAlt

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
    ogImageAlt: seoImageAlt,
    noIndex: post.noIndex === true,
    publishedTime: post.publishedAt ?? null,
    modifiedTime: post.updatedAt ?? post.publishedAt ?? null,
    jsonLd,
  }
}

export function usePageSeo(config: SeoConfig) {
  const serializedJsonLd = serializeJsonLd(config.jsonLd)

  useEffect(() => {
    if (typeof document === "undefined") return

    const {
      locale,
      title,
      description,
      canonicalUrl = null,
      ogType = "website",
      ogImage = null,
      ogImageAlt = null,
      noIndex = false,
      publishedTime = null,
      modifiedTime = null,
    } = config

    const ogLocale = getOgLocale(locale)
    const imageMeta = resolveOgImageMeta(ogImage, ogImageAlt)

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
    upsertMeta("property", "og:locale", ogLocale.primary)
    upsertMeta("property", "og:locale:alternate", ogLocale.alternate)
    upsertMeta("property", "og:image", imageMeta.url)
    upsertMeta("property", "og:image:alt", imageMeta.alt)
    upsertMeta("property", "og:image:width", imageMeta.width)
    upsertMeta("property", "og:image:height", imageMeta.height)
    upsertMeta("property", "og:image:type", imageMeta.type)
    upsertMeta("property", "article:published_time", ogType === "article" ? publishedTime : null)
    upsertMeta("property", "article:modified_time", ogType === "article" ? modifiedTime : null)

    upsertMeta("name", "twitter:card", imageMeta.url ? "summary_large_image" : "summary")
    upsertMeta("name", "twitter:title", title)
    upsertMeta("name", "twitter:description", description)
    upsertMeta("name", "twitter:image", imageMeta.url)
    upsertMeta("name", "twitter:image:alt", imageMeta.alt)

    upsertJsonLd(serializedJsonLd)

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
    config.ogImageAlt,
    config.noIndex,
    config.publishedTime,
    config.modifiedTime,
    serializedJsonLd,
  ])
}
