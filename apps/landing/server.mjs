import { createReadStream, readFileSync, realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_DIR = path.dirname(fileURLToPath(import.meta.url))
const DIST_DIR = path.resolve(APP_DIR, 'dist')
const seoData = JSON.parse(readFileSync(new URL('./seo-data.json', import.meta.url), 'utf8'))

const parsedPort = Number.parseInt(process.env.PORT ?? '', 10)
const PORT = Number.isInteger(parsedPort) && parsedPort >= 0 ? parsedPort : 80
const HOSTNAME = process.env.HOSTNAME || '0.0.0.0'
const SITE_SLUG = seoData.site.cmsSiteSlug

const DEFAULT_SITE_URL = seoData.site.siteUrl
const DEFAULT_CMS_URL = seoData.site.cmsUrl

function normalizeBaseHttpUrl(rawUrl, fallback) {
  if (typeof rawUrl === 'string' && rawUrl.trim()) {
    try {
      const parsed = new URL(rawUrl.trim())
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
      }
    } catch {
      // Fall back to default URL when env value is malformed.
    }
  }
  return fallback
}

const SITE_URL = normalizeBaseHttpUrl(
  process.env.SITE_URL || process.env.VITE_SITE_URL,
  DEFAULT_SITE_URL,
)
const CMS_URL = normalizeBaseHttpUrl(
  process.env.CMS_URL || process.env.VITE_CMS_URL,
  DEFAULT_CMS_URL,
)

const DEFAULT_OG_IMAGE = `${SITE_URL}${seoData.site.defaultOgImage.path}`
const DEFAULT_OG_IMAGE_WIDTH = String(seoData.site.defaultOgImage.width)
const DEFAULT_OG_IMAGE_HEIGHT = String(seoData.site.defaultOgImage.height)
const DEFAULT_OG_IMAGE_TYPE = seoData.site.defaultOgImage.type

const HOME_TITLE = seoData.locales.id.meta.title
const HOME_DESCRIPTION = seoData.locales.id.meta.description
const HOME_OG_IMAGE_ALT = seoData.locales.id.ogImageAlt

const BLOG_TITLE = seoData.locales.en.blogMeta.title
const BLOG_DESCRIPTION = seoData.locales.en.blogMeta.description
const BLOG_OG_IMAGE_ALT = seoData.locales.en.blogOgImageAlt

const CHANGELOG_TITLE = seoData.locales.id.changelogMeta.title
const CHANGELOG_DESCRIPTION = seoData.locales.id.changelogMeta.description
const CHANGELOG_OG_IMAGE_ALT = seoData.locales.id.changelogOgImageAlt

const POST_CACHE_TTL_MS = 60_000
const POST_FETCH_TIMEOUT_MS = 2_500
const MAX_POST_CACHE_ENTRIES = 500

const CMS_LIST_CACHE_TTL_MS = 5 * 60_000
const CMS_LIST_FALLBACK_TTL_MS = 15_000
const CMS_LIST_FETCH_TIMEOUT_MS = 3_000
const CMS_LIST_MAX_PAGES = 5

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}

const MEDIA_CACHE_EXTENSIONS = new Set([
  '.mp4',
  '.webm',
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.svg',
  '.ico',
])

let cachedIndexHtmlTemplate = null
const SEO_MARKER_RE = /<!--\s*SEO_HEAD_START\s*-->[\s\S]*?<!--\s*SEO_HEAD_END\s*-->/

function getIndexHtmlTemplate() {
  if (cachedIndexHtmlTemplate === null) {
    cachedIndexHtmlTemplate = readFileSync(path.join(DIST_DIR, 'index.html'), 'utf8')
  }
  return cachedIndexHtmlTemplate
}

const postCache = new Map()
let cmsPostsListCache = { posts: [], cmsHealthy: false, expiresAt: 0 }
let inflightCmsPostsPromise = null

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

// Escape `<` so untrusted CMS strings cannot break out of `<script type="application/ld+json">`.
function serializeJsonForScript(payload) {
  return JSON.stringify(payload).replace(/</g, '\\u003c')
}

function cleanInlineText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function escapeMarkdownLinkLabel(value) {
  return cleanInlineText(value).replace(/([[\]\\])/g, '\\$1')
}

function validateHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString()
    }
  } catch {
    return null
  }
  return null
}

function resolveCmsMediaUrl(media, cmsBaseUrl) {
  const raw =
    typeof media === 'string'
      ? media
      : media && typeof media === 'object' && typeof media.url === 'string'
        ? media.url
        : ''
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.startsWith('/\\')) {
    return validateHttpUrl(`${cmsBaseUrl}${trimmed}`)
  }
  return validateHttpUrl(trimmed)
}

function resolveCmsMediaAsset(media, fallbackAlt, cmsBaseUrl) {
  const url = resolveCmsMediaUrl(media, cmsBaseUrl)
  if (!url) return null
  const rawAlt =
    media && typeof media === 'object' && typeof media.alt === 'string' ? media.alt.trim() : ''
  return { url, alt: rawAlt || fallbackAlt }
}

function toIsoDate(rawDate) {
  if (typeof rawDate !== 'string' || !rawDate.trim()) return null
  const parsed = new Date(rawDate)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

function buildHomeJsonLd(locale = 'id') {
  const localeData = seoData.locales[locale] ?? seoData.locales.id
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#organization`,
        name: seoData.site.appName,
        url: SITE_URL,
        logo: `${SITE_URL}${seoData.site.logoPath}`,
        sameAs: [seoData.site.repoUrl],
      },
      {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        name: seoData.site.appName,
        url: SITE_URL,
        inLanguage: ['id', 'en'],
        publisher: { '@id': `${SITE_URL}/#organization` },
      },
      {
        '@type': 'SoftwareApplication',
        '@id': `${SITE_URL}/#software`,
        name: seoData.site.appName,
        url: SITE_URL,
        description: localeData.meta.description,
        inLanguage: locale,
        applicationCategory: 'MultimediaApplication',
        operatingSystem: seoData.site.operatingSystem,
        offers: {
          '@type': 'Offer',
          price: '0',
          priceCurrency: 'USD',
        },
        downloadUrl: seoData.site.releasesUrl,
        codeRepository: seoData.site.repoUrl,
        license: seoData.site.licenseUrl,
        publisher: { '@id': `${SITE_URL}/#organization` },
      },
      {
        '@type': 'FAQPage',
        '@id': `${SITE_URL}/#faq`,
        inLanguage: locale,
        mainEntity: localeData.faqItems.map((item) => ({
          '@type': 'Question',
          name: item.question,
          acceptedAnswer: {
            '@type': 'Answer',
            text: item.answer,
          },
        })),
      },
    ],
  }
}

const HOME_JSON_LD_ID = buildHomeJsonLd('id')

