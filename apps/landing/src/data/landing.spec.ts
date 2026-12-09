import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { test } from 'node:test'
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
import { buildArticleSeo, formatPostSeoTitle } from '../lib/seo.ts'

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

for (const [name, data] of Object.entries({ id: TRANSLATIONS.id, en: TRANSLATIONS.en, studioPresets, siteConfig: SITE_CONFIG })) {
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
    assert.ok(copy.blog.metaTitle.trim(), `${locale}: blog metaTitle`)
    assert.ok(copy.blog.emptyTitle.trim(), `${locale}: blog emptyTitle`)
    assert.ok(copy.blog.notFoundPostTitle.trim(), `${locale}: blog notFoundPostTitle`)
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
  assert.equal(isSafeUrl('mailto:team@rencraft.site', true), true)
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

  const unsafeCanonicalSeo = buildArticleSeo(
    { ...samplePost, canonicalUrl: 'javascript:alert(1)', meta: { title: 'Judul Meta | DartClip' } },
    'id',
    'Fallback',
  )
  assert.equal(unsafeCanonicalSeo.canonicalUrl, 'https://dartclip.app/blog/rilis-awal')
  assert.equal(unsafeCanonicalSeo.title, 'Judul Meta | DartClip')
})
