import DOMPurify from "dompurify"
import { SITE_CONFIG } from "../data/site-config.ts"
import type { Locale } from "../data/translations.ts"
import { getRuntimeLandingConfig } from "./runtime-config.ts"

export const DEFAULT_CMS_URL = SITE_CONFIG.cmsUrl
export const DARTCLIP_SITE_SLUG = SITE_CONFIG.cmsSiteSlug
export const BLOG_PAGE_LIMIT = 12

export { validateBlogSearch } from "./blog-search.ts"
export type { BlogSearchParams } from "./blog-search.ts"

export interface CmsMedia {
  id?: number | string
  url: string
  alt?: string | null
  width?: number | null
  height?: number | null
  mimeType?: string | null
}

export interface CmsSite {
  id: number | string
  name: string
  slug: string
  domain?: string | null
  description?: string | null
  defaultLocale?: string
  defaultOgImage?: CmsMedia | string | null
}

export interface CmsTaxonomyItem {
  id: number | string
  name: string
  slug: string
  description?: string | null
}

export interface CmsAuthor {
  id?: number | string
  name: string
  role?: string | null
  bio?: string | null
  avatar?: CmsMedia | string | null
}

export interface CmsPostSeo {
  title?: string | null
  description?: string | null
  image?: CmsMedia | string | null
  keywords?: string | null
}

export interface CmsPost {
  id: number | string
  slug: string
  title: string
  excerpt?: string | null
  contentHtml?: string | null
  content?: unknown
  featured?: boolean | null
  publishedAt?: string | null
  updatedAt?: string | null
  createdAt?: string | null
  readingTime?: number | null
  readingTimeMinutes?: number | null
  coverImage?: CmsMedia | string | null
  author?: CmsAuthor | string | null
  categories?: CmsTaxonomyItem[] | null
  tags?: CmsTaxonomyItem[] | null
  meta?: CmsPostSeo | null
  seo?: CmsPostSeo | null
  canonicalUrl?: string | null
  noIndex?: boolean | null
}

export interface CmsPostsResponse {
  site?: CmsSite | null
  docs: CmsPost[]
  totalDocs: number
  limit: number
  page: number
  totalPages: number
  hasNextPage: boolean
  hasPrevPage: boolean
}

export interface CmsTaxonomiesResponse {
  site?: CmsSite | null
  categories: CmsTaxonomyItem[]
  tags: CmsTaxonomyItem[]
}

export interface FetchDartClipPostsParams {
  locale?: Locale
  category?: string
  tag?: string
  featured?: boolean
  q?: string
  page?: number
  limit?: number
  signal?: AbortSignal
}

export interface ResolvedMediaAsset {
  url: string
  alt: string
  width?: number
  height?: number
}

export type LexicalFallbackBlock =
  | { type: "paragraph"; text: string }
  | { type: "heading"; tag: "h2" | "h3" | "h4"; text: string }
  | { type: "quote"; text: string }
  | { type: "code"; text: string }
  | { type: "list"; ordered: boolean; items: string[] }

export class CmsRequestError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = "CmsRequestError"
    this.status = status
  }
}

export function getCmsBaseUrl(): string {
  const runtime = getRuntimeLandingConfig()
  const env = (import.meta as ImportMeta & { env?: Record<string, unknown> }).env
  const raw =
    (typeof runtime?.cmsUrl === "string" && runtime.cmsUrl.trim()) ||
    (typeof env?.VITE_CMS_URL === "string" && env.VITE_CMS_URL.trim()) ||
    DEFAULT_CMS_URL

  try {
    const parsed = new URL(raw)
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return raw.replace(/\/+$/, "")
    }
  } catch {
    // Fall back to default CMS URL
  }
  return DEFAULT_CMS_URL
}

function isSingleLeadingSlashPath(value: string): boolean {
  return value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\")
}