function buildChangelogJsonLd(locale = 'id') {
  const localeData = seoData.locales[locale] ?? seoData.locales.id
  return {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    '@id': `${SITE_URL}/changelog#collection`,
    name: localeData.changelogMeta.title,
    description: localeData.changelogMeta.description,
    url: `${SITE_URL}/changelog`,
    inLanguage: locale,
    isPartOf: { '@id': `${SITE_URL}/#website` },
    publisher: {
      '@type': 'Organization',
      '@id': `${SITE_URL}/#organization`,
      name: seoData.site.appName,
      url: `${SITE_URL}/`,
    },
  }
}

const CHANGELOG_JSON_LD_ID = buildChangelogJsonLd('id')

function renderHtmlWithSeo(meta) {
  const {
    lang = 'id',
    title,
    description,
    canonicalUrl = null,
    noIndex = false,
    ogType = 'website',
    ogImage = null,
    ogImageAlt = null,
    publishedTime = null,
    modifiedTime = null,
    jsonLd = null,
  } = meta

  const safeCanonical = canonicalUrl ? validateHttpUrl(canonicalUrl) : null
  const safeOgImage = ogImage ? validateHttpUrl(ogImage) : null
  const isDefaultOgImage = Boolean(safeOgImage && safeOgImage === DEFAULT_OG_IMAGE)
  const safeOgImageAlt =
    safeOgImage && typeof ogImageAlt === 'string' && ogImageAlt.trim() ? ogImageAlt.trim() : null
  const ogLocale = lang === 'id' ? 'id_ID' : 'en_US'
  const ogLocaleAlternate = lang === 'id' ? 'en_US' : 'id_ID'

  const lines = [
    `<title>${escapeHtml(title)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}" />`,
    `<meta name="robots" content="${noIndex ? 'noindex, nofollow' : 'index, follow'}" />`,
  ]

  if (safeCanonical) {
    lines.push(`<link rel="canonical" href="${escapeHtml(safeCanonical)}" />`)
  }

  lines.push(
    `<meta property="og:type" content="${escapeHtml(ogType)}" />`,
    `<meta property="og:site_name" content="${escapeHtml(seoData.site.appName)}" />`,
    `<meta property="og:locale" content="${ogLocale}" />`,
    `<meta property="og:locale:alternate" content="${ogLocaleAlternate}" />`,
    `<meta property="og:title" content="${escapeHtml(title)}" />`,
    `<meta property="og:description" content="${escapeHtml(description)}" />`,
  )

  if (safeCanonical) {
    lines.push(`<meta property="og:url" content="${escapeHtml(safeCanonical)}" />`)
  }
  if (safeOgImage) {
    lines.push(`<meta property="og:image" content="${escapeHtml(safeOgImage)}" />`)
    if (safeOgImageAlt) {
      lines.push(`<meta property="og:image:alt" content="${escapeHtml(safeOgImageAlt)}" />`)
    }
    if (isDefaultOgImage) {
      lines.push(
        `<meta property="og:image:width" content="${escapeHtml(DEFAULT_OG_IMAGE_WIDTH)}" />`,
        `<meta property="og:image:height" content="${escapeHtml(DEFAULT_OG_IMAGE_HEIGHT)}" />`,
        `<meta property="og:image:type" content="${escapeHtml(DEFAULT_OG_IMAGE_TYPE)}" />`,
      )
    }
  }
  if (ogType === 'article' && publishedTime) {
    lines.push(`<meta property="article:published_time" content="${escapeHtml(publishedTime)}" />`)
  }
  if (ogType === 'article' && modifiedTime) {
    lines.push(`<meta property="article:modified_time" content="${escapeHtml(modifiedTime)}" />`)
  }

  lines.push(
    `<meta name="twitter:card" content="${safeOgImage ? 'summary_large_image' : 'summary'}" />`,
    `<meta name="twitter:title" content="${escapeHtml(title)}" />`,
    `<meta name="twitter:description" content="${escapeHtml(description)}" />`,
  )
  if (safeOgImage) {
    lines.push(`<meta name="twitter:image" content="${escapeHtml(safeOgImage)}" />`)
    if (safeOgImageAlt) {
      lines.push(`<meta name="twitter:image:alt" content="${escapeHtml(safeOgImageAlt)}" />`)
    }
  }
  if (jsonLd) {
    lines.push(
      `<script type="application/ld+json" data-dartclip-seo="jsonld">${serializeJsonForScript(jsonLd)}</script>`,
    )
  }

  const headBlock = lines.join('\n    ')
  const htmlWithLang = getIndexHtmlTemplate().replace('<html lang="id"', `<html lang="${escapeHtml(lang)}"`)

  if (SEO_MARKER_RE.test(htmlWithLang)) {
    return htmlWithLang.replace(SEO_MARKER_RE, () => headBlock)
  }

  const stripped = htmlWithLang
    .replace(/<title>[\s\S]*?<\/title>/i, '')
    .replace(/<meta\s+name="description"[\s\S]*?\/>/i, '')
  return stripped.replace('</head>', () => `    ${headBlock}\n  </head>`)
}

function buildRuntimeConfigJs() {
  const config = {
    umamiWebsiteId: String(process.env.UMAMI_WEBSITE_ID ?? process.env.VITE_UMAMI_WEBSITE_ID ?? '').trim(),
    umamiScriptUrl: String(process.env.UMAMI_SCRIPT_URL ?? process.env.VITE_UMAMI_SCRIPT_URL ?? '').trim(),
    enableAppDownloads: String(
      process.env.ENABLE_APP_DOWNLOADS ?? process.env.VITE_ENABLE_APP_DOWNLOADS ?? '',
    ).trim(),
    enableSelfHosted: String(
      process.env.ENABLE_SELF_HOSTED ?? process.env.VITE_ENABLE_SELF_HOSTED ?? '',
    ).trim(),
    cmsUrl: String(process.env.CMS_URL ?? process.env.VITE_CMS_URL ?? '').trim(),
  }
  return `window.__DARTCLIP_CONFIG__ = ${serializeJsonForScript(config)};\n`
}

function unwrapCmsPost(payload) {
  if (!payload || typeof payload !== 'object') return null
  const candidate = payload.doc ?? payload.post ?? payload
  if (
    candidate &&
    typeof candidate === 'object' &&
    typeof candidate.slug === 'string' &&
    typeof candidate.title === 'string'
  ) {
    return candidate
  }
  return null
}

function setBoundedPostCache(slug, entry) {
  if (postCache.has(slug)) {
    postCache.delete(slug)
  } else if (postCache.size >= MAX_POST_CACHE_ENTRIES) {
    const oldestKey = postCache.keys().next().value
    if (oldestKey !== undefined) postCache.delete(oldestKey)
  }
  postCache.set(slug, entry)
}

