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

test('renders single global TikTok split layout without platform or device switchers', () => {
  const html = renderToStaticMarkup(
    h(component.PreviewFrame, {
      stage: h('video', { src: '/api/clips/example/stream' }),
      sidebar: h('div', { 'data-testid': 'details' }, 'Clip caption & actions'),
    }),
  )

  assert.ok(html.includes('data-preview-layout="tiktok"'))
  assert.ok(html.includes('data-preview-stage="video"'))
  assert.ok(html.includes('data-preview-details'))
  assert.equal((html.match(/<video\b/g) ?? []).length, 1, 'video stays mounted once')
  assert.ok(html.includes('/api/clips/example/stream'))
  assert.ok(html.includes('Clip caption &amp; actions'))

  // No platform or device switchers remain.
  for (const marker of ['data-platform-switch=', 'Preview platform', 'Preview device', 'Clip preview', 'Mobile', 'Desktop']) {
    assert.ok(!html.includes(marker), `unexpected switcher markup: ${marker}`)
  }
})

test('omits sidebar container when no sidebar is passed', () => {
  const html = renderToStaticMarkup(
    h(component.PreviewFrame, {
      stage: h('video', { src: '/api/clips/example/stream' }),
    }),
  )

  assert.ok(html.includes('data-preview-stage="video"'))
  assert.ok(!html.includes('data-preview-details'))
})