export function isSafeUrl(rawUrl: string, allowMailtoAndHash: boolean): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  if (allowMailtoAndHash && trimmed.startsWith("#")) return true
  if (isSingleLeadingSlashPath(trimmed)) return true

  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return true
    if (allowMailtoAndHash && parsed.protocol === "mailto:") return true
  } catch {
    return false
  }
  return false
}

export function resolveCmsAssetUrl(
  rawUrl: string | null | undefined,
  cmsBaseUrl = getCmsBaseUrl(),
): string | null {
  if (typeof rawUrl !== "string") return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null

  if (isSingleLeadingSlashPath(trimmed)) {
    return `${cmsBaseUrl}${trimmed}`
  }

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

export function resolveMediaAsset(
  media: CmsMedia | string | null | undefined,
  fallbackAlt = "",
  cmsBaseUrl = getCmsBaseUrl(),
): ResolvedMediaAsset | null {
  if (!media) return null
  if (typeof media === "string") {
    const url = resolveCmsAssetUrl(media, cmsBaseUrl)
    return url ? { url, alt: fallbackAlt } : null
  }
  const url = resolveCmsAssetUrl(media.url, cmsBaseUrl)
  if (!url) return null
  return {
    url,
    alt: (typeof media.alt === "string" && media.alt.trim()) || fallbackAlt,
    width: typeof media.width === "number" && media.width > 0 ? media.width : undefined,
    height: typeof media.height === "number" && media.height > 0 ? media.height : undefined,
  }
}

export function resolveAuthorInfo(
  author: CmsAuthor | string | null | undefined,
  cmsBaseUrl = getCmsBaseUrl(),
): { name: string; role: string | null; avatar: ResolvedMediaAsset | null } | null {
  if (!author) return null
  if (typeof author === "string") {
    const name = author.trim()
    return name ? { name, role: null, avatar: null } : null
  }
  const name = typeof author.name === "string" ? author.name.trim() : ""
  if (!name) return null
  return {
    name,
    role: typeof author.role === "string" && author.role.trim() ? author.role.trim() : null,
    avatar: resolveMediaAsset(author.avatar, name, cmsBaseUrl),
  }
}

export function getPostReadingMinutes(post: CmsPost): number | null {
  const direct = post.readingTime ?? post.readingTimeMinutes
  if (typeof direct === "number" && Number.isFinite(direct) && direct > 0) {
    return Math.max(1, Math.round(direct))
  }
  const rawHtml = typeof post.contentHtml === "string" ? post.contentHtml : ""
  const stripped = rawHtml.replace(/<[^>]+>/g, " ").trim()
  const fallbackSource = stripped || (typeof post.excerpt === "string" ? post.excerpt.trim() : "")
  if (!fallbackSource) return null
  const wordCount = fallbackSource.split(/\s+/).filter(Boolean).length
  return wordCount > 0 ? Math.max(1, Math.round(wordCount / 200)) : null
}

function isPostRecord(value: unknown): value is CmsPost {
  if (!value || typeof value !== "object") return false
  const record = value as Record<string, unknown>
  return typeof record.slug === "string" && typeof record.title === "string"
}

function unwrapCmsPost(payload: unknown): CmsPost | null {
  if (isPostRecord(payload)) return payload
  if (payload && typeof payload === "object") {
    const envelope = payload as Record<string, unknown>
    if (isPostRecord(envelope.post)) return envelope.post
    if (isPostRecord(envelope.doc)) return envelope.doc
  }
  return null
}

export async function fetchDartClipPosts(
  params: FetchDartClipPostsParams = {},
  externalSignal?: AbortSignal,
): Promise<CmsPostsResponse> {
  const cmsUrl = getCmsBaseUrl()
  const search = new URLSearchParams()

  if (params.locale) search.set("locale", params.locale)
  if (params.category?.trim()) search.set("category", params.category.trim())
  if (params.tag?.trim()) search.set("tag", params.tag.trim())
  if (typeof params.featured === "boolean") search.set("featured", String(params.featured))
  if (params.q?.trim()) search.set("q", params.q.trim())
  if (typeof params.page === "number" && params.page >= 1) {
    search.set("page", String(Math.floor(params.page)))
  }
  search.set("limit", String(params.limit ?? BLOG_PAGE_LIMIT))

  const query = search.toString()
  const url = `${cmsUrl}/api/public/sites/${DARTCLIP_SITE_SLUG}/posts${query ? `?${query}` : ""}`
  const res = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: externalSignal ?? params.signal,
  })

  if (!res.ok) {
    throw new CmsRequestError(`Failed to load posts (${res.status})`, res.status)
  }

  const data = (await res.json()) as Partial<CmsPostsResponse>
  const limit = typeof data.limit === "number" && data.limit > 0 ? data.limit : (params.limit ?? BLOG_PAGE_LIMIT)
  const page = typeof data.page === "number" && data.page >= 1 ? data.page : (params.page ?? 1)
  const totalPages = typeof data.totalPages === "number" && data.totalPages >= 1 ? data.totalPages : 1

  return {
    site: data.site ?? null,
    docs: Array.isArray(data.docs) ? data.docs.filter(isPostRecord) : [],
    totalDocs: typeof data.totalDocs === "number" ? data.totalDocs : 0,
    limit,
    page,
    totalPages,
    hasNextPage: Boolean(data.hasNextPage),
    hasPrevPage: Boolean(data.hasPrevPage),
  }
}