async function getCmsPostForSeo(slug) {
  const now = Date.now()
  const cached = postCache.get(slug)
  if (cached && cached.expiresAt > now) {
    return cached
  }

  const url = `${CMS_URL}/api/public/sites/${SITE_SLUG}/posts/${encodeURIComponent(slug)}?locale=en`
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(POST_FETCH_TIMEOUT_MS),
    })

    if (res.status === 404) {
      const entry = { status: 'not_found', doc: null, expiresAt: now + POST_CACHE_TTL_MS }
      setBoundedPostCache(slug, entry)
      return entry
    }

    if (!res.ok) {
      return { status: 'unavailable', doc: null, expiresAt: 0 }
    }

    const payload = await res.json()
    const doc = unwrapCmsPost(payload)
    if (!doc) {
      const entry = { status: 'not_found', doc: null, expiresAt: now + POST_CACHE_TTL_MS }
      setBoundedPostCache(slug, entry)
      return entry
    }

    const entry = { status: 'found', doc, expiresAt: now + POST_CACHE_TTL_MS }
    setBoundedPostCache(slug, entry)
    return entry
  } catch {
    return { status: 'unavailable', doc: null, expiresAt: 0 }
  }
}

function buildArticleSeoMeta(doc, fallbackSlug) {
  const seoMeta = doc.meta ?? doc.seo ?? null
  const rawMetaTitle = typeof seoMeta?.title === 'string' ? seoMeta.title.trim() : ''
  const rawTitle = doc.title.trim()
  const title =
    rawMetaTitle || (/\|\s*DartClip$/i.test(rawTitle) ? rawTitle : `${rawTitle} | DartClip`)
  const description =
    (typeof seoMeta?.description === 'string' && seoMeta.description.trim()) ||
    (typeof doc.excerpt === 'string' && doc.excerpt.trim()) ||
    BLOG_DESCRIPTION
  const canonicalUrl =
    validateHttpUrl(doc.canonicalUrl) ||
    `${SITE_URL}/blog/${encodeURIComponent(doc.slug || fallbackSlug)}`
  const resolvedMedia =
    resolveCmsMediaAsset(seoMeta?.image, rawTitle, CMS_URL) ||
    resolveCmsMediaAsset(doc.coverImage, rawTitle, CMS_URL) ||
    resolveCmsMediaAsset(doc.site?.defaultOgImage, rawTitle, CMS_URL) ||
    null
  const ogImage = resolvedMedia?.url ?? null
  const ogImageAlt = resolvedMedia?.alt ?? null
  const publishedTime = toIsoDate(doc.publishedAt)
  const modifiedTime = toIsoDate(doc.updatedAt) || publishedTime
  const authorName =
    typeof doc.author === 'string'
      ? doc.author.trim()
      : typeof doc.author?.name === 'string'
        ? doc.author.name.trim()
        : ''
  const headline = rawMetaTitle || rawTitle

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline,
    description,
    inLanguage: 'en',
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': canonicalUrl,
    },
    ...(publishedTime ? { datePublished: publishedTime } : {}),
    ...(modifiedTime ? { dateModified: modifiedTime } : {}),
    ...(ogImage ? { image: [ogImage] } : {}),
    author: authorName
      ? { '@type': 'Person', name: authorName }
      : { '@type': 'Organization', name: seoData.site.appName, url: `${SITE_URL}/` },
    publisher: {
      '@type': 'Organization',
      name: seoData.site.appName,
      url: `${SITE_URL}/`,
    },
  }

  return {
    lang: 'en',
    title,
    description,
    canonicalUrl,
    noIndex: doc.noIndex === true,
    ogType: 'article',
    ogImage,
    ogImageAlt,
    publishedTime,
    modifiedTime,
    jsonLd,
  }
}

async function fetchPublishedBlogPosts() {
  const posts = []
  const seenSlugs = new Set()
  const signal = AbortSignal.timeout(CMS_LIST_FETCH_TIMEOUT_MS)
  let cmsHealthy = true

  try {
    for (let page = 1; page <= CMS_LIST_MAX_PAGES; page++) {
      const url = `${CMS_URL}/api/public/sites/${SITE_SLUG}/posts?locale=en&limit=50&page=${page}`
      const res = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal,
      })
      if (!res.ok) {
        cmsHealthy = page > 1
        break
      }
      const data = await res.json()
      const docs = Array.isArray(data?.docs) ? data.docs : []
      for (const doc of docs) {
        if (!doc || typeof doc !== 'object' || doc.noIndex === true) continue
        const slug = typeof doc.slug === 'string' ? doc.slug.trim() : ''
        if (!slug || seenSlugs.has(slug)) continue
        seenSlugs.add(slug)
        const seoMeta = doc.meta ?? doc.seo ?? null
        const title = cleanInlineText(doc.title) || slug
        const description = cleanInlineText(
          (typeof seoMeta?.description === 'string' && seoMeta.description.trim()) ||
            (typeof doc.excerpt === 'string' && doc.excerpt.trim()) ||
            '',
        )
        const publishedAt = toIsoDate(doc.publishedAt)
        const updatedAt = toIsoDate(doc.updatedAt)
        const defaultUrl = `${SITE_URL}/blog/${encodeURIComponent(slug)}`
        posts.push({
          slug,
          url: defaultUrl,
          canonicalUrl: validateHttpUrl(doc.canonicalUrl) || defaultUrl,
          title,
          description,
          publishedAt,
          updatedAt,
          lastmod: updatedAt || publishedAt,
        })
      }
      const totalPages = typeof data?.totalPages === 'number' ? data.totalPages : 1
      if (!data?.hasNextPage || page >= totalPages) break
    }
  } catch {
    cmsHealthy = seenSlugs.size > 0
  }

  const ttl = cmsHealthy ? CMS_LIST_CACHE_TTL_MS : CMS_LIST_FALLBACK_TTL_MS
  cmsPostsListCache = { posts, cmsHealthy, expiresAt: Date.now() + ttl }
  return cmsPostsListCache
}

async function getPublishedBlogPosts() {
  if (cmsPostsListCache.expiresAt > Date.now()) {
    return cmsPostsListCache
  }
  if (!inflightCmsPostsPromise) {
    inflightCmsPostsPromise = fetchPublishedBlogPosts().finally(() => {
      inflightCmsPostsPromise = null
    })
  }
  return inflightCmsPostsPromise
}

