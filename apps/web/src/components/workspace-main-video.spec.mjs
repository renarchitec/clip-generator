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
  assert.match(route, /sourceVideoUrl=\{videoSrc \|\| cropSourcePreview\.video\?\.url \|\| undefined\}/)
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

test('layered primary panel renders from one hidden video + canvas sized to pixel seam metrics', () => {
  assert.match(preview, /function WorkspaceLayeredPrimaryVideo[\s\S]*?<video[\s\S]*?<LayeredFreeCropCanvas/)
  assert.equal((preview.match(/<LayeredFreeCropCanvas/g) ?? []).length, 1)
  assert.match(preview, /panelMetrics\.middleStylePct/)
  assert.match(preview, /data-testid="split-primary-free-canvas-toggle"[\s\S]*?aria-pressed=/)
  assert.match(route, /data-testid="inspector-split-free-canvas-toggle"[\s\S]*?aria-pressed=/)
  // Clearing layered mode on Split Screen restores stored primaryFit (never rewrites it).
  assert.match(route, /form\.setFieldValue\("freeCrop", null\)\s*\n\s*setReframe\("center_crop"\)/)
  // Layered 3-panel banner slots and seam handles use pixel-derived panelMetrics; passive playback + shared Tooltip exist.
  assert.match(preview, /panelMetrics\.topStylePct/)
  assert.match(preview, /panelMetrics\.bottomStylePct/)
  assert.match(preview, /data-testid="layered-primary-play-toggle"/)
  assert.doesNotMatch(preview, /data-testid="split-primary-free-canvas-toggle"\s*\n\s*title=/)
  // Read-only narrow-viewport Source/Canvas switch and Job Details Split Screen bounds.
  const monitor = readFileSync(new URL('./free-crop-monitor.tsx', import.meta.url), 'utf8')
  const jobRoute = readFileSync(new URL('../routes/jobs.$jobId.tsx', import.meta.url), 'utf8')
  assert.match(monitor, /!onChange && "@min-\[420px\]\/crop:hidden"/)
  assert.match(jobRoute, /<WorkspaceLayoutPreview/)
})
