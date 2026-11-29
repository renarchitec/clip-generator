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
for (const [platform, feed] of [['TikTok', 'For You'], ['Instagram Reels', 'Friends'], ['YouTube Shorts', 'Subscriptions']]) {
  for (const device of ['Mobile', 'Desktop']) test(`${platform} / ${device}`, () => {
    const html = renderToStaticMarkup(h(component.PreviewFrame, { platform, device }, h('video', { src: '/api/clips/example/stream' })))
    for (const selected of [platform, device]) assert.match(html, new RegExp(`aria-pressed="true"[^>]*>${selected}</button>`))
    assert.equal((html.match(/aria-pressed="true"/g) ?? []).length, 2)
    assert.ok(html.includes(feed))
    assert.ok(html.includes(device === 'Desktop' ? 'sm:w-[780px]' : 'sm:w-[420px]'))
    assert.ok(html.includes('/api/clips/example/stream'))
  })
}