async function getSitemapEntry() {
  const { posts, cmsHealthy } = await getPublishedBlogPosts()
  const entries = [
    { loc: `${SITE_URL}/`, lastmod: null },
    { loc: `${SITE_URL}/blog`, lastmod: null },
    { loc: `${SITE_URL}/changelog`, lastmod: null },
    ...posts.map((post) => ({ loc: post.url, lastmod: post.lastmod })),
  ]

  const urlNodes = entries
    .map(({ loc, lastmod }) =>
      lastmod
        ? `  <url>\n    <loc>${escapeXml(loc)}</loc>\n    <lastmod>${escapeXml(lastmod)}</lastmod>\n  </url>`
        : `  <url>\n    <loc>${escapeXml(loc)}</loc>\n  </url>`,
    )
    .join('\n')

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlNodes}\n</urlset>\n`
  const cacheControl = cmsHealthy ? 'public, max-age=300' : 'no-cache'
  return { xml, cacheControl }
}

function formatIsoDay(iso) {
  return typeof iso === 'string' && iso.length >= 10 ? iso.slice(0, 10) : null
}

function buildLlmsTxt(posts) {
  const { site } = seoData
  const lines = [
    `# ${site.appName}`,
    '',
    '> DartClip is a free desktop video clipper for macOS (Apple Silicon and Intel) and 64-bit Windows, with an MIT-licensed open-source repository and a self-hosted web workspace option. Local 9:16 video cutting, framing, captions, and rendering run on your computer without an LLM, and optional AI features connect through your own API key (BYOK).',
    '',
    'DartClip turns long YouTube, TikTok, Instagram, DVR livestream, and local videos into 9:16, 1:1, or 16:9 clips with on-device face tracking, Facecam Split, Split Screen, Three-Panel layouts, animated captions, hook cards, watermarks, outro clips, and loudness normalization. Desktop projects are stored locally in `~/DartClip`.',
    '',
    '## Core Links',
    '',
    `- [DartClip Home](${SITE_URL}/): Product overview, interactive 9:16 framing preview, and desktop downloads.`,
    `- [Desktop Installers (GitHub Releases)](${site.releasesUrl}): Prebuilt macOS (\`.dmg\` for Apple Silicon and Intel) and 64-bit Windows (\`-setup.exe\` for Windows 10/11) installers, including unsigned-app open steps in the release notes.`,
    `- [Web Platform Demo](${site.webAppUrl}): Browser trial workspace with demo feature and clip-count limits (social account linking is disabled in demo mode).`,
    `- [GitHub Repository](${site.repoUrl}): MIT-licensed source code for local desktop builds and self-hosted web deployments.`,
    `- [DartClip Blog](${SITE_URL}/blog): 9:16 vertical framing tutorials, workflow guides, and product articles (see the changelog for dated version history).`,
    `- [DartClip Changelog](${SITE_URL}/changelog): Dated product release history, new features, improvements, and fixes.`,
    `- [Full LLM Reference](${SITE_URL}/llms-full.txt): Complete self-contained product reference, No-LLM vs BYOK capability list, local AI install prompt, system requirements, and FAQ.`,
    '',
    '## No-LLM Local Pipeline vs Optional LLM (BYOK)',
    '',
    '- No LLM required: Manual time-range cutting, all reframe and layout modes (center crop, on-device face tracking without an LLM, blurred fill, black bars, Facecam Split, manual Split Screen, and Three-Panel), existing YouTube CC/VTT caption burn-in, manual hooks, image or video watermarks, outro clips, audio loudness normalization, Clip Editor, Merge Clips, and social publishing with manual captions.',
    '- Optional LLM (BYOK): Connect your own LLM API key for Auto and Review Moments transcript scanning, AI Find Moment scene search, automatic social captions/hashtags/pinned comments, Enhance Brief, AI image generation for B-roll and Three-Panel visuals, Split Screen Auto-Match, and AI-drafted hook copy.',
    `- Separate STT configuration: ${seoData.locales.en.llmComparison.footnote}`,
  ]

  if (posts.length > 0) {
    lines.push('', '## Blog', '')
    for (const post of posts) {
      const label = escapeMarkdownLinkLabel(post.title)
      if (post.description) {
        lines.push(`- [${label}](${post.canonicalUrl}): ${post.description}`)
      } else {
        lines.push(`- [${label}](${post.canonicalUrl})`)
      }
    }
  }

  lines.push('')
  return lines.join('\n')
}

function formatRequirementsList(rows) {
  return rows.map((row) => `- ${row.label}: ${row.value}`)
}

function buildLlmsFullTxt(posts) {
  const { site } = seoData
  const en = seoData.locales.en
  const macReqs = en.systemRequirements.macos
  const winReqs = en.systemRequirements.windows

  const lines = [
    `# ${site.appName}: Full Product Reference`,
    '',
    '> DartClip is a free desktop video clipper for macOS (Apple Silicon and Intel) and 64-bit Windows, with an MIT-licensed open-source repository and a self-hosted web workspace option. Local 9:16 video cutting, framing, captions, and rendering run on your computer without an LLM, and optional AI features connect through your own API key (BYOK).',
    '',
    '## Product Overview',
    '',
    '- Desktop App (macOS and Windows, free): Cut, reframe (9:16, 1:1, 16:9), caption, edit, merge, and render short-form clips directly on your own computer with no paywall, subscription, or expiring monthly credits. Desktop projects and history are stored locally in `~/DartClip`.',
    '- Self-Hosted Web Workspace (MIT open-source): Deploy the full web stack on your own server for team workspaces, clip scheduling, multi-account YouTube, Instagram, and TikTok publishing, and view-count sync. Optional AI/LLM automation runs with your own API key (BYOK).',
    `- Web Platform Demo (${site.webAppUrl}): Test the workspace in your browser before installing. Demo mode caps clip generation count, restricts select features to keep the public server stable, and disables social media account linking.`,
    '',
    '## Core Links',
    '',
    `- [DartClip Home](${SITE_URL}/)`,
    `- [DartClip Blog](${SITE_URL}/blog)`,
    `- [DartClip Changelog](${SITE_URL}/changelog)`,
    `- [Concise LLM Index](${SITE_URL}/llms.txt)`,
    `- [Full LLM Reference](${SITE_URL}/llms-full.txt)`,
    `- [Latest Desktop Installers (GitHub Releases)](${site.releasesUrl})`,
    `- [GitHub Repository](${site.repoUrl})`,
    `- [Self-Hosting Guide](${site.repoGuides.selfHosted.en})`,
    `- [Build Desktop From Source Guide](${site.repoGuides.desktopBuild.en})`,
    `- [Web Platform Demo](${site.webAppUrl})`,
    `- [Privacy Policy](${site.privacyUrl})`,
    `- [Terms of Service](${site.termsUrl})`,
    `- [Open-Source License (MIT)](${site.licenseUrl})`,
    '',
    '## No-LLM Local Capabilities vs Optional LLM (BYOK)',
    '',
    '### Works Without Any LLM API Key',
    '',
    ...en.llmComparison.withoutLlmItems.map((item) => `- ${item}`),
    '',
    '### Optional With Your Own LLM API Key (BYOK)',
    '',
    ...en.llmComparison.withLlmItems.map((item) => `- ${item}`),
    '',
    en.llmComparison.footnote,
    '',
    '## Desktop Installers (macOS and Windows)',
    '',
    `- Direct Releases page: ${site.releasesUrl}`,
    `- macOS (${site.downloads.macos.arch}): Separate \`.dmg\` installers for Apple Silicon (\`arm64\`) and 64-bit Intel (\`x64\`).`,
    `- Windows (${site.downloads.windows.arch}): \`-setup.exe\` installer for 64-bit Windows 10 (21H2+) and Windows 11 (\`x64\`). 32-bit Windows is not supported.`,
    '- Unsigned-app release-notes note: Prebuilt desktop installers on GitHub Releases are currently unsigned; the GitHub release notes include step-by-step instructions to open the unsigned desktop app locally on macOS and Windows.',
    '',
    '## Self-Hosted Workspace & Local Install',
    '',
    `- Repository (${site.licenseUrl}): ${site.repoUrl}`,
    `- Self-hosting instructions: ${site.repoGuides.selfHosted.en}`,
    `- Desktop source build instructions: ${site.repoGuides.desktopBuild.en}`,
    '- Self-hosted BYOK: Configure optional LLM and speech-to-text providers in `.env` (copied from `.env.example`) using your own API keys.',
    '',
    '### AI Agent Local Install Prompt',
    '',
    'Paste this prompt into Claude Code, Cursor, Codex, or another coding agent to clone and set up DartClip locally:',
    '',
    '```text',
    en.aiInstallCommand,
    '```',
    '',
    '## Desktop System Requirements',
    '',
    '### macOS',
    '',
    'Minimum:',
    ...formatRequirementsList(macReqs.minimum),
    '',
    'Recommended:',
    ...formatRequirementsList(macReqs.recommended),
    '',
    macReqs.note,
    '',
    '### Windows',
    '',
    'Minimum:',
    ...formatRequirementsList(winReqs.minimum),
    '',
    'Recommended:',
    ...formatRequirementsList(winReqs.recommended),
    '',
    winReqs.note,
    '',
    '## Frequently Asked Questions',
  ]

  en.faqItems.forEach((item, index) => {
    lines.push('', `### ${index + 1}. ${item.question}`, '', item.answer)
  })

  if (posts.length > 0) {
    lines.push('', '## Published Blog Articles')
    for (const post of posts) {
      const label = escapeMarkdownLinkLabel(post.title)
      const pubDay = formatIsoDay(post.publishedAt)
      const updDay = formatIsoDay(post.updatedAt)
      const dateParts = []
      if (pubDay) dateParts.push(`Published: ${pubDay}`)
      if (updDay && updDay !== pubDay) dateParts.push(`Updated: ${updDay}`)

      lines.push('', `### [${label}](${post.canonicalUrl})`)
      if (dateParts.length > 0) {
        lines.push(dateParts.join(' · '))
      }
      if (post.description) {
        lines.push('', post.description)
      }
    }
  }

  lines.push('')
  return lines.join('\n')
}

