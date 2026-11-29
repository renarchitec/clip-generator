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
  { platform: 'TikTok', key: 'tiktok' },
  { platform: 'Instagram Reels', key: 'instagram' },
  { platform: 'YouTube Shorts', key: 'youtube' },
]

function platformButton(html, key) {
  const match = html.match(new RegExp(`<button[^>]*data-platform-switch="${key}"[^>]*>[\\s\\S]*?</button>`))
  assert.ok(match, `missing platform switch button for ${key}`)
  return match[0]
}

function visibleText(markup) { return markup.replace(/<[^>]*>/g, '').trim() }

for (const entry of cases) {
  for (const device of ['Mobile', 'Desktop']) test(`${entry.platform} / ${device}`, () => {
    const html = renderToStaticMarkup(h(component.PreviewFrame, { platform: entry.platform, device }, h('video', { src: '/api/clips/example/stream' })))

    // One shared, simple frame: only the logo and device change.
    assert.ok(html.includes(`data-preview-platform="${entry.key}"`))
    assert.ok(html.includes(`data-preview-device="${device.toLowerCase()}"`))
    assert.equal((html.match(/<video\b/g) ?? []).length, 1, 'child video stays mounted')
    assert.ok(html.includes('/api/clips/example/stream'))
    assert.ok(html.includes(device === 'Desktop' ? 'sm:w-[780px]' : 'sm:w-[420px]'))

    // Device switcher keeps text; platform switcher is logo-only with accessible names.
    assert.match(html, new RegExp(`aria-pressed="true"[^>]*>${device}</button>`))
    assert.equal((html.match(/aria-pressed="true"/g) ?? []).length, 2)
    for (const option of cases) {
      const button = platformButton(html, option.key)
      assert.ok(button.includes(`aria-label="${option.platform}"`), button)
      assert.ok(button.includes(`title="${option.platform}"`), button)
      assert.ok(button.includes(`data-logo="${option.key}"`), button)
      assert.equal(visibleText(button), '', `platform switch button for ${option.key} must be icon-only`)
      assert.ok(button.includes(option.key === entry.key ? 'aria-pressed="true"' : 'aria-pressed="false"'))
    }

    // No per-platform native chrome or web layouts were reintroduced.
    for (const marker of ['data-chrome=', 'data-web-layout=', 'Suggested creators', 'Up next', 'Original sound', 'Following']) {
      assert.ok(!html.includes(marker), `unexpected busy chrome: ${marker}`)
    }

    if (device === 'Desktop') {
      assert.ok(html.includes('data-preview-info'), 'desktop has a minimal side info rail')
      assert.ok(html.includes('aspect-[9/16]'), 'desktop stage is a centered 9:16 player')
      assert.ok(html.includes(`data-logo="${entry.key}"`))
    } else {
      assert.ok(!html.includes('data-preview-info'), 'mobile stays edge-to-edge')
      assert.ok(!html.includes('aspect-[9/16]'))
    }
  })
}

test('desktop frame is shared across platforms', () => {
  const layouts = cases.map((entry) => renderToStaticMarkup(h(component.PreviewFrame, {
    platform: entry.platform, device: 'Desktop',
  }, h('video', { src: '/api/clips/example/stream' }))))
  for (const html of layouts) {
    assert.ok(html.includes('data-preview-info'))
    assert.ok(html.includes('aspect-[9/16]'))
    assert.ok(!html.includes('data-web-layout='))
  }
})
