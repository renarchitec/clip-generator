import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import seoData from '../../seo-data.json' with { type: 'json' }
import { SITE_CONFIG } from './site-config.ts'
import * as studioPresets from './studio-presets.ts'
import { TRANSLATIONS } from './translations.ts'
import {
  DEFAULT_FEATURE_FLAGS,
  getDistributionMode,
  parseBooleanFlag,
  resolveFeatureFlags,
} from '../lib/feature-flags.ts'
import { validateBlogSearch } from '../lib/blog-search.ts'
import {
  DARTCLIP_SITE_SLUG,
  DEFAULT_CMS_URL,
  extractLexicalBlocks,
  getPostReadingMinutes,
  isSafeUrl,
  resolveCmsAssetUrl,
} from '../lib/cms.ts'
import {
  DEFAULT_OG_IMAGE_URL,
  buildArticleSeo,
  buildChangelogJsonLd,
  buildHomeJsonLd,
  formatPostSeoTitle,
  getBlogOgImageAlt,
  getChangelogOgImageAlt,
  getHomeOgImageAlt,
  getOgLocale,
  resolveOgImageMeta,
  serializeJsonLd,
} from '../lib/seo.ts'
import {
  composeDesktopReleaseBody,
  extractReleaseVersionFromTag,
  findChangelogRelease,
  formatEnglishReleaseNotes,
  parseChangelog,
} from '../lib/changelog.ts'

function* collectStrings(value: unknown, path: string): Generator<[path: string, text: string]> {
  if (typeof value === 'string') {
    yield [path, value]
  } else if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      yield* collectStrings(entry, `${path}.${key}`)
    }
  }
}

function structure(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(structure)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, structure(entry)]))
  }
  return typeof value
}

const bannedCopy = /\b(?:ai[\s-]+powered|revolutionary|revolusioner|seamless|next[\s-]+gen(?:eration)?|cutting[\s-]+edge|ultimate|effortless|game[\s-]+changer|unlock|elevate|empower|canggih)\b/i

for (const [name, data] of Object.entries({ id: TRANSLATIONS.id, en: TRANSLATIONS.en, studioPresets, siteConfig: SITE_CONFIG, seoData })) {
  test(`${name} copy has no em dashes, dash substitutes, or banned buzzwords`, () => {
    for (const [path, text] of collectStrings(data, name)) {
      assert.doesNotMatch(text, /\u2014| -- /, path)
      assert.doesNotMatch(text, bannedCopy, path)
    }
  })
}

test('landing copy and HTML do not name the underlying tech stack', () => {
  const forbiddenTechAlways = /\b(?:rust|tauri|ffmpeg|yt-dlp|yunet|onnx|whisper|sqlite|nsis|loudnorm|h\.264|aac|live_chat_stt|openai|lufs|oauth)\b/i
  const llmAllowedPath = /^(?:id|en)\.(?:architecture|llmComparison|faq)\./
  const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8')
  const sources = { id: TRANSLATIONS.id, en: TRANSLATIONS.en, studioPresets, 'index.html': html }
  for (const [name, data] of Object.entries(sources)) {
    for (const [path, text] of collectStrings(data, name)) {
      assert.doesNotMatch(text, forbiddenTechAlways, path)
      if (!llmAllowedPath.test(path)) {
        assert.doesNotMatch(text, /\bllm\b/i, path)
      }
    }
  }
})

test('Indonesian and English share the same copy structure', () => {
  assert.deepEqual(structure(TRANSLATIONS.id), structure(TRANSLATIONS.en))
})

test('all bundled fonts exist and caption presets point to the right font files', () => {
  const publicDir = new URL('../../public/', import.meta.url)
  for (const fontFile of Object.values(studioPresets.CAPTION_FONTS)) {
    assert.match(fontFile, /^\/fonts\/[\w-]+\.ttf$/)
    assert.ok(statSync(new URL(fontFile.slice(1), publicDir)).isFile(), fontFile)
  }
  for (const { id, fontFamily, fontFile } of studioPresets.CAPTION_PRESETS) {
    assert.equal(fontFile, studioPresets.CAPTION_FONTS[fontFamily], id)
  }
})

test('showcase clips cover all four categories in order and all render assets exist', () => {
  const publicDir = new URL('../../public/', import.meta.url)
  const { CLEAN_FACECAM_CLIP, REFRAME_MODES, SHOWCASE_CLIPS } = studioPresets
  assert.deepEqual(SHOWCASE_CLIPS.map(({ id }) => id), [
    'windah-race-hook', 'sport-ronaldo-messi', 'comedy-casting-zombie', 'podcast-kecemasan',
  ])
  assert.deepEqual(SHOWCASE_CLIPS.map(({ category }) => category), ['gaming', 'sport', 'comedy', 'podcast'])
  assert.equal(SHOWCASE_CLIPS[0].mode, 'facecam')
  assert.equal(CLEAN_FACECAM_CLIP.id, 'windah-clean-facecam')
  assert.equal(CLEAN_FACECAM_CLIP.category, 'gaming')
  assert.equal(CLEAN_FACECAM_CLIP.mode, 'facecam')
  for (const { id, mode, aspectRatio, durationSec, videoSrc, posterSrc } of [...SHOWCASE_CLIPS, CLEAN_FACECAM_CLIP]) {
    assert.equal(aspectRatio, '9:16', id)
    assert.equal(durationSec, 10, id)
    assert.ok(REFRAME_MODES.some((reframe) => reframe.id === mode && reframe.aspectRatios.includes(aspectRatio)), `${id}: ${mode}`)
    assert.equal(videoSrc, `/clips/${id}.mp4`)
    assert.equal(posterSrc, `/clips/${id}-poster.jpg`)
    for (const path of [videoSrc, posterSrc]) {
      const file = statSync(new URL(path.slice(1), publicDir))
      assert.ok(file.isFile() && file.size > 0, path)
    }
  }
})

test('all eight marquee cards have lightweight posters and loops, with two clips per category', () => {
  const publicDir = new URL('../../public/', import.meta.url)
  const { MARQUEE_CLIPS, VIDEO_CATEGORIES } = studioPresets
  const categoryIds = VIDEO_CATEGORIES.map(({ id }) => id)
  assert.deepEqual(categoryIds, ['gaming', 'sport', 'comedy', 'podcast'])
  assert.equal(MARQUEE_CLIPS.length, 8)
  assert.equal(new Set(MARQUEE_CLIPS.map(({ id }) => id)).size, 8)
  assert.deepEqual(MARQUEE_CLIPS.map(({ category }) => category), [...categoryIds, ...categoryIds])

  for (const { id, imageSrc, previewSrc, titleId, titleEn } of MARQUEE_CLIPS) {
    assert.match(imageSrc, /^\/marquee\/[\w-]+\.jpg$/)
    assert.equal(imageSrc, `/marquee/${id}.jpg`)
    const file = statSync(new URL(imageSrc.slice(1), publicDir))
    assert.ok(file.isFile(), imageSrc)
    assert.ok(file.size > 0 && file.size <= 65_536, `${imageSrc}: ${file.size} bytes`)
    assert.equal(previewSrc, `/marquee/${id}.mp4`)
    const preview = statSync(new URL(previewSrc.slice(1), publicDir))
    assert.ok(preview.isFile() && preview.size > 0 && preview.size <= 98_304, `${previewSrc}: ${preview.size} bytes`)
    for (const [field, copy] of Object.entries({ titleId, titleEn })) {
      assert.ok(copy.trim(), `${id}: ${field} must not be blank`)
    }
  }
})

test('only Facecam maps to a real render in ClipStudio', () => {
  const { SHOWCASE_CLIPS, SHOWCASE_CLIPS_BY_MODE } = studioPresets
  assert.deepEqual(Object.keys(SHOWCASE_CLIPS_BY_MODE), ['facecam'])
  assert.equal(SHOWCASE_CLIPS_BY_MODE.facecam, SHOWCASE_CLIPS[0])
})