function getLlmsCacheControl(cmsHealthy) {
  return cmsHealthy
    ? 'public, max-age=300, stale-while-revalidate=600'
    : 'public, max-age=60, stale-while-revalidate=300'
}

function sendText(req, res, status, contentType, cacheControl, body, extraHeaders = {}) {
  const buf = Buffer.from(body, 'utf8')
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType,
    'Content-Length': buf.byteLength,
    'Cache-Control': cacheControl,
    ...extraHeaders,
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  res.end(buf)
}

function sendPlain404(req, res) {
  sendText(req, res, 404, 'text/plain; charset=utf-8', 'no-cache', 'Not Found\n')
}

export function renderError500Html() {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Something went wrong | DartClip</title>
    <meta name="description" content="An unexpected server error interrupted this page. Reload to try again or return to the DartClip home page." />
    <meta name="robots" content="noindex, nofollow" />
    <script>
      (() => {
        try {
          const saved = localStorage.getItem('dartclip-landing-theme');
          document.documentElement.dataset.theme = saved === 'light' ? 'light' : 'dark';
        } catch {}
      })();
    </script>
    <style>
      :root {
        --bg: #09090B;
        --surface: #111114;
        --surface-2: #18181C;
        --stage: #0E0E11;
        --stage-bar: #141418;
        --stage-subbar: #111115;
        --stage-surface: #1B1B20;
        --border: rgba(250, 250, 250, 0.08);
        --border-strong: rgba(250, 250, 250, 0.14);
        --border-ui: #686870;
        --ink: #FAFAFA;
        --ink-subtle: #D4D4D8;
        --ink-muted: #A1A1AA;
        --accent: #E4E4E7;
        --accent-solid: #E4E4E7;
        --accent-hover: #FAFAFA;
        --accent-ink: #09090B;
        --accent-soft: rgba(228, 228, 231, 0.14);
        --stage-shadow: 0 24px 56px -22px rgba(0, 0, 0, 0.82), inset 0 1px 0 rgba(255, 255, 255, 0.05);
        color-scheme: dark;
      }

      :root[data-theme="light"] {
        --bg: #F7F7F8;
        --surface: #FFFFFF;
        --surface-2: #EFEFF1;
        --stage: #ECECEF;
        --stage-bar: #F5F5F7;
        --stage-subbar: #EFEFF2;
        --stage-surface: #FFFFFF;
        --border: rgba(9, 9, 11, 0.08);
        --border-strong: rgba(9, 9, 11, 0.14);
        --border-ui: #85858F;
        --ink: #09090B;
        --ink-subtle: #27272A;
        --ink-muted: #52525B;
        --accent: #18181B;
        --accent-solid: #18181B;
        --accent-hover: #09090B;
        --accent-ink: #FAFAFA;
        --accent-soft: rgba(24, 24, 27, 0.10);
        --stage-shadow: 0 24px 52px -22px rgba(9, 9, 11, 0.14), 0 4px 16px -6px rgba(9, 9, 11, 0.07), inset 0 1px 0 rgba(255, 255, 255, 0.85);
        color-scheme: light;
      }

      *, *::before, *::after { box-sizing: border-box; }

      html, body {
        margin: 0;
        padding: 0;
        background-color: var(--bg);
        color: var(--ink);
        font-family: "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        line-height: 1.6;
        -webkit-font-smoothing: antialiased;
        overflow-x: clip;
      }

      body {
        min-height: 100vh;
        display: flex;
        flex-direction: column;
      }

      a[href], button:not(:disabled) { cursor: pointer; }
      :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

      .wrap {
        width: 100%;
        max-width: 1080px;
        margin: 0 auto;
        padding: 0 16px;
      }

      @media (min-width: 640px) { .wrap { padding: 0 24px; } }
      @media (min-width: 1024px) { .wrap { padding: 0 32px; } }

      header {
        border-bottom: 1px solid var(--border);
        background-color: var(--bg);
      }

      .header-inner {
        min-height: 56px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 6px 0;
      }

      .brand {
        display: inline-flex;
        align-items: center;
        gap: 10px;
        min-height: 44px;
        color: var(--ink);
        text-decoration: none;
        border-radius: 6px;
      }

      .brand-name {
        font-family: "Bricolage Grotesque", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 1.125rem;
        font-weight: 600;
        letter-spacing: -0.03em;
      }

      .brand-name span { color: var(--ink-muted); }

      main {
        flex: 1;
        display: flex;
        align-items: center;
        padding: 40px 0;
      }

      @media (min-width: 640px) { main { padding: 64px 0; } }
      @media (min-width: 1024px) { main { padding: 88px 0; } }

      .grid {
        display: grid;
        grid-template-columns: 1fr;
        gap: 32px;
        align-items: center;
      }

      @media (min-width: 768px) {
        .grid {
          grid-template-columns: repeat(12, minmax(0, 1fr));
          gap: 44px;
        }
        .col-monitor { grid-column: span 5 / span 5; }
        .col-copy { grid-column: span 7 / span 7; }
      }

      .col-monitor, .col-copy { min-width: 0; }

      .mono {
        font-family: "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
        font-variant-numeric: tabular-nums;
      }

      .monitor {
        border-radius: 16px;
        overflow: hidden;
        background-color: var(--stage);
        border: 1px solid var(--border-strong);
        box-shadow: var(--stage-shadow);
      }

      .monitor-top, .monitor-bottom {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 10px 16px;
        font-size: 11px;
      }

      .monitor-top {
        border-bottom: 1px solid var(--border);
        background-color: var(--stage-bar);
        color: var(--ink);
        letter-spacing: 0.12em;
        font-weight: 500;
      }

      .signal-label {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }

      .signal-label span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .http-tag {
        flex-shrink: 0;
        padding: 2px 8px;
        border-radius: 5px;
        border: 1px solid var(--border-strong);
        background-color: var(--stage-surface);
        color: var(--ink-subtle);
        letter-spacing: 0.04em;
      }

      .monitor-body { padding: 16px; }
      @media (min-width: 640px) { .monitor-body { padding: 20px; } }

      .reticle {
        position: relative;
        aspect-ratio: 16 / 10;
        border-radius: 10px;
        background-color: var(--stage-surface);
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        padding: 24px 16px;
        text-align: center;
        overflow: hidden;
      }

      @media (min-width: 768px) { .reticle { aspect-ratio: 4 / 3; } }

      .reticle::before, .reticle::after {
        content: "";
        position: absolute;
        inset: 12px;
        pointer-events: none;
      }

      .reticle::before {
        background:
          linear-gradient(to right, var(--accent) 12px, transparent 12px) 0 0 / 16px 2px no-repeat,
          linear-gradient(to bottom, var(--accent) 12px, transparent 12px) 0 0 / 2px 16px no-repeat,
          linear-gradient(to left, var(--accent) 12px, transparent 12px) 100% 0 / 16px 2px no-repeat,
          linear-gradient(to bottom, var(--accent) 12px, transparent 12px) 100% 0 / 2px 16px no-repeat;
      }

      .reticle::after {
        background:
          linear-gradient(to right, var(--accent) 12px, transparent 12px) 0 100% / 16px 2px no-repeat,
          linear-gradient(to top, var(--accent) 12px, transparent 12px) 0 100% / 2px 16px no-repeat,
          linear-gradient(to left, var(--accent) 12px, transparent 12px) 100% 100% / 16px 2px no-repeat,
          linear-gradient(to top, var(--accent) 12px, transparent 12px) 100% 100% / 2px 16px no-repeat;
      }

      .scan-sweep {
        position: absolute;
        left: 0;
        right: 0;
        top: 0;
        height: 64px;
        pointer-events: none;
        background: linear-gradient(180deg, transparent, var(--accent-soft), transparent);
        animation: scan-settle 620ms cubic-bezier(0.22, 1, 0.36, 1) 1 both;
      }

      @keyframes scan-settle {
        from { opacity: 0.42; transform: translateY(-100%); }
        to { opacity: 0; transform: translateY(100%); }
      }

      .wave-svg {
        width: 100%;
        max-width: 216px;
        height: 48px;
        margin-bottom: 16px;
        color: var(--ink-subtle);
      }

      .timecode {
        margin: 0;
        font-size: clamp(1.75rem, 3vw, 2.25rem);
        font-weight: 500;
        line-height: 1;
        letter-spacing: 0.06em;
        color: var(--ink);
      }

      .status-sub {
        margin: 10px 0 0;
        font-size: 11px;
        font-weight: 500;
        letter-spacing: 0.14em;
        color: var(--ink-muted);
      }

      .monitor-bottom {
        border-top: 1px solid var(--border);
        background-color: var(--stage-subbar);
        color: var(--ink-muted);
      }

      h1 {
        margin: 0;
        font-family: "Bricolage Grotesque", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: clamp(1.9rem, 3.6vw, 3rem);
        font-weight: 600;
        line-height: 1.08;
        letter-spacing: -0.03em;
        color: var(--ink);
      }

      h1 em {
        font-family: "Instrument Serif", Georgia, "Times New Roman", serif;
        font-style: italic;
        font-weight: 400;
        color: var(--accent);
      }

      .lead {
        margin: 16px 0 0;
        max-width: 36rem;
        font-size: 1rem;
        line-height: 1.65;
        color: var(--ink-muted);
      }

      .lead-id {
        margin: 10px 0 0;
        max-width: 36rem;
        font-size: 0.9375rem;
        line-height: 1.6;
        color: var(--ink-subtle);
      }

      .actions {
        margin-top: 28px;
        display: flex;
        flex-direction: column;
        gap: 12px;
      }

      @media (min-width: 640px) {
        .actions { flex-direction: row; align-items: center; }
      }

      .btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        min-height: 46px;
        padding: 10px 20px;
        border-radius: 10px;
        font-family: inherit;
        font-size: 0.875rem;
        font-weight: 600;
        text-decoration: none;
        transition: background-color 160ms ease, transform 120ms ease;
      }

      .btn:active { transform: scale(0.99); }

      .btn-primary {
        border: 1px solid transparent;
        background-color: var(--accent-solid);
        color: var(--accent-ink);
      }

      .btn-primary:hover { background-color: var(--accent-hover); }

      .btn-secondary {
        border: 1px solid var(--border-ui);
        background-color: var(--surface);
        color: var(--ink);
      }

      .btn-secondary:hover { background-color: var(--surface-2); }

      footer {
        border-top: 1px solid var(--border);
        background-color: var(--bg);
        padding: 24px 0;
        font-size: 12px;
        color: var(--ink-muted);
      }

      footer p { margin: 0; }

      @media (prefers-reduced-motion: reduce) {
        .scan-sweep { animation: none !important; opacity: 0 !important; }
        *, *::before, *::after {
          animation-duration: 0.01ms !important;
          transition-duration: 0.01ms !important;
        }
      }
    </style>
  </head>
  <body>
    <header>
      <div class="wrap header-inner">
        <a href="/" class="brand" aria-label="DartClip">
          <svg width="28" height="28" viewBox="0 0 64 64" fill="none" aria-hidden="true" focusable="false">
            <defs>
              <mask id="dc-500-cut" maskUnits="userSpaceOnUse" x="-8" y="-8" width="80" height="80">
                <rect x="-8" y="-8" width="80" height="80" fill="#ffffff" />
                <path d="M 5.5,17.5 L 38.5,32 L 5.5,46.5 Z" fill="#000000" stroke="#000000" stroke-width="6.4" stroke-linejoin="round" />
              </mask>
            </defs>
            <g fill="none" stroke="currentColor" stroke-width="5" mask="url(#dc-500-cut)">
              <circle cx="33.75" cy="32" r="22.5" />
              <circle cx="33.75" cy="32" r="11.5" />
            </g>
            <path d="M 5.5,17.5 L 38.5,32 L 5.5,46.5 Z" fill="currentColor" />
          </svg>
          <span class="brand-name">Dart<span>Clip</span></span>
        </a>
      </div>
    </header>

    <main id="main-content">
      <div class="wrap">
        <div class="grid" role="alert">
          <div class="col-monitor">
            <div class="monitor">
              <div class="monitor-top mono">
                <span class="signal-label">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
                    <path d="M3 12h4l2.25-5.25 3.5 10.5L15.25 12H21" />
                    <path d="M4.5 5.5h3M16.5 18.5h3" stroke-linecap="square" />
                  </svg>
                  <span>SIGNAL INTERRUPTED</span>
                </span>
                <span class="http-tag">HTTP 500</span>
              </div>
              <div class="monitor-body">
                <div class="reticle">
                  <div class="scan-sweep" aria-hidden="true"></div>
                  <svg class="wave-svg" viewBox="0 0 240 64" fill="none" aria-hidden="true" focusable="false">
                    <path d="M8 32h52l12-18 14 36 12-18h14" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
                    <path d="M120 12v40" stroke="currentColor" stroke-width="1.25" stroke-dasharray="3 4" opacity="0.55" />
                    <path d="M132 32h100" stroke="currentColor" stroke-width="1.5" stroke-dasharray="6 6" opacity="0.5" />
                    <circle cx="120" cy="32" r="3.5" fill="currentColor" />
                  </svg>
                  <p class="timecode mono">00:05:00</p>
                  <p class="status-sub mono">SOMETHING WENT WRONG</p>
                </div>
              </div>
              <div class="monitor-bottom mono">
                <span>00:00:00</span>
                <span>FEED HALTED · 500</span>
                <span>00:05:00</span>
              </div>
            </div>
          </div>

          <div class="col-copy">
            <h1>Something went <em>wrong.</em></h1>
            <p class="lead">An unexpected server error interrupted this request. Reload the page to try again, or return to the DartClip home page.</p>
            <p class="lead-id" lang="id">Terjadi kesalahan tak terduga pada server. Muat ulang halaman ini atau kembali ke beranda DartClip.</p>
            <div class="actions">
              <button type="button" class="btn btn-primary" onclick="window.location.reload()">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
                  <path d="M4.5 11.5A7.5 7.5 0 1 1 6.7 16.8" />
                  <path d="M4.5 6.5v5h5" />
                </svg>
                <span>Reload Page</span>
              </button>
              <a href="/" class="btn btn-secondary">Back to Home</a>
            </div>
          </div>
        </div>
      </div>
    </main>

    <footer>
      <div class="wrap mono">
        <p>© 2026 DartClip · dartclip.app</p>
      </div>
    </footer>
  </body>
