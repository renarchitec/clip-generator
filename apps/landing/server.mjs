import { createReadStream, readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_DIR = path.dirname(fileURLToPath(import.meta.url))
const DIST_DIR = path.resolve(APP_DIR, 'dist')
const PORT = Number.parseInt(process.env.PORT ?? '', 10) || 80
const HOSTNAME = process.env.HOSTNAME || '0.0.0.0'
const SITE_SLUG = 'dartclip'

const DEFAULT_SITE_URL = 'https://dartclip.rencraft.site'
const DEFAULT_CMS_URL = 'https://cms.spendly.ai.id'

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

const DEFAULT_OG_IMAGE = `${SITE_URL}/demo/platform-demo-poster.jpg`

const HOME_TITLE = 'DartClip: Potong Video Panjang Jadi Klip Vertikal, Render Lokal Gratis'
const HOME_DESCRIPTION =
  'DartClip mengubah video YouTube, TikTok, dan Instagram menjadi klip vertikal 9:16 dengan reframe otomatis, facecam split, subtitle animasi, dan render langsung di komputermu. Gratis diunduh untuk macOS dan Windows.'

const BLOG_TITLE = 'DartClip Blog: Release notes, framing tutorials, and clip guides'
const BLOG_DESCRIPTION =
  'Read the latest release notes, 9:16 vertical framing guides, and short-form clip production tips from DartClip.'

const POST_CACHE_TTL_MS = 60_000
const POST_FETCH_TIMEOUT_MS = 2_500
const MAX_POST_CACHE_ENTRIES = 500

const SITEMAP_CACHE_TTL_MS = 5 * 60_000
const SITEMAP_FALLBACK_TTL_MS = 15_000
const SITEMAP_FETCH_TIMEOUT_MS = 3_000
const SITEMAP_MAX_PAGES = 5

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

const indexHtmlTemplate = readFileSync(path.join(DIST_DIR, 'index.html'), 'utf8')
const SEO_MARKER_RE = /<!--\s*SEO_HEAD_START\s*-->[\s\S]*?<!--\s*SEO_HEAD_END\s*-->/

const postCache = new Map()
let sitemapCache = { xml: '', cacheControl: 'public, max-age=300', expiresAt: 0 }
let inflightSitemapPromise = null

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

function toIsoDate(rawDate) {
  if (typeof rawDate !== 'string' || !rawDate.trim()) return null
  const parsed = new Date(rawDate)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

function renderHtmlWithSeo(meta) {
  const {
    lang = 'id',
    title,
    description,
    canonicalUrl = null,
    noIndex = false,
    ogType = 'website',
    ogImage = null,
    publishedTime = null,
    modifiedTime = null,
    jsonLd = null,
  } = meta

  const safeCanonical = canonicalUrl ? validateHttpUrl(canonicalUrl) : null
  const safeOgImage = ogImage ? validateHttpUrl(ogImage) : null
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
    `<meta property="og:site_name" content="DartClip" />`,
    `<meta property="og:title" content="${escapeHtml(title)}" />`,
    `<meta property="og:description" content="${escapeHtml(description)}" />`,
  )

  if (safeCanonical) {
    lines.push(`<meta property="og:url" content="${escapeHtml(safeCanonical)}" />`)
  }
  if (safeOgImage) {
    lines.push(`<meta property="og:image" content="${escapeHtml(safeOgImage)}" />`)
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
  }
  if (jsonLd) {
    lines.push(
      `<script type="application/ld+json" data-dartclip-seo="jsonld">${serializeJsonForScript(jsonLd)}</script>`,
    )
  }

  const headBlock = lines.join('\n    ')
  const htmlWithLang = indexHtmlTemplate.replace('<html lang="id"', `<html lang="${escapeHtml(lang)}"`)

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
  const ogImage =
    resolveCmsMediaUrl(seoMeta?.image, CMS_URL) ||
    resolveCmsMediaUrl(doc.coverImage, CMS_URL) ||
    resolveCmsMediaUrl(doc.site?.defaultOgImage, CMS_URL) ||
    null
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
      : { '@type': 'Organization', name: 'DartClip', url: `${SITE_URL}/` },
    publisher: {
      '@type': 'Organization',
      name: 'DartClip',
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
    publishedTime,
    modifiedTime,
    jsonLd,
  }
}

async function generateSitemapXml() {
  const entries = [
    { loc: `${SITE_URL}/`, lastmod: null },
    { loc: `${SITE_URL}/blog`, lastmod: null },
  ]
  const seenSlugs = new Set()
  const signal = AbortSignal.timeout(SITEMAP_FETCH_TIMEOUT_MS)
  let cmsHealthy = true

  try {
    for (let page = 1; page <= SITEMAP_MAX_PAGES; page++) {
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
        entries.push({
          loc: `${SITE_URL}/blog/${encodeURIComponent(slug)}`,
          lastmod: toIsoDate(doc.updatedAt) || toIsoDate(doc.publishedAt),
        })
      }
      const totalPages = typeof data?.totalPages === 'number' ? data.totalPages : 1
      if (!data?.hasNextPage || page >= totalPages) break
    }
  } catch {
    cmsHealthy = seenSlugs.size > 0
  }

  const urlNodes = entries
    .map(({ loc, lastmod }) =>
      lastmod
        ? `  <url>\n    <loc>${escapeXml(loc)}</loc>\n    <lastmod>${escapeXml(lastmod)}</lastmod>\n  </url>`
        : `  <url>\n    <loc>${escapeXml(loc)}</loc>\n  </url>`,
    )
    .join('\n')

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlNodes}\n</urlset>\n`
  const ttl = cmsHealthy ? SITEMAP_CACHE_TTL_MS : SITEMAP_FALLBACK_TTL_MS
  const cacheControl = cmsHealthy ? 'public, max-age=300' : 'no-cache'
  sitemapCache = { xml, cacheControl, expiresAt: Date.now() + ttl }
  return sitemapCache
}

async function getSitemapEntry() {
  if (sitemapCache.xml && sitemapCache.expiresAt > Date.now()) {
    return sitemapCache
  }
  if (!inflightSitemapPromise) {
    inflightSitemapPromise = generateSitemapXml().finally(() => {
      inflightSitemapPromise = null
    })
  }
  return inflightSitemapPromise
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

const server = createServer((req, res) => {
  handleRequest(req, res).catch(() => {
    if (!res.headersSent) {
      sendText(req, res, 500, 'text/plain; charset=utf-8', 'no-cache', 'Internal Server Error\n')
    } else {
      res.destroy()
    }
  })
})

server.listen(PORT, HOSTNAME, () => {
  process.stdout.write(`DartClip landing server listening on http://${HOSTNAME}:${PORT}\n`)
})

function shutdown() {
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 3_000).unref()
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
