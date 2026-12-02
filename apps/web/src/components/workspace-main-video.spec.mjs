import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { apiUrl } from '../lib/desktop.ts'

const preview = readFileSync(new URL('./workspace-layout-preview.tsx', import.meta.url), 'utf8')
const route = readFileSync(new URL('../routes/index.tsx', import.meta.url), 'utf8')

test('main video uses panel bounds and switches between contain and cover', () => {
  assert.match(preview, /height: `\$\{middlePct\}%`/)
  assert.match(preview, /sourceVideoUrl && \([\s\S]*?<video[\s\S]*?src=\{sourceVideoUrl\}[\s\S]*?absolute inset-0 size-full.*?centerFit === "contain_blur" \? "object-contain" : "object-cover"/)
  assert.match(preview, /!sourceVideoUrl && centerFit === "contain_blur"/)
  assert.match(route, /sourceVideoUrl=\{videoSrc \|\| undefined\}/)
})

test('desktop preview resolves uploaded video and clip streams against the local API', () => {
  const previous = globalThis.window
  globalThis.window = { __DARTCLIP_DESKTOP__: { apiBaseUrl: 'http://127.0.0.1:19400/api' } }
  try {
    assert.equal(apiUrl('/media/upload-id/file'), 'http://127.0.0.1:19400/api/media/upload-id/file')
    assert.equal(apiUrl('/clips/clip-id/stream'), 'http://127.0.0.1:19400/api/clips/clip-id/stream')
  } finally {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  }
})