</html>
`
}

const ERROR_500_HTML = renderError500Html()

function sendError500(req, res, err) {
  const reason = err instanceof Error ? err.message : String(err ?? 'Unknown error')
  console.error(`[landing] Internal server error: ${reason}`)
  if (!res.headersSent) {
    sendText(req, res, 500, 'text/html; charset=utf-8', 'no-store', ERROR_500_HTML)
  } else {
    res.destroy()
  }
}

function parseByteRange(rangeHeader, fileSize) {
  if (typeof rangeHeader !== 'string' || !rangeHeader.startsWith('bytes=') || fileSize <= 0) {
    return null
  }
  const spec = rangeHeader.slice('bytes='.length).split(',')[0].trim()
  const match = /^(\d*)-(\d*)$/.exec(spec)
  if (!match || (match[1] === '' && match[2] === '')) return 'invalid'

  let start
  let end
  if (match[1] === '') {
    const suffixLength = Number.parseInt(match[2], 10)
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return 'invalid'
    start = Math.max(0, fileSize - suffixLength)
    end = fileSize - 1
  } else {
    start = Number.parseInt(match[1], 10)
    end = match[2] === '' ? fileSize - 1 : Number.parseInt(match[2], 10)
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= fileSize || end < start) {
    return 'invalid'
  }
  return { start, end: Math.min(end, fileSize - 1) }
}

function serveStaticFile(req, res, filePath, fileStat, pathname) {
  const ext = path.extname(filePath).toLowerCase()
  const contentType = MIME_TYPES[ext] || 'application/octet-stream'
  let cacheControl = 'public, max-age=3600'
  if (pathname.startsWith('/assets/') || pathname.startsWith('/fonts/')) {
    cacheControl = 'public, max-age=31536000, immutable'
  } else if (ext === '.html') {
    cacheControl = 'no-cache'
  } else if (MEDIA_CACHE_EXTENSIONS.has(ext)) {
    cacheControl = 'public, max-age=604800'
  }

  const parsedRange = req.headers.range ? parseByteRange(req.headers.range, fileStat.size) : null
  if (parsedRange === 'invalid') {
    res.writeHead(416, {
      ...SECURITY_HEADERS,
      'Content-Range': `bytes */${fileStat.size}`,
    })
    res.end()
    return
  }

  if (parsedRange) {
    const { start, end } = parsedRange
    res.writeHead(206, {
      ...SECURITY_HEADERS,
      'Content-Type': contentType,
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${fileStat.size}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': cacheControl,
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const stream = createReadStream(filePath, { start, end })
    stream.on('error', () => res.destroy())
    stream.pipe(res)
    return
  }

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType,
    'Content-Length': fileStat.size,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  const stream = createReadStream(filePath)
  stream.on('error', () => res.destroy())
  stream.pipe(res)
}

async function handleRequest(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(req, res, 405, 'text/plain; charset=utf-8', 'no-cache', 'Method Not Allowed\n', {
      Allow: 'GET, HEAD',
    })
    return
  }

  const rawUrl = req.url || '/'
  const queryIdx = rawUrl.indexOf('?')
  const rawPathname = queryIdx === -1 ? rawUrl : rawUrl.slice(0, queryIdx)

  if (!rawPathname.startsWith('/') || rawPathname.includes('\0') || rawPathname.includes('\\')) {
    sendPlain404(req, res)
    return
  }

  let pathname
  try {
    pathname = decodeURIComponent(rawPathname)
  } catch {
    sendPlain404(req, res)
    return
  }

  if (pathname.includes('\0') || pathname.includes('\\')) {
    sendPlain404(req, res)
    return
  }

  // Reject dot traversal segments before touching filesystem or route matching.
  const segments = pathname.split('/')
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    sendPlain404(req, res)
    return
  }

  if (pathname === '/config.js') {
    sendText(
      req,
      res,
      200,
      'application/javascript; charset=utf-8',
      'no-cache',
      buildRuntimeConfigJs(),
    )
    return
  }

  if (pathname === '/robots.txt') {
    const robots = `User-agent: *\nAllow: /\n\nSitemap: ${SITE_URL}/sitemap.xml\n`
    sendText(req, res, 200, 'text/plain; charset=utf-8', 'public, max-age=3600', robots)
    return
  }

  if (pathname === '/sitemap.xml') {
    const { xml, cacheControl } = await getSitemapEntry()
    sendText(req, res, 200, 'application/xml; charset=utf-8', cacheControl, xml)
    return
  }

  if (pathname === '/llms.txt') {
    const { posts, cmsHealthy } = await getPublishedBlogPosts()
    sendText(
      req,
      res,
      200,
      'text/markdown; charset=utf-8',
      getLlmsCacheControl(cmsHealthy),
      buildLlmsTxt(posts),
    )
    return
  }

  if (pathname === '/llms-full.txt') {
    const { posts, cmsHealthy } = await getPublishedBlogPosts()
    sendText(
      req,
      res,
      200,
      'text/markdown; charset=utf-8',
      getLlmsCacheControl(cmsHealthy),
      buildLlmsFullTxt(posts),
    )
    return
  }

  if (pathname !== '/' && pathname !== '/index.html') {
    const relativeSubpath = pathname.replace(/^\/+/, '')
    const candidatePath = path.resolve(DIST_DIR, relativeSubpath)
    if (candidatePath !== DIST_DIR && !candidatePath.startsWith(DIST_DIR + path.sep)) {
      sendPlain404(req, res)
      return
    }

    try {
      const fileStat = await stat(candidatePath)
      if (fileStat.isFile()) {
        serveStaticFile(req, res, candidatePath, fileStat, pathname)
        return
      }
    } catch {
      // Not a static file on disk; fall through to SPA route handling.
    }

    if (pathname.startsWith('/assets/') || pathname.startsWith('/fonts/')) {
      sendPlain404(req, res)
      return
    }
  }

  if (pathname === '/' || pathname === '/index.html') {
    const html = renderHtmlWithSeo({
      lang: 'id',
      title: HOME_TITLE,
      description: HOME_DESCRIPTION,
      canonicalUrl: `${SITE_URL}/`,
      noIndex: false,
      ogType: 'website',
      ogImage: DEFAULT_OG_IMAGE,
      ogImageAlt: HOME_OG_IMAGE_ALT,
      jsonLd: HOME_JSON_LD_ID,
    })
    sendText(req, res, 200, 'text/html; charset=utf-8', 'no-cache', html)
    return
  }

  if (pathname === '/blog' || pathname === '/blog/') {
    const html = renderHtmlWithSeo({
      lang: 'en',
      title: BLOG_TITLE,
      description: BLOG_DESCRIPTION,
      canonicalUrl: `${SITE_URL}/blog`,
      noIndex: false,
      ogType: 'website',
      ogImage: DEFAULT_OG_IMAGE,
      ogImageAlt: BLOG_OG_IMAGE_ALT,
    })
    sendText(req, res, 200, 'text/html; charset=utf-8', 'no-cache', html)
    return
  }

  if (pathname === '/changelog' || pathname === '/changelog/') {
    const html = renderHtmlWithSeo({
      lang: 'id',
      title: CHANGELOG_TITLE,
      description: CHANGELOG_DESCRIPTION,
      canonicalUrl: `${SITE_URL}/changelog`,
      noIndex: false,
      ogType: 'website',
      ogImage: DEFAULT_OG_IMAGE,
      ogImageAlt: CHANGELOG_OG_IMAGE_ALT,
      jsonLd: CHANGELOG_JSON_LD_ID,
    })
    sendText(req, res, 200, 'text/html; charset=utf-8', 'no-cache', html)
    return
  }

  const blogSlugMatch = /^\/blog\/([^/]+)\/?$/.exec(pathname)
  if (blogSlugMatch) {
    const slug = blogSlugMatch[1].trim()
    const lookup = await getCmsPostForSeo(slug)

    if (lookup.status === 'found' && lookup.doc) {
      const html = renderHtmlWithSeo(buildArticleSeoMeta(lookup.doc, slug))
      sendText(req, res, 200, 'text/html; charset=utf-8', 'no-cache', html)
      return
    }

    if (lookup.status === 'not_found') {
      const html = renderHtmlWithSeo({
        lang: 'en',
        title: 'Article not found | DartClip',
        description: 'This link may have changed or does not have an article at this address.',
        noIndex: true,
        ogType: 'website',
      })
      sendText(req, res, 404, 'text/html; charset=utf-8', 'no-cache', html)
      return
    }

    // CMS timed out or returned 5xx: serve 200 so the SPA loads and retries client-side.
    const html = renderHtmlWithSeo({
      lang: 'en',
      title: BLOG_TITLE,
      description: BLOG_DESCRIPTION,
      canonicalUrl: `${SITE_URL}/blog/${encodeURIComponent(slug)}`,
      noIndex: false,
      ogType: 'website',
      ogImage: DEFAULT_OG_IMAGE,
      ogImageAlt: BLOG_OG_IMAGE_ALT,
    })
    sendText(req, res, 200, 'text/html; charset=utf-8', 'no-cache', html)
    return
  }

  const notFoundHtml = renderHtmlWithSeo({
    lang: 'en',
    title: 'Page not found | DartClip',
    description: 'The address you opened does not exist on the DartClip site.',
    noIndex: true,
    ogType: 'website',
  })
  sendText(req, res, 404, 'text/html; charset=utf-8', 'no-cache', notFoundHtml)
}

export function createLandingServer(options = {}) {
  const requestHandler = typeof options.requestHandler === 'function' ? options.requestHandler : handleRequest
  return createServer((req, res) => {
    Promise.resolve()
      .then(() => requestHandler(req, res))
      .catch((err) => {
        sendError500(req, res, err)
      })
  })
}

function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

if (isMainModule()) {
  const server = createLandingServer()

  server.listen(PORT, HOSTNAME, () => {
    const addr = server.address()
    const actualPort = typeof addr === 'object' && addr ? addr.port : PORT
    process.stdout.write(`DartClip landing server listening on http://${HOSTNAME}:${actualPort}\n`)
  })

  function shutdown() {
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 3_000).unref()
  }

  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}