export async function fetchDartClipPost(
  slug: string,
  locale: Locale,
  signal?: AbortSignal,
): Promise<CmsPost | null> {
  const trimmedSlug = slug.trim()
  if (!trimmedSlug) return null

  const cmsUrl = getCmsBaseUrl()
  const search = new URLSearchParams({ locale })
  const url = `${cmsUrl}/api/public/sites/${DARTCLIP_SITE_SLUG}/posts/${encodeURIComponent(trimmedSlug)}?${search.toString()}`
  const res = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal,
  })

  if (res.status === 404) {
    return null
  }
  if (!res.ok) {
    throw new CmsRequestError(`Failed to load article (${res.status})`, res.status)
  }

  const payload: unknown = await res.json()
  return unwrapCmsPost(payload)
}

export async function fetchDartClipTaxonomies(
  locale: Locale,
  signal?: AbortSignal,
): Promise<CmsTaxonomiesResponse> {
  const cmsUrl = getCmsBaseUrl()
  const search = new URLSearchParams({ locale })
  const url = `${cmsUrl}/api/public/sites/${DARTCLIP_SITE_SLUG}/taxonomies?${search.toString()}`
  const res = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal,
  })

  if (!res.ok) {
    throw new CmsRequestError(`Failed to load taxonomies (${res.status})`, res.status)
  }

  const data = (await res.json()) as Partial<CmsTaxonomiesResponse>
  return {
    site: data.site ?? null,
    categories: Array.isArray(data.categories) ? data.categories : [],
    tags: Array.isArray(data.tags) ? data.tags : [],
  }
}

const ALLOWED_BLOG_TAGS = [
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "a",
  "img",
  "ul",
  "ol",
  "li",
  "blockquote",
  "cite",
  "pre",
  "code",
  "strong",
  "em",
  "del",
  "hr",
  "br",
  "figure",
  "figcaption",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "span",
  "div",
]

const ALLOWED_BLOG_ATTRS = [
  "href",
  "title",
  "target",
  "rel",
  "src",
  "alt",
  "width",
  "height",
  "loading",
  "decoding",
  "colspan",
  "rowspan",
  "scope",
  "class",
  "id",
]