test('platform demo video, poster, and four chapters are valid in both locales', () => {
  const publicDir = new URL('../../public/', import.meta.url)
  const { PLATFORM_DEMO_VIDEO } = studioPresets
  assert.equal(PLATFORM_DEMO_VIDEO.videoSrc, '/demo/platform-demo.mp4')
  assert.equal(PLATFORM_DEMO_VIDEO.posterSrc, '/demo/platform-demo-poster.jpg')
  for (const assetPath of [PLATFORM_DEMO_VIDEO.videoSrc, PLATFORM_DEMO_VIDEO.posterSrc]) {
    const file = statSync(new URL(assetPath.slice(1), publicDir))
    assert.ok(file.isFile() && file.size > 0, assetPath)
  }

  for (const [locale, { demo, nav }] of Object.entries(TRANSLATIONS)) {
    assert.equal(nav.links.demo, 'Demo', locale)
    assert.equal(demo.chapters.length, 4, locale)
    assert.deepEqual(
      demo.chapters.map(({ number }) => number),
      ['01', '02', '03', '04'],
      locale,
    )
    for (let i = 0; i < demo.chapters.length; i++) {
      const ch = demo.chapters[i]
      assert.ok(ch.startSec >= 0 && ch.endSec > ch.startSec && ch.endSec <= PLATFORM_DEMO_VIDEO.durationSec, `${locale}: ${ch.number}`)
      if (i > 0) {
        assert.equal(ch.startSec, demo.chapters[i - 1].endSec, `${locale}: chapter ${ch.number} continuity`)
      }
    }
  }
})

test('all five comparison rows include SocialVisuals and self-hosted BYOK cue in both locales', () => {
  for (const [locale, { architecture }] of Object.entries(TRANSLATIONS)) {
    assert.equal(architecture.columnHeaders.socialVisuals, 'SocialVisuals', locale)
    assert.equal(architecture.rows.length, 5, locale)
    for (const row of architecture.rows) {
      assert.ok(row.socialVisuals?.trim(), `${locale}: ${row.feature}`)
    }
    const generateRow = architecture.rows.find((row) => row.feature === 'Generate')
    assert.ok(generateRow, `${locale}: Generate comparison row`)
    assert.match(generateRow.dartclip, /BYOK/i, `${locale}: Generate cell mentions BYOK`)
    assert.match(generateRow.dartclip, /limit/i, `${locale}: Generate cell preserves no-limit cue`)
    assert.match(architecture.footnote, /BYOK/i, `${locale}: architecture footnote mentions BYOK`)
    assert.match(architecture.footnote, /self-hosted/i, `${locale}: architecture footnote mentions self-hosted`)
  }
})

test('No-LLM vs With-LLM comparison copy is complete and accurate in both locales', () => {
  for (const [locale, { llmComparison }] of Object.entries(TRANSLATIONS)) {
    assert.ok(llmComparison.heading.trim(), `${locale}: llmComparison heading`)
    assert.ok(llmComparison.subheading.trim(), `${locale}: llmComparison subheading`)
    assert.equal(llmComparison.withoutLlm.items.length, 5, `${locale}: withoutLlm items`)
    assert.equal(llmComparison.withLlm.items.length, 7, `${locale}: withLlm items`)
    const withoutText = llmComparison.withoutLlm.items.join(' ')
    const withText = llmComparison.withLlm.items.join(' ')
    assert.match(withoutText, /manual/i, `${locale}: withoutLlm mentions Manual mode`)
    assert.match(withoutText, /facecam|three-panel/i, `${locale}: withoutLlm mentions layouts`)
    assert.match(withoutText, /VTT|CC/, `${locale}: withoutLlm mentions existing captions`)
    assert.match(withText, /Review Moments/i, `${locale}: withLlm mentions Review Moments`)
    assert.match(withText, /AI Find Moment/i, `${locale}: withLlm mentions AI Find Moment`)
    assert.match(withText, /Enhance Brief/i, `${locale}: withLlm mentions Enhance Brief`)
    assert.match(withText, /Auto-Match/i, `${locale}: withLlm mentions Split Screen Auto-Match`)
    assert.match(llmComparison.footnote, /STT/i, `${locale}: llmComparison footnote mentions STT`)
  }
})

function assertPublicHttpsLink(link: string) {
  const url = new URL(link)
  assert.equal(url.protocol, 'https:', link)
  assert.ok(url.hostname.includes('.'), link)
  assert.equal(url.username + url.password, '', link)
}

