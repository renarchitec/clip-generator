import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import ts from 'typescript'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// Run the isolated TSX component with the existing Node test tooling.
const source = readFileSync(new URL('./preview-frame.tsx', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
const component = {}
new Function('require', 'exports', outputText)(createRequire(import.meta.url), component)

const cases = [
  {
    platform: 'TikTok', key: 'tiktok', tab: 'For You', layout: 'tiktok-web',
    chrome: ['tiktok-top-bar', 'tiktok-action-rail', 'tiktok-caption'],
    details: ['Following', 'Original sound · DraftClip'],
    webDetails: ['data-tiktok-suggestion', 'Suggested creators'],
  },
  {
    platform: 'Instagram Reels', key: 'instagram', tab: 'Reels', layout: 'reels-web',
    chrome: ['instagram-top-bar', 'instagram-action-rail', 'instagram-caption'],
    details: [dataLogo('instagram'), 'Original audio · DraftClip', 'Follow'],
    webDetails: ['data-reels-feed', 'data-reel-tile'],
  },
  {
    platform: 'YouTube Shorts', key: 'youtube', tab: 'Shorts', layout: 'shorts-web',
    chrome: ['youtube-top-bar', 'youtube-action-rail', 'youtube-caption'],
    details: [dataLogo('youtube'), '#FF0033', 'Subscribe'],
    webDetails: ['data-shorts-upnext', 'Up next'],
  },
]

function dataLogo(key) { return `data-logo="${key}"` }

function platformButton(html, key) {
  const match = html.match(new RegExp(`<button[^>]*data-platform-switch="${key}"[^>]*>[\\s\\S]*?</button>`))
  assert.ok(match, `missing platform switch button for ${key}`)
  return match[0]
}

function visibleText(markup) { return markup.replace(/<[^>]*>/g, '').trim() }

for (const entry of cases) {
  for (const device of ['Mobile', 'Desktop']) test(`${entry.platform} / ${device}`, () => {
    const html = renderToStaticMarkup(h(component.PreviewFrame, { platform: entry.platform, device }, h('video', { src: '/api/clips/example/stream' })))

    assert.ok(html.includes(`data-preview-platform="${entry.key}"`))
    assert.ok(html.includes(`data-preview-device="${device.toLowerCase()}"`))
    assert.equal((html.match(/<video\b/g) ?? []).length, 1)
    assert.ok(html.includes('/api/clips/example/stream'))
    assert.ok(html.includes(`data-chrome="${entry.key}-stage"`))
    assert.ok(html.includes(`sm:w-[${device === 'Desktop' ? '780px' : '420px'}]`))

    // Device switcher stays textual; platform switcher is logo-only with accessible names.
    assert.match(html, new RegExp(`aria-pressed="true"[^>]*>${device}</button>`))
    assert.equal((html.match(/aria-pressed="true"/g) ?? []).length, 2)
    for (const option of cases) {
      const button = platformButton(html, option.key)
      assert.ok(button.includes(`aria-label="${option.platform}"`), button)
      assert.ok(button.includes(`title="${option.platform}"`), button)
      assert.match(button, new RegExp(dataLogo(option.key)))
      assert.equal(visibleText(button), '', `platform switch button for ${option.key} must be icon-only`)
      assert.ok(button.includes(option.key === entry.key ? 'aria-pressed="true"' : 'aria-pressed="false"'))
    }

    // Every platform gets its own chrome, not just a different label.
    for (const marker of entry.chrome) assert.ok(html.includes(`data-chrome="${marker}"`), `missing ${marker}`)
    for (const other of cases) {
      if (other === entry) continue
      assert.ok(!html.includes(`data-chrome="${other.key}-stage"`), `${other.key} chrome leaked into ${entry.key}`)
    }
    for (const detail of entry.details) assert.ok(html.includes(detail), `missing ${detail}`)
    assert.ok(html.includes(entry.tab))

    if (device === 'Desktop') {
      assert.ok(html.includes(`data-web-layout="${entry.layout}"`))
      for (const detail of entry.webDetails) assert.ok(html.includes(detail), `missing ${detail}`)
      assert.ok(html.includes('aspect-[9/16]'))
      assert.ok(html.includes('Suggested creators') === (entry.key === 'tiktok'))
      assert.ok(html.includes('data-reels-feed') === (entry.key === 'instagram'))
      assert.ok(html.includes('data-shorts-upnext') === (entry.key === 'youtube'))
    } else {
      assert.ok(!html.includes('data-web-layout='))
    }
  })
}

test('desktop web layouts are distinct', () => {
  const layouts = cases.map((entry) => renderToStaticMarkup(h(component.PreviewFrame, {
    platform: entry.platform, device: 'Desktop',
  }, h('video', { src: '/api/clips/example/stream' }))))
  assert.equal(new Set(layouts).size, 3)
  assert.deepEqual(new Set(cases.map((entry) => entry.layout)).size, 3)
})