export function sanitizeBlogHtml(
  html: string | null | undefined,
  cmsBaseUrl = getCmsBaseUrl(),
): string {
  if (typeof html !== "string" || !html.trim()) return ""
  if (typeof window === "undefined" || typeof document === "undefined") return ""

  const purified = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ALLOWED_BLOG_TAGS,
    ALLOWED_ATTR: ALLOWED_BLOG_ATTRS,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  })

  const template = document.createElement("template")
  template.innerHTML = purified

  for (const anchor of template.content.querySelectorAll("a")) {
    const href = anchor.getAttribute("href")?.trim() ?? ""
    if (!isSafeUrl(href, true)) {
      anchor.removeAttribute("href")
      anchor.removeAttribute("target")
      anchor.removeAttribute("rel")
      continue
    }

    const target = anchor.getAttribute("target")
    if (target && target !== "_blank" && target !== "_self") {
      anchor.removeAttribute("target")
    }

    const isExternal = /^https?:\/\//i.test(href)
    if (anchor.getAttribute("target") === "_blank" || isExternal) {
      anchor.setAttribute("rel", "noopener noreferrer")
    }
  }

  for (const img of template.content.querySelectorAll("img")) {
    const src = img.getAttribute("src")?.trim() ?? ""
    if (!isSafeUrl(src, false)) {
      img.remove()
      continue
    }

    if (isSingleLeadingSlashPath(src)) {
      img.setAttribute("src", `${cmsBaseUrl}${src}`)
    }
    if (!img.hasAttribute("alt")) {
      img.setAttribute("alt", "")
    }
    if (!img.hasAttribute("loading")) {
      img.setAttribute("loading", "lazy")
    }
    if (!img.hasAttribute("decoding")) {
      img.setAttribute("decoding", "async")
    }
  }

  // Wrap tables in a keyboard-scrollable region so wide rows never leak on mobile viewports.
  for (const table of template.content.querySelectorAll("table")) {
    if (table.parentElement?.classList.contains("blog-table-wrap")) continue
    const wrapper = document.createElement("div")
    wrapper.className = "blog-table-wrap"
    wrapper.setAttribute("tabindex", "0")
    wrapper.setAttribute("role", "region")
    wrapper.setAttribute("aria-label", "Table")
    table.parentNode?.insertBefore(wrapper, table)
    wrapper.appendChild(table)
  }

  for (const pre of template.content.querySelectorAll("pre")) {
    pre.setAttribute("tabindex", "0")
  }

  return template.innerHTML
}

function collectLexicalText(node: unknown): string {
  if (!node || typeof node !== "object") return ""
  const record = node as Record<string, unknown>
  if (typeof record.text === "string") return record.text
  if (record.type === "linebreak") return "\n"
  if (!Array.isArray(record.children)) return ""
  return record.children.map(collectLexicalText).join("")
}

export function extractLexicalBlocks(content: unknown): LexicalFallbackBlock[] {
  if (!content || typeof content !== "object") return []
  const root = (content as Record<string, unknown>).root
  if (!root || typeof root !== "object") return []
  const children = (root as Record<string, unknown>).children
  if (!Array.isArray(children)) return []

  const blocks: LexicalFallbackBlock[] = []

  for (const child of children) {
    if (!child || typeof child !== "object") continue
    const node = child as Record<string, unknown>
    const nodeType = typeof node.type === "string" ? node.type : ""

    if (nodeType === "list" && Array.isArray(node.children)) {
      const items = node.children
        .map(collectLexicalText)
        .map((line) => line.trim())
        .filter(Boolean)
      if (items.length > 0) {
        blocks.push({
          type: "list",
          ordered: node.listType === "number",
          items,
        })
      }
      continue
    }

    const text = collectLexicalText(node).trim()
    if (!text) continue

    if (nodeType === "heading") {
      const tag = node.tag === "h3" || node.tag === "h4" ? node.tag : "h2"
      blocks.push({ type: "heading", tag, text })
    } else if (nodeType === "quote") {
      blocks.push({ type: "quote", text })
    } else if (nodeType === "code") {
      blocks.push({ type: "code", text })
    } else {
      blocks.push({ type: "paragraph", text })
    }
  }

  return blocks
}