test('site config supplies exact GitHub Releases latest URL and localized repo guide anchors', () => {
  const expectedReleasesUrl = 'https://github.com/renarchitec/clip-generator/releases/latest'
  const {
    repoUrl,
    releasesUrl,
    downloads,
    repoGuides,
    webAppUrl,
    webDemoHeroUrl,
    webDemoNavUrl,
    webDemoRegisterUrl,
    webDemoClosingUrl,
    webDemoFooterUrl,
    privacyUrl,
    termsUrl,
  } = SITE_CONFIG
  assert.equal(releasesUrl, expectedReleasesUrl)
  assert.equal(downloads.macos.url, expectedReleasesUrl)
  assert.equal(downloads.windows.url, expectedReleasesUrl)
  assert.equal('ext' in downloads.macos, false)
  assert.equal('ext' in downloads.windows, false)
  assert.match(downloads.macos.arch, /Apple Silicon.*Intel/i)
  assert.match(downloads.macos.arch, /\.dmg/)
  assert.match(downloads.windows.arch, /64-bit/i)
  assert.match(downloads.windows.arch, /-setup\.exe/)
  assert.equal(new URL(webDemoFooterUrl).searchParams.get('src'), 'landing_footer')
  const footerSource = readFileSync(new URL('../components/Footer.tsx', import.meta.url), 'utf8')
  assert.match(footerSource, /href=\{SITE_CONFIG\.webDemoFooterUrl\}/)
  for (const link of [
    repoUrl,
    releasesUrl,
    downloads.macos.url,
    downloads.windows.url,
    repoGuides.desktopBuild.id,
    repoGuides.desktopBuild.en,
    repoGuides.selfHosted.id,
    repoGuides.selfHosted.en,
    webAppUrl,
    webDemoHeroUrl,
    webDemoNavUrl,
    webDemoRegisterUrl,
    webDemoClosingUrl,
    webDemoFooterUrl,
    privacyUrl,
    termsUrl,
  ]) {
    assertPublicHttpsLink(link)
  }
  assert.equal(new URL(repoGuides.desktopBuild.en).hash, '#build-desktop-from-source')
  assert.equal(new URL(repoGuides.desktopBuild.id).hash, '#build-desktop-dari-kode-sumber')
  assert.equal(new URL(repoGuides.selfHosted.en).hash, '#self-hosting')
  assert.equal(new URL(repoGuides.selfHosted.id).hash, '#self-hosting')
  assert.match(repoGuides.desktopBuild.id, /\/blob\/main\/README\.id\.md#/)
  assert.match(repoGuides.selfHosted.id, /\/blob\/main\/README\.id\.md#/)
})

test('feature flags default to direct app downloads and honor runtime over env overrides across all combinations', () => {
  assert.deepEqual(DEFAULT_FEATURE_FLAGS, { appDownloads: true, selfHosted: true })
  assert.deepEqual(resolveFeatureFlags(), { appDownloads: true, selfHosted: true })
  assert.equal(getDistributionMode(DEFAULT_FEATURE_FLAGS), 'installers')

  // Unset or blank runtime values fall through to env, then defaults.
  assert.deepEqual(
    resolveFeatureFlags({ runtime: { enableAppDownloads: '', enableSelfHosted: '' } }),
    { appDownloads: true, selfHosted: true },
  )
  assert.deepEqual(
    resolveFeatureFlags({
      runtime: { enableAppDownloads: '', enableSelfHosted: 'invalid' },
      env: { VITE_ENABLE_APP_DOWNLOADS: 'false', VITE_ENABLE_SELF_HOSTED: 'yes' },
    }),
    { appDownloads: false, selfHosted: true },
  )

  // Explicit runtime ENABLE_APP_DOWNLOADS=false falls back to repo-open when selfHosted is true.
  const runtimeAppDisabled = resolveFeatureFlags({
    runtime: { enableAppDownloads: 'false' },
    env: { VITE_ENABLE_APP_DOWNLOADS: 'true' },
  })
  assert.deepEqual(runtimeAppDisabled, { appDownloads: false, selfHosted: true })
  assert.equal(getDistributionMode(runtimeAppDisabled), 'repo-open')

  // Disabling both falls back to demo-only mode.
  const bothDisabled = resolveFeatureFlags({
    runtime: { enableAppDownloads: 'false', enableSelfHosted: 'false' },
    env: { VITE_ENABLE_APP_DOWNLOADS: 'true', VITE_ENABLE_SELF_HOSTED: 'true' },
  })
  assert.deepEqual(bothDisabled, { appDownloads: false, selfHosted: false })
  assert.equal(getDistributionMode(bothDisabled), 'demo-only')

  const envBothDisabled = resolveFeatureFlags({
    runtime: { enableAppDownloads: '', enableSelfHosted: '' },
    env: { VITE_ENABLE_APP_DOWNLOADS: 'false', VITE_ENABLE_SELF_HOSTED: 'false' },
  })
  assert.deepEqual(envBothDisabled, { appDownloads: false, selfHosted: false })
  assert.equal(getDistributionMode(envBothDisabled), 'demo-only')

  // appDownloads and selfHosted can be toggled independently.
  const installersOnly = resolveFeatureFlags({
    runtime: { enableAppDownloads: 'true', enableSelfHosted: 'false' },
  })
  assert.deepEqual(installersOnly, { appDownloads: true, selfHosted: false })
  assert.equal(getDistributionMode(installersOnly), 'installers')

  assert.equal(parseBooleanFlag('ON'), true)
  assert.equal(parseBooleanFlag('off'), false)
  assert.equal(parseBooleanFlag(''), undefined)
  assert.equal(parseBooleanFlag(undefined), undefined)
})

test('site config supports optional donation links without preset amounts', () => {
  const publicDir = new URL('../../public/', import.meta.url)
  const { donate } = SITE_CONFIG
  assert.deepEqual(Object.keys(donate).sort(), ['channels', 'primaryUrl'])
  assert.ok(donate.channels.length > 0)
  assert.equal(new Set(donate.channels.map(({ id }) => id)).size, donate.channels.length)
  for (const link of [donate.primaryUrl, ...donate.channels.map(({ url }) => url)]) {
    if (link !== null) assertPublicHttpsLink(link)
  }
  for (const { id, qrSrc } of donate.channels) {
    if (qrSrc) {
      assert.match(qrSrc, /^\/donate\/[\w-]+\.(?:png|jpg|webp)$/, id)
      const file = statSync(new URL(qrSrc.slice(1), publicDir))
      assert.ok(file.isFile() && file.size > 0, qrSrc)
    }
  }
})

test('web demo CTA, self-hosted option, system requirements, and FAQ copy are complete in both locales', () => {
  for (const [locale, copy] of Object.entries(TRANSLATIONS)) {
    assert.ok(copy.webDemo.primaryCta.trim(), `${locale}: webDemo CTA`)
    assert.ok(copy.webDemo.highlights.length >= 2, `${locale}: webDemo highlights`)
    assert.ok(copy.download.selfHostedCard.cta.trim(), `${locale}: selfHostedCard CTA`)
    assert.ok(copy.download.aiInstall.heading.trim(), `${locale}: aiInstall heading`)
    assert.ok(copy.download.aiInstall.badge.trim(), `${locale}: aiInstall badge`)
    assert.ok(copy.download.aiInstall.description.trim(), `${locale}: aiInstall description`)
    assert.ok(copy.download.aiInstall.copyLabel.trim(), `${locale}: aiInstall copyLabel`)
    assert.ok(copy.download.aiInstall.copiedLabel.trim(), `${locale}: aiInstall copiedLabel`)
    assert.ok(
      copy.download.aiInstall.command.includes(SITE_CONFIG.repoUrl),
      `${locale}: aiInstall command includes GitHub repo URL`,
    )
    assert.match(
      copy.download.aiInstall.command,
      locale === 'id' ? /README\.id\.md/ : /README\.md/,
      `${locale}: aiInstall command references localized README`,
    )
    assert.match(copy.download.aiInstall.command, /\.env\.example/, `${locale}: aiInstall command references .env.example`)
    assert.ok(copy.download.latestReleaseBadge.trim(), `${locale}: latestReleaseBadge`)
    assert.ok(copy.download.releaseNotesHint.trim(), `${locale}: releaseNotesHint`)
    assert.ok(copy.download.localBuildBadge.trim(), `${locale}: localBuildBadge`)
    assert.ok(copy.download.repoOpenNotice.trim(), `${locale}: repoOpenNotice`)
    assert.ok(copy.download.repoOpenSubheading.trim(), `${locale}: repoOpenSubheading`)
    assert.ok(copy.download.macosCard.localDescription.trim(), `${locale}: macosCard localDescription`)
    assert.ok(copy.download.macosCard.localCta.trim(), `${locale}: macosCard localCta`)
    assert.ok(copy.download.windowsCard.localDescription.trim(), `${locale}: windowsCard localDescription`)
    assert.ok(copy.download.windowsCard.localCta.trim(), `${locale}: windowsCard localCta`)
    assert.ok(copy.hero.repoAccessCta.trim(), `${locale}: hero repoAccessCta`)
    assert.ok(copy.hero.repoMetaLine.trim(), `${locale}: hero repoMetaLine`)
    assert.ok(copy.closing.repoSubheading.trim(), `${locale}: closing repoSubheading`)
    for (const os of ['macos', 'windows'] as const) {
      assert.equal(copy.systemRequirements.platforms[os].minimum.length, 5, `${locale}: ${os} minimum specs`)
      assert.equal(copy.systemRequirements.platforms[os].recommended.length, 5, `${locale}: ${os} recommended specs`)
      assert.ok(copy.systemRequirements.platforms[os].note.trim(), `${locale}: ${os} note`)
    }
    assert.match(copy.systemRequirements.platforms.macos.note, /Intel/i, `${locale}: macOS note includes Intel`)
    assert.doesNotMatch(
      copy.systemRequirements.platforms.macos.note,
      /belum masuk|not targeted/i,
      `${locale}: macOS note no longer excludes Intel`,
    )
    const faqText = copy.faq.items.map((item) => `${item.question} ${item.answer}`).join(' ').toLowerCase()
    assert.match(faqText, /self-host/, `${locale}: FAQ mentions self-hosting`)
    assert.match(faqText, /demo/, `${locale}: FAQ mentions web demo limits`)
    assert.match(faqText, /github releases/, `${locale}: FAQ mentions GitHub Releases`)
    assert.match(faqText, /byok/, `${locale}: FAQ mentions BYOK`)
    assert.match(faqText, /stt/, `${locale}: FAQ mentions separate STT config`)
    assert.match(faqText, /clone/, `${locale}: FAQ mentions cloning repo for desktop/self-hosted`)
    const highlightsText = copy.webDemo.highlights.join(' ').toLowerCase()
    assert.match(highlightsText, /media sosial|social/, `${locale}: webDemo highlights mention social account limit`)
    assert.match(faqText, /media sosial|social/, `${locale}: FAQ mentions social account limit`)
    assert.ok(copy.faq.items.length >= 9, `${locale}: FAQ includes dedicated demo limits and release availability items`)
    assert.equal(copy.nav.links.blog, 'Blog', `${locale}: nav blog link`)
    assert.equal(copy.nav.links.changelog, 'Changelog', `${locale}: nav changelog link`)
    assert.ok(copy.blog.metaTitle.trim(), `${locale}: blog metaTitle`)
    assert.ok(copy.blog.emptyTitle.trim(), `${locale}: blog emptyTitle`)
    assert.ok(copy.blog.notFoundPostTitle.trim(), `${locale}: blog notFoundPostTitle`)
    assert.ok(copy.changelog.metaTitle.trim(), `${locale}: changelog metaTitle`)
    assert.ok(copy.changelog.metaDescription.trim(), `${locale}: changelog metaDescription`)
    assert.ok(copy.changelog.headingBefore.trim(), `${locale}: changelog headingBefore`)
    assert.ok(copy.changelog.headingAccent.trim(), `${locale}: changelog headingAccent`)
    assert.ok(copy.changelog.copyLinkLabel.trim(), `${locale}: changelog copyLinkLabel`)
    assert.ok(copy.changelog.githubReleaseLabel.trim(), `${locale}: changelog githubReleaseLabel`)
    assert.ok(copy.changelog.categories['New Features'].trim(), `${locale}: changelog New Features`)
    assert.ok(copy.changelog.categories.Improvements.trim(), `${locale}: changelog Improvements`)
    assert.ok(copy.changelog.categories.Fixes.trim(), `${locale}: changelog Fixes`)
  }
})

test('blog search validation, CMS URL guards, Lexical fallback, and article SEO helpers behave deterministically', () => {
  assert.equal(DARTCLIP_SITE_SLUG, 'dartclip')
  assertPublicHttpsLink(DEFAULT_CMS_URL)
  assertPublicHttpsLink(SITE_CONFIG.siteUrl)

  assert.deepEqual(validateBlogSearch({ category: 'all', page: '1', q: '  ' }), {})
  assert.deepEqual(validateBlogSearch({ page: '-4' }), {})
  assert.deepEqual(validateBlogSearch({ page: '9999' }), { page: 500 })
  assert.deepEqual(
    validateBlogSearch({ category: ' tutorials ', tag: ' release ', q: ' crop ', page: '3' }),
    { category: 'tutorials', tag: 'release', q: 'crop', page: 3 },
  )

  assert.equal(isSafeUrl('https://dartclip.app/blog', true), true)
  assert.equal(isSafeUrl('mailto:team@example.com', true), true)
  assert.equal(isSafeUrl('#section', true), true)
  assert.equal(isSafeUrl('/blog/intro', true), true)
  assert.equal(isSafeUrl('//evil.example/payload', true), false)
  assert.equal(isSafeUrl('javascript:alert(1)', true), false)
  assert.equal(isSafeUrl('data:text/html,<script>alert(1)</script>', false), false)

  assert.equal(
    resolveCmsAssetUrl('/api/media/file/cover.webp', 'https://cms.spendly.ai.id'),
    'https://cms.spendly.ai.id/api/media/file/cover.webp',
  )
  assert.equal(resolveCmsAssetUrl('//evil.example/img.png', 'https://cms.spendly.ai.id'), null)

  const blocks = extractLexicalBlocks({
    root: {
      type: 'root',
      children: [
        { type: 'heading', tag: 'h2', children: [{ type: 'text', text: 'Catatan Rilis' }] },
        { type: 'paragraph', children: [{ type: 'text', text: 'Perbaikan sinkronisasi audio.' }] },
        {
          type: 'list',
          listType: 'bullet',
          children: [
            { type: 'listitem', children: [{ type: 'text', text: 'Poin pertama' }] },
          ],
        },
      ],
    },
  })
  assert.equal(blocks.length, 3)
  assert.deepEqual(blocks[0], { type: 'heading', tag: 'h2', text: 'Catatan Rilis' })

  const samplePost = {
    id: 1,
    slug: 'rilis-awal',
    title: 'Rilis Awal',
    excerpt: 'Ringkasan rilis.',
    readingTime: 4,
    noIndex: true,
    coverImage: { url: '/api/media/file/hero.jpg', alt: 'Hero' },
  }
  assert.equal(getPostReadingMinutes(samplePost), 4)
  assert.equal(formatPostSeoTitle(samplePost), 'Rilis Awal | DartClip')
  const seo = buildArticleSeo(samplePost, 'id', 'Fallback')
  assert.equal(seo.canonicalUrl, 'https://dartclip.app/blog/rilis-awal')
  assert.equal(seo.noIndex, true)
  assert.equal(seo.ogType, 'article')
  assert.equal(seo.ogImage, 'https://cms.spendly.ai.id/api/media/file/hero.jpg')
  assert.equal(seo.ogImageAlt, 'Hero')

  const unsafeCanonicalSeo = buildArticleSeo(
    { ...samplePost, canonicalUrl: 'javascript:alert(1)', meta: { title: 'Judul Meta | DartClip' } },
    'id',
    'Fallback',
  )
  assert.equal(unsafeCanonicalSeo.canonicalUrl, 'https://dartclip.app/blog/rilis-awal')
  assert.equal(unsafeCanonicalSeo.title, 'Judul Meta | DartClip')
})

test('client SEO helpers build localized Home JSON-LD graph and strip default poster dimensions on custom cover images', () => {
  assert.deepEqual(getOgLocale('id'), { primary: 'id_ID', alternate: 'en_US' })
  assert.deepEqual(getOgLocale('en'), { primary: 'en_US', alternate: 'id_ID' })
  assert.ok(getHomeOgImageAlt('id').trim())
  assert.ok(getHomeOgImageAlt('en').trim())
  assert.ok(getBlogOgImageAlt('id').trim())
  assert.ok(getBlogOgImageAlt('en').trim())
  assert.ok(getChangelogOgImageAlt('id').trim())
  assert.ok(getChangelogOgImageAlt('en').trim())

  for (const locale of ['id', 'en'] as const) {
    const changelogLd = buildChangelogJsonLd(locale)
    assert.equal(changelogLd['@context'], 'https://schema.org')
    assert.equal(changelogLd['@type'], 'CollectionPage')
    assert.equal(changelogLd.url, `${SITE_CONFIG.siteUrl}/changelog`)
    assert.equal(changelogLd.inLanguage, locale)
    assert.equal(changelogLd.name, TRANSLATIONS[locale].changelog.metaTitle)
  }

  for (const locale of ['id', 'en'] as const) {
    const homeGraph = buildHomeJsonLd(locale)
    assert.equal(homeGraph['@context'], 'https://schema.org')
    const graph = homeGraph['@graph'] as Record<string, unknown>[]
    assert.equal(graph.length, 4)

    const org = graph.find((node) => node['@type'] === 'Organization')
    const website = graph.find((node) => node['@type'] === 'WebSite')
    const app = graph.find((node) => node['@type'] === 'SoftwareApplication')
    const faq = graph.find((node) => node['@type'] === 'FAQPage')

    assert.ok(org)
    assert.equal(org.name, 'DartClip')
    assert.equal(org.url, SITE_CONFIG.siteUrl)
    assert.deepEqual(org.sameAs, [SITE_CONFIG.repoUrl])

    assert.ok(website)
    assert.equal(website.name, 'DartClip')
    assert.equal(website.url, SITE_CONFIG.siteUrl)
    assert.deepEqual(website.inLanguage, ['id', 'en'])

    assert.ok(app)
    assert.equal(app.name, 'DartClip')
    assert.equal(app.applicationCategory, 'MultimediaApplication')
    assert.equal(app.downloadUrl, SITE_CONFIG.releasesUrl)
    assert.equal(app.codeRepository, SITE_CONFIG.repoUrl)
    assert.equal(app.license, 'https://opensource.org/licenses/MIT')
    assert.deepEqual(app.offers, { '@type': 'Offer', price: '0', priceCurrency: 'USD' })

    assert.ok(faq)
    assert.equal(faq.inLanguage, locale)
    const entities = faq.mainEntity as { name: string; acceptedAnswer: { text: string } }[]
    assert.equal(entities.length, 9)
    assert.equal(entities[0].name, TRANSLATIONS[locale].faq.items[0].question)
  }

  const defaultPosterMeta = resolveOgImageMeta(DEFAULT_OG_IMAGE_URL, getHomeOgImageAlt('id'))
  assert.deepEqual(defaultPosterMeta, {
    url: DEFAULT_OG_IMAGE_URL,
    alt: getHomeOgImageAlt('id'),
    width: '1280',
    height: '720',
    type: 'image/jpeg',
  })

  const customCoverMeta = resolveOgImageMeta(
    'https://cms.spendly.ai.id/api/media/file/custom-cover.webp',
    'Custom cover',
  )
  assert.deepEqual(customCoverMeta, {
    url: 'https://cms.spendly.ai.id/api/media/file/custom-cover.webp',
    alt: 'Custom cover',
    width: null,
    height: null,
    type: null,
  })

  assert.deepEqual(resolveOgImageMeta(null, 'Stale alt'), {
    url: null,
    alt: null,
    width: null,
    height: null,
    type: null,
  })

  const escaped = serializeJsonLd({ headline: 'Test </script><script>alert(1)</script>' })
  assert.doesNotMatch(escaped, /<\/script>/i)
  assert.equal(JSON.parse(escaped).headline, 'Test </script><script>alert(1)</script>')
})

test('Dockerfile copies root CHANGELOG.md for Vite builder and every runtime file required by server.mjs', () => {
  const dockerfile = readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8')
  const builderSection = dockerfile.split(/FROM\s+\S+\s+AS\s+builder/i)[1]?.split(/FROM\s+\S+\s+AS\s+runner/i)[0] ?? ''
  assert.ok(builderSection, 'Dockerfile defines builder stage')
  assert.match(builderSection, /COPY\s+--from=pruner\s+\/app\/CHANGELOG\.md\s+\.\/CHANGELOG\.md/)
  assert.ok(
    builderSection.indexOf('COPY --from=pruner /app/CHANGELOG.md ./CHANGELOG.md') <
      builderSection.indexOf('RUN pnpm --filter @clipper/landing build'),
    'Dockerfile copies CHANGELOG.md before running @clipper/landing build',
  )

  const runnerStage = dockerfile.split(/FROM\s+\S+\s+AS\s+runner/i)[1] ?? ''
  assert.ok(runnerStage, 'Dockerfile defines runner stage')
  assert.match(runnerStage, /COPY\s+[^\n]*\/app\/apps\/landing\/dist\s+\.\/dist/)
  assert.match(runnerStage, /COPY\s+[^\n]*apps\/landing\/server\.mjs\s+\.\/server\.mjs/)
  assert.match(runnerStage, /COPY\s+[^\n]*apps\/landing\/seo-data\.json\s+\.\/seo-data\.json/)
})

test('changelog parser handles LF/CRLF, exact matches, malformed/duplicate rejection, EN/ID fallback, and release body composition', () => {
  const sampleLf = [
    '# Changelog',
    '',
    '## v0.2.0 - 2026-12-15',
    '',
    '### New Features',
    '',
    '- Export clips in 60 fps.',
    '  <!-- id: Ekspor klip pada 60 fps. -->',
    '- Untranslated bullet stays English.',
    '',
    '### Fixes',
    '',
    '- Keep audio synced on trimmed cuts.',
    '  <!-- id: Jaga sinkronisasi audio pada potongan yang dipangkas. -->',
    '',
    '## v0.1.9 - 2026-12-11',
    '',
    '### Improvements',
    '',
    '- Faster thumbnail preview loading.',
    '  <!-- id: Muat pratinjau thumbnail lebih cepat. -->',
    '',
    '## v0.1.8 - 2026-12-08',
    '',
    '### Fixes',
    '',
    '- Fix blank timeline ruler.',
    '',
  ].join('\n')

  const sampleCrlf = sampleLf.replace(/\n/g, '\r\n')
  const parsedLf = parseChangelog(sampleLf)
  const parsedCrlf = parseChangelog(sampleCrlf)
  assert.deepEqual(parsedCrlf, parsedLf)
  assert.deepEqual(
    parsedLf.map((entry) => entry.version),
    ['0.2.0', '0.1.9', '0.1.8'],
  )

  // Latest, middle, final, and unknown version lookups.
  const latest = findChangelogRelease(parsedLf, '0.2.0')
  const middle = findChangelogRelease(parsedLf, '0.1.9')
  const finalEntry = findChangelogRelease(parsedLf, '0.1.8')
  assert.ok(latest && middle && finalEntry)
  assert.equal(findChangelogRelease(parsedLf, '9.9.9'), undefined)
  assert.equal(findChangelogRelease(parsedLf, 'v0.2.0'), undefined)

  // EN/ID bullets and missing ID fallback.
  assert.equal(latest.groups[0].items[0].en, 'Export clips in 60 fps.')
  assert.equal(latest.groups[0].items[0].id, 'Ekspor klip pada 60 fps.')
  assert.equal(latest.groups[0].items[1].en, 'Untranslated bullet stays English.')
  assert.equal(latest.groups[0].items[1].id, undefined)

  // Tag extraction.
  assert.equal(extractReleaseVersionFromTag('desktop-v0.1.31'), '0.1.31')
  assert.equal(extractReleaseVersionFromTag('desktop-v0.1.31-beta.1'), null)
  assert.equal(extractReleaseVersionFromTag('v0.1.31'), null)

  // Reject malformed and duplicate versions.
  assert.throws(() => parseChangelog('# Changelog\n\n## 0.1.0 - 2026-12-10\n'), /Malformed release heading/)
  assert.throws(() => parseChangelog('# Changelog\n\n## v0.1.0 - 2026-02-30\n'), /Invalid release date/)
  assert.throws(
    () => parseChangelog('# Changelog\n\n## v0.1.0 - 2026-12-10\n\n### Fixes\n\n- A.\n\n## v0.1.0 - 2026-12-09\n'),
    /Duplicate release version/,
  )
  assert.throws(
    () => parseChangelog('# Changelog\n\n## v0.1.0 - 2026-12-10\n\n### Random\n\n- A.\n'),
    /Unsupported category heading/,
  )

  // Empty release notes fallback.
  const emptyNotes = formatEnglishReleaseNotes({ version: '0.1.0', tag: 'desktop-v0.1.0', date: '2026-12-10', groups: [] })
  assert.equal(emptyNotes, '')

  // Formatted English notes and exact composition above "## Download DartClip".
  const formatted = formatEnglishReleaseNotes(latest)
  assert.equal(
    formatted,
    [
      '## What changed',
      '',
      '### New Features',
      '',
      '- Export clips in 60 fps.',
      '- Untranslated bullet stays English.',
      '',
      '### Fixes',
      '',
      '- Keep audio synced on trimmed cuts.',
    ].join('\n'),
  )

  const installerFooter = '## Download DartClip\n\n- macOS\n\n### Unsigned beta installs\n\n- Steps.'
  const withNotes = composeDesktopReleaseBody(formatted, installerFooter)
  assert.ok(withNotes.startsWith('## What changed\n'))
  assert.ok(withNotes.indexOf('## What changed') < withNotes.indexOf('## Download DartClip'))
  assert.ok(withNotes.endsWith(installerFooter))

  const withoutNotes = composeDesktopReleaseBody('', installerFooter)
  assert.equal(withoutNotes, installerFooter)

  // Verify root CHANGELOG.md and release-desktop.yml contract.
  const rootChangelogRaw = readFileSync(new URL('../../../../CHANGELOG.md', import.meta.url), 'utf8')
  assert.doesNotMatch(rootChangelogRaw, /\u2014| -- /)
  assert.doesNotMatch(rootChangelogRaw, bannedCopy)

  const rootReleases = parseChangelog(rootChangelogRaw)
  assert.deepEqual(
    rootReleases.map((entry) => [entry.version, entry.date]),
    [
      ['0.1.46', '2026-12-28'],
      ['0.1.45', '2026-12-26'],
      ['0.1.44', '2026-12-26'],
      ['0.1.43', '2026-12-21'],
      ['0.1.42', '2026-12-19'],
      ['0.1.41', '2026-12-17'],
      ['0.1.40', '2026-12-17'],
      ['0.1.39', '2026-12-15'],
      ['0.1.38', '2026-12-14'],
      ['0.1.37', '2026-12-13'],
      ['0.1.36', '2026-12-13'],
      ['0.1.35', '2026-12-13'],
      ['0.1.34', '2026-12-11'],
      ['0.1.33', '2026-12-10'],
      ['0.1.32', '2026-12-10'],
      ['0.1.31', '2026-12-10'],
      ['0.1.30', '2026-12-09'],
      ['0.1.29', '2026-12-07'],
      ['0.1.28', '2026-12-07'],
    ],
  )
  for (const release of rootReleases) {
    assert.ok(release.groups.length > 0, `v${release.version} has at least one group`)
    for (const group of release.groups) {
      for (const item of group.items) {
        assert.ok(item.en.trim(), `v${release.version} EN bullet`)
        assert.ok(item.id?.trim(), `v${release.version} ID translation`)
      }
    }
  }

  const workflowRaw = readFileSync(new URL('../../../../.github/workflows/release-desktop.yml', import.meta.url), 'utf8')
  assert.match(workflowRaw, /id:\s*notes/)
  assert.match(workflowRaw, /continue-on-error:\s*true/)
  assert.match(workflowRaw, /RELEASE_TAG:\s*\$\{\{\s*steps\.meta\.outputs\.release_tag\s*\}\}/)
  assert.match(workflowRaw, /randomUUID\(\)/)
  assert.match(
    workflowRaw,
    /releaseBody:\s*\|\s*\n\s*\$\{\{\s*steps\.notes\.outputs\.markdown\s*\}\}\s*\n\s*\n\s*## Download DartClip/,
  )
  assert.match(workflowRaw, /### Unsigned beta installs/)
})

function extractMetaMap(html: string, attr: 'name' | 'property'): Map<string, string[]> {
  const map = new Map<string, string[]>()
  const metaTagRe = /<meta\s+[^>]*>/gi
  for (const [tag] of html.matchAll(metaTagRe)) {
    const keyMatch = new RegExp(`${attr}="([^"]*)"`, 'i').exec(tag)
    const contentMatch = /content="([^"]*)"/i.exec(tag)
    if (!keyMatch || !contentMatch) continue
    const list = map.get(keyMatch[1]) ?? []
    list.push(contentMatch[1])
    map.set(keyMatch[1], list)
  }
  return map
}

function listenOnEphemeralPort(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        reject(new Error('Expected TCP address info'))
        return
      }
      resolve(addr.port)
    })
  })
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

