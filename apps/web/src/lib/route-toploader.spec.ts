import assert from "node:assert/strict"
import {
  TOPLOADER_INITIAL_PROGRESS,
  TOPLOADER_MAX_TRICKLE_PROGRESS,
  advanceTopLoaderProgress,
  normalizeRoutePath,
  shouldStartTopLoader,
} from "./route-toploader.ts"

// Path normalization ignores trailing slashes except root
assert.equal(normalizeRoutePath("/"), "/")
assert.equal(normalizeRoutePath(""), "/")
assert.equal(normalizeRoutePath("/jobs"), "/jobs")
assert.equal(normalizeRoutePath("/jobs/"), "/jobs")
assert.equal(normalizeRoutePath("/jobs/123///"), "/jobs/123")

// Initial load (no fromLocation) should not trigger the top loader
assert.equal(shouldStartTopLoader({ toLocation: { pathname: "/" } }), false)
assert.equal(shouldStartTopLoader({}), false)

// Same-page updates (search param changes or trailing slash differences) should not trigger
assert.equal(
  shouldStartTopLoader({
    fromLocation: { pathname: "/" },
    toLocation: { pathname: "/" },
  }),
  false,
)
assert.equal(
  shouldStartTopLoader({
    fromLocation: { pathname: "/jobs" },
    toLocation: { pathname: "/jobs/" },
  }),
  false,
)

// Actual page transitions (including dynamic route params) must trigger
assert.equal(
  shouldStartTopLoader({
    fromLocation: { pathname: "/" },
    toLocation: { pathname: "/jobs" },
  }),
  true,
)
assert.equal(
  shouldStartTopLoader({
    fromLocation: { pathname: "/jobs/abc" },
    toLocation: { pathname: "/jobs/def" },
  }),
  true,
)
assert.equal(
  shouldStartTopLoader({
    fromLocation: { pathname: "/clips" },
    toLocation: { pathname: "/clips/clip-1/edit" },
  }),
  true,
)

// Trickle progress advances smoothly and caps cleanly below 100%
let progress = TOPLOADER_INITIAL_PROGRESS
for (let i = 0; i < 40; i += 1) {
  const next = advanceTopLoaderProgress(progress)
  assert.ok(next >= progress, `expected progress to be non-decreasing (${progress} -> ${next})`)
  assert.ok(next <= TOPLOADER_MAX_TRICKLE_PROGRESS, `expected progress <= ${TOPLOADER_MAX_TRICKLE_PROGRESS}, got ${next}`)
  progress = next
}
assert.equal(progress, TOPLOADER_MAX_TRICKLE_PROGRESS)
assert.equal(advanceTopLoaderProgress(Number.NaN) > 0, true)