async function startIsolatedLandingServer(envOverrides: Record<string, string>) {
  const landingDir = fileURLToPath(new URL('../../', import.meta.url))
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'dartclip-landing-runner-'))
  mkdirSync(path.join(runtimeDir, 'dist', 'assets'), { recursive: true })

  // Mirror the exact files copied into /app by apps/landing/Dockerfile runner stage.
  copyFileSync(path.join(landingDir, 'server.mjs'), path.join(runtimeDir, 'server.mjs'))
  copyFileSync(path.join(landingDir, 'seo-data.json'), path.join(runtimeDir, 'seo-data.json'))
  copyFileSync(path.join(landingDir, 'index.html'), path.join(runtimeDir, 'dist', 'index.html'))
  writeFileSync(path.join(runtimeDir, 'dist', 'assets', 'app.js'), 'export const ready = true;\n')

  const child = spawn(process.execPath, [path.join(runtimeDir, 'server.mjs')], {
    cwd: runtimeDir,
    env: {
      ...process.env,
      HOSTNAME: '127.0.0.1',
      PORT: '0',
      ...envOverrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk
  })

  const baseUrl = await new Promise<string>((resolve, reject) => {
    let stdout = ''
    const timeout = setTimeout(() => {
      reject(new Error(`Timed out waiting for server.mjs startup. stderr: ${stderr}`))
    }, 5_000)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)
      if (match) {
        clearTimeout(timeout)
        resolve(match[1])
      }
    })

    child.once('exit', (code) => {
      clearTimeout(timeout)
      reject(new Error(`server.mjs exited early (${code}). stderr: ${stderr}`))
    })
  })

  const stop = async () => {
    if (child.exitCode === null) {
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve())
        child.kill('SIGTERM')
      })
    }
    rmSync(runtimeDir, { recursive: true, force: true })
  }

  return { baseUrl, stop, getStderr: () => stderr }
}

test('server.mjs serves /llms.txt, /llms-full.txt, Home JSON-LD, OG tags, blog article SEO, and core endpoints with live CMS', async () => {
  let listFetchCount = 0

  const mockCms = createHttpServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/api/public/sites/dartclip/posts') {
      listFetchCount += 1
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          docs: [
            {
              id: 101,
              slug: 'vertical-framing-guide',
              title: 'Vertical 9:16 Framing Guide',
              excerpt: 'Practical framing tips for facecam and gameplay clips.',
              publishedAt: '2026-11-15T10:00:00.000Z',
              updatedAt: '2026-11-20T12:00:00.000Z',
              noIndex: false,
            },
            {
              id: 102,
              slug: 'vertical-framing-guide',
              title: 'Duplicate Slug Entry',
              excerpt: 'Should be deduplicated.',
              noIndex: false,
            },
            {
              id: 103,
              slug: 'hidden-draft-notes',
              title: 'Hidden NoIndex Notes',
              excerpt: 'Should never appear in sitemap or llms endpoints.',
              noIndex: true,
            },
          ],
          totalPages: 1,
          hasNextPage: false,
        }),
      )
      return
    }

    if (url.pathname === '/api/public/sites/dartclip/posts/custom-cover-post') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          doc: {
            id: 201,
            slug: 'custom-cover-post',
            title: 'Release Notes </script> Safeguard',
            excerpt: 'Custom cover image without default poster dimensions.',
            publishedAt: '2026-12-01T08:00:00.000Z',
            updatedAt: '2026-12-02T09:00:00.000Z',
            coverImage: {
              url: '/api/media/file/custom-cover-1600x900.webp',
              alt: 'Custom 1600x900 release cover',
            },
            author: { name: 'DartClip Team' },
            noIndex: false,
          },
        }),
      )
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ message: 'Not Found' }))
  })

  const cmsPort = await listenOnEphemeralPort(mockCms)
  const cmsUrl = `http://127.0.0.1:${cmsPort}`
  const landing = await startIsolatedLandingServer({
    CMS_URL: cmsUrl,
    SITE_URL: 'https://dartclip.app',
    ENABLE_APP_DOWNLOADS: 'true',
    ENABLE_SELF_HOSTED: 'true',
  })

  try {
    const llmsRes = await fetch(`${landing.baseUrl}/llms.txt`)
    assert.equal(llmsRes.status, 200)
    assert.equal(llmsRes.headers.get('content-type'), 'text/markdown; charset=utf-8')
    assert.match(llmsRes.headers.get('cache-control') ?? '', /max-age=300/)
    const llmsText = await llmsRes.text()
    assert.match(llmsText, /^# DartClip\n/)
    assert.match(llmsText, /https:\/\/dartclip\.app\/changelog/)
    assert.match(llmsText, /https:\/\/github\.com\/renarchitec\/clip-generator\/releases\/latest/)
    assert.match(llmsText, /https:\/\/dartclip\.app\/llms-full\.txt/)
    assert.match(llmsText, /No LLM required/i)
    assert.match(llmsText, /BYOK/)
    assert.match(llmsText, /STT/)
    assert.match(
      llmsText,
      /- \[Vertical 9:16 Framing Guide\]\(https:\/\/dartclip\.app\/blog\/vertical-framing-guide\): Practical framing tips for facecam and gameplay clips\./,
    )
    assert.doesNotMatch(llmsText, /hidden-draft-notes|Hidden NoIndex Notes|Duplicate Slug Entry/)
    assert.doesNotMatch(llmsText, /\u2014| -- /)
    assert.doesNotMatch(llmsText, bannedCopy)

    const llmsHead = await fetch(`${landing.baseUrl}/llms.txt`, { method: 'HEAD' })
    assert.equal(llmsHead.status, 200)
    assert.equal(llmsHead.headers.get('content-type'), 'text/markdown; charset=utf-8')
    assert.equal(Number(llmsHead.headers.get('content-length')), Buffer.byteLength(llmsText, 'utf8'))
    assert.equal(await llmsHead.text(), '')

    const llmsFullRes = await fetch(`${landing.baseUrl}/llms-full.txt`)
    assert.equal(llmsFullRes.status, 200)
    assert.equal(llmsFullRes.headers.get('content-type'), 'text/markdown; charset=utf-8')
    const llmsFullText = await llmsFullRes.text()
    assert.match(llmsFullText, /^# DartClip: Full Product Reference\n/)
    assert.match(llmsFullText, /https:\/\/dartclip\.app\/changelog/)
    assert.match(llmsFullText, /https:\/\/github\.com\/renarchitec\/clip-generator\/releases\/latest/)
    assert.match(llmsFullText, /unsigned/i)
    assert.match(llmsFullText, /BYOK/)
    assert.match(llmsFullText, /STT/)
    assert.ok(
      llmsFullText.includes(TRANSLATIONS.en.download.aiInstall.command),
      'llms-full.txt embeds exact AI local-install prompt',
    )
    for (const faqItem of TRANSLATIONS.en.faq.items) {
      assert.ok(llmsFullText.includes(faqItem.question), `llms-full.txt includes FAQ: ${faqItem.question}`)
    }
    assert.match(llmsFullText, /### \[Vertical 9:16 Framing Guide\]\(https:\/\/dartclip\.app\/blog\/vertical-framing-guide\)/)
    assert.match(llmsFullText, /Published: 2026-11-15 · Updated: 2026-11-20/)
    assert.doesNotMatch(llmsFullText, /hidden-draft-notes|Hidden NoIndex Notes/)
    assert.doesNotMatch(llmsFullText, /\u2014| -- /)
    assert.doesNotMatch(llmsFullText, bannedCopy)

    const llmsFullHead = await fetch(`${landing.baseUrl}/llms-full.txt`, { method: 'HEAD' })
    assert.equal(llmsFullHead.status, 200)
    assert.equal(llmsFullHead.headers.get('content-type'), 'text/markdown; charset=utf-8')
    assert.equal(
      Number(llmsFullHead.headers.get('content-length')),
      Buffer.byteLength(llmsFullText, 'utf8'),
    )
    assert.equal(await llmsFullHead.text(), '')

    const homeRes = await fetch(`${landing.baseUrl}/`)
    assert.equal(homeRes.status, 200)
    assert.equal(homeRes.headers.get('content-type'), 'text/html; charset=utf-8')
    const homeHtml = await homeRes.text()
    assert.match(homeHtml, /<html lang="id"/)

    const homePropMeta = extractMetaMap(homeHtml, 'property')
    assert.deepEqual(homePropMeta.get('og:locale'), ['id_ID'])
    assert.deepEqual(homePropMeta.get('og:locale:alternate'), ['en_US'])
    assert.deepEqual(homePropMeta.get('og:image'), ['https://dartclip.app/demo/platform-demo-poster.jpg'])
    assert.deepEqual(homePropMeta.get('og:image:alt'), [getHomeOgImageAlt('id')])
    assert.deepEqual(homePropMeta.get('og:image:width'), ['1280'])
    assert.deepEqual(homePropMeta.get('og:image:height'), ['720'])
    assert.deepEqual(homePropMeta.get('og:image:type'), ['image/jpeg'])

    const jsonLdMatches = [
      ...homeHtml.matchAll(
        /<script type="application\/ld\+json" data-dartclip-seo="jsonld">([\s\S]*?)<\/script>/g,
      ),
    ]
    assert.equal(jsonLdMatches.length, 1)
    assert.doesNotMatch(jsonLdMatches[0][1], /</)
    const parsedHomeLd = JSON.parse(jsonLdMatches[0][1]) as {
      '@context': string
      '@graph': Record<string, unknown>[]
    }
    assert.equal(parsedHomeLd['@context'], 'https://schema.org')
    assert.deepEqual(
      parsedHomeLd['@graph'].map((node) => node['@type']),
      ['Organization', 'WebSite', 'SoftwareApplication', 'FAQPage'],
    )
    const faqNode = parsedHomeLd['@graph'][3] as { mainEntity: unknown[] }
    assert.equal(faqNode.mainEntity.length, 9)

    const blogRes = await fetch(`${landing.baseUrl}/blog`)
    assert.equal(blogRes.status, 200)
    const blogHtml = await blogRes.text()
    assert.match(blogHtml, /<html lang="en"/)
    const blogPropMeta = extractMetaMap(blogHtml, 'property')
    assert.deepEqual(blogPropMeta.get('og:locale'), ['en_US'])
    assert.deepEqual(blogPropMeta.get('og:locale:alternate'), ['id_ID'])
    assert.deepEqual(blogPropMeta.get('og:image:width'), ['1280'])
    assert.deepEqual(blogPropMeta.get('og:image:height'), ['720'])
    assert.doesNotMatch(blogHtml, /application\/ld\+json/)

    for (const changelogPath of ['/changelog', '/changelog/']) {
      const changelogRes = await fetch(`${landing.baseUrl}${changelogPath}`)
      assert.equal(changelogRes.status, 200, `GET ${changelogPath}`)
      assert.equal(changelogRes.headers.get('content-type'), 'text/html; charset=utf-8')
      const changelogHtml = await changelogRes.text()
      assert.match(changelogHtml, /<html lang="id"/)
      assert.match(changelogHtml, /<link rel="canonical" href="https:\/\/dartclip\.app\/changelog" \/>/)

      const changelogPropMeta = extractMetaMap(changelogHtml, 'property')
      assert.deepEqual(changelogPropMeta.get('og:type'), ['website'])
      assert.deepEqual(changelogPropMeta.get('og:url'), ['https://dartclip.app/changelog'])
      assert.deepEqual(changelogPropMeta.get('og:locale'), ['id_ID'])
      assert.deepEqual(changelogPropMeta.get('og:locale:alternate'), ['en_US'])
      assert.deepEqual(changelogPropMeta.get('og:image'), ['https://dartclip.app/demo/platform-demo-poster.jpg'])
      assert.deepEqual(changelogPropMeta.get('og:image:alt'), [getChangelogOgImageAlt('id')])

      const changelogLdMatches = [
        ...changelogHtml.matchAll(
          /<script type="application\/ld\+json" data-dartclip-seo="jsonld">([\s\S]*?)<\/script>/g,
        ),
      ]
      assert.equal(changelogLdMatches.length, 1)
      const parsedChangelogLd = JSON.parse(changelogLdMatches[0][1]) as Record<string, unknown>
      assert.equal(parsedChangelogLd['@type'], 'CollectionPage')
      assert.equal(parsedChangelogLd.url, 'https://dartclip.app/changelog')
      assert.equal(parsedChangelogLd.inLanguage, 'id')

      const changelogHead = await fetch(`${landing.baseUrl}${changelogPath}`, { method: 'HEAD' })
      assert.equal(changelogHead.status, 200, `HEAD ${changelogPath}`)
      assert.equal(changelogHead.headers.get('content-type'), 'text/html; charset=utf-8')
      assert.equal(Number(changelogHead.headers.get('content-length')), Buffer.byteLength(changelogHtml, 'utf8'))
      assert.equal(await changelogHead.text(), '')
    }

    const postRes = await fetch(`${landing.baseUrl}/blog/custom-cover-post`)
    assert.equal(postRes.status, 200)
    const postHtml = await postRes.text()
    const postPropMeta = extractMetaMap(postHtml, 'property')
    assert.deepEqual(postPropMeta.get('og:type'), ['article'])
    assert.deepEqual(postPropMeta.get('og:locale'), ['en_US'])
    assert.deepEqual(postPropMeta.get('og:locale:alternate'), ['id_ID'])
    assert.deepEqual(postPropMeta.get('og:image'), [`${cmsUrl}/api/media/file/custom-cover-1600x900.webp`])
    assert.deepEqual(postPropMeta.get('og:image:alt'), ['Custom 1600x900 release cover'])
    assert.equal(postPropMeta.get('og:image:width'), undefined)
    assert.equal(postPropMeta.get('og:image:height'), undefined)
    assert.equal(postPropMeta.get('og:image:type'), undefined)

    const postLdMatches = [
      ...postHtml.matchAll(
        /<script type="application\/ld\+json" data-dartclip-seo="jsonld">([\s\S]*?)<\/script>/g,
      ),
    ]
    assert.equal(postLdMatches.length, 1)
    assert.doesNotMatch(postLdMatches[0][1], /</)
    const parsedArticleLd = JSON.parse(postLdMatches[0][1]) as Record<string, unknown>
    assert.equal(parsedArticleLd['@type'], 'Article')
    assert.equal(parsedArticleLd.headline, 'Release Notes </script> Safeguard')

    const robotsRes = await fetch(`${landing.baseUrl}/robots.txt`)
    assert.equal(robotsRes.status, 200)
    assert.match(await robotsRes.text(), /Sitemap: https:\/\/dartclip\.app\/sitemap\.xml/)

    const sitemapRes = await fetch(`${landing.baseUrl}/sitemap.xml`)
    assert.equal(sitemapRes.status, 200)
    const sitemapXml = await sitemapRes.text()
    assert.match(sitemapXml, /<loc>https:\/\/dartclip\.app\/changelog<\/loc>/)
    assert.match(sitemapXml, /<loc>https:\/\/dartclip\.app\/blog\/vertical-framing-guide<\/loc>/)
    assert.doesNotMatch(sitemapXml, /hidden-draft-notes/)

    // Shared post-list cache served /llms.txt, /llms-full.txt, and /sitemap.xml from one CMS fetch.
    assert.equal(listFetchCount, 1)

    const configRes = await fetch(`${landing.baseUrl}/config.js`)
    assert.equal(configRes.status, 200)
    assert.match(await configRes.text(), /window\.__DARTCLIP_CONFIG__\s*=/)

    const assetRes = await fetch(`${landing.baseUrl}/assets/app.js`)
    assert.equal(assetRes.status, 200)
    assert.match(assetRes.headers.get('cache-control') ?? '', /immutable/)

    const missingPostRes = await fetch(`${landing.baseUrl}/blog/does-not-exist`)
    assert.equal(missingPostRes.status, 404)
    const missingPostHtml = await missingPostRes.text()
    assert.match(missingPostHtml, /noindex, nofollow/)
    assert.doesNotMatch(missingPostHtml, /application\/ld\+json/)

    const missingRouteRes = await fetch(`${landing.baseUrl}/this-page-does-not-exist`)
    assert.equal(missingRouteRes.status, 404)
    assert.equal(missingRouteRes.headers.get('content-type'), 'text/html; charset=utf-8')
    const missingRouteHtml = await missingRouteRes.text()
    assert.match(missingRouteHtml, /noindex, nofollow/)
    assert.doesNotMatch(missingRouteHtml, /application\/ld\+json/)
    assert.doesNotMatch(missingRouteHtml, /rel="canonical"/)

    assert.equal(landing.getStderr(), '')
  } finally {
    await landing.stop()
    await closeServer(mockCms)
  }
})

test('server.mjs degrades cleanly to 200 OK product-only /llms.txt and /llms-full.txt when CMS is offline', async () => {
  const closedServer = createHttpServer()
  const closedPort = await listenOnEphemeralPort(closedServer)
  await closeServer(closedServer)

  const landing = await startIsolatedLandingServer({
    CMS_URL: `http://127.0.0.1:${closedPort}`,
    SITE_URL: 'https://dartclip.app',
  })

  try {
    const llmsRes = await fetch(`${landing.baseUrl}/llms.txt`)
    assert.equal(llmsRes.status, 200)
    assert.equal(llmsRes.headers.get('content-type'), 'text/markdown; charset=utf-8')
    const llmsText = await llmsRes.text()
    assert.match(llmsText, /^# DartClip\n/)
    assert.match(llmsText, /https:\/\/dartclip\.app\/changelog/)
    assert.match(llmsText, /https:\/\/github\.com\/renarchitec\/clip-generator\/releases\/latest/)
    assert.doesNotMatch(llmsText, /\n## Blog\n/)

    const llmsFullRes = await fetch(`${landing.baseUrl}/llms-full.txt`)
    assert.equal(llmsFullRes.status, 200)
    assert.equal(llmsFullRes.headers.get('content-type'), 'text/markdown; charset=utf-8')
    const llmsFullText = await llmsFullRes.text()
    assert.match(llmsFullText, /^# DartClip: Full Product Reference\n/)
    assert.match(llmsFullText, /https:\/\/dartclip\.app\/changelog/)
    assert.ok(llmsFullText.includes(TRANSLATIONS.en.download.aiInstall.command))
    assert.doesNotMatch(llmsFullText, /\n## Published Blog Articles\n/)

    const sitemapRes = await fetch(`${landing.baseUrl}/sitemap.xml`)
    assert.equal(sitemapRes.status, 200)
    assert.equal(sitemapRes.headers.get('cache-control'), 'no-cache')
    const sitemapXml = await sitemapRes.text()
    assert.match(sitemapXml, /<loc>https:\/\/dartclip\.app\/<\/loc>/)
    assert.match(sitemapXml, /<loc>https:\/\/dartclip\.app\/blog<\/loc>/)
    assert.match(sitemapXml, /<loc>https:\/\/dartclip\.app\/changelog<\/loc>/)

    assert.equal(landing.getStderr(), '')
  } finally {
    await landing.stop()
  }
})

test('custom 404 and 500 error copy is complete across locales and server 500 fallback is self-contained without leaking internals', async () => {
  for (const [locale, copy] of Object.entries(TRANSLATIONS)) {
    const { notFound, serverError } = copy.errors
    for (const [field, value] of Object.entries(notFound)) {
      assert.ok(value.trim(), `${locale}: errors.notFound.${field}`)
    }
    for (const [field, value] of Object.entries(serverError)) {
      assert.ok(value.trim(), `${locale}: errors.serverError.${field}`)
    }
  }

  const serverModule = (await import(new URL('../../server.mjs', import.meta.url).href)) as {
    renderError500Html: () => string
    createLandingServer: (options?: {
      requestHandler?: () => Promise<void> | void
    }) => Server
  }

  const html = serverModule.renderError500Html()
  assert.match(html, /^<!doctype html>/i)
  assert.match(html, /<meta\s+name="robots"\s+content="noindex, nofollow"/i)
  assert.match(html, /DartClip/)
  assert.match(html, /00:05:00/)
  assert.match(html, /SIGNAL INTERRUPTED/)
  assert.match(html, /href="\/"/)
  assert.match(html, /window\.location\.reload\(\)/)
  assert.match(html, /dartclip-landing-theme/)
  assert.match(html, /:root\[data-theme="light"\]/)
  assert.match(html, /prefers-reduced-motion:\s*reduce/)
  assert.doesNotMatch(html, /\/assets\/|fonts\.googleapis\.com/)
  assert.doesNotMatch(html, /\u2014| -- /)
  assert.doesNotMatch(html, bannedCopy)

  const secretErrorMarker = 'SENSITIVE_DB_TOKEN_9f8e7d6c'
  const throwingServer = serverModule.createLandingServer({
    requestHandler: async () => {
      throw new Error(`Simulated failure with ${secretErrorMarker} at /internal/secret/path.mjs:42`)
    },
  })

  const origConsoleError = console.error
  const loggedLines: string[] = []
  console.error = (...args: unknown[]) => {
    loggedLines.push(args.map(String).join(' '))
  }

  const port = await listenOnEphemeralPort(throwingServer)
  try {
    const getRes = await fetch(`http://127.0.0.1:${port}/trigger-error`)
    assert.equal(getRes.status, 500)
    assert.equal(getRes.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.equal(getRes.headers.get('cache-control'), 'no-store')
    assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff')
    const getBody = await getRes.text()
    assert.equal(getBody, html)
    assert.doesNotMatch(getBody, new RegExp(secretErrorMarker))
    assert.doesNotMatch(getBody, /\/internal\/secret\/path\.mjs|Error:\s+Simulated/)

    const headRes = await fetch(`http://127.0.0.1:${port}/trigger-error`, { method: 'HEAD' })
    assert.equal(headRes.status, 500)
    assert.equal(headRes.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.equal(headRes.headers.get('cache-control'), 'no-store')
    assert.equal(Number(headRes.headers.get('content-length')), Buffer.byteLength(html, 'utf8'))
    assert.equal(await headRes.text(), '')

    assert.ok(loggedLines.length >= 2, 'logs server 500 errors to console.error')
  } finally {
    console.error = origConsoleError
    await closeServer(throwingServer)
  }
})
