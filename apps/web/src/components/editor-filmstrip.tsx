import { useEffect, useMemo, useRef } from "react"
import { useQueries } from "@tanstack/react-query"
import { mapSourceSecToProxySec } from "@/lib/clip-editor"
import { apiUrl } from "@/lib/desktop"
import {
  chooseFilmstripTier,
  computeFilmstripCellPosition,
} from "@/lib/editor-nle"
import {
  FILMSTRIP_CELL_HEIGHT,
  FILMSTRIP_CELL_WIDTH,
  FILMSTRIP_COLS,
  FILMSTRIP_ROWS,
  type EditorFilmstripSource,
  type FilmstripTier,
} from "@/lib/editor-nle-types"

const MAX_CONCURRENT_FILMSTRIP = 2
let activeFetches = 0
const waitQueue: Array<() => void> = []

function acquireSlot(signal?: AbortSignal): Promise<void> {
  if (activeFetches < MAX_CONCURRENT_FILMSTRIP) {
    activeFetches++
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const idx = waitQueue.indexOf(grant)
      if (idx >= 0) waitQueue.splice(idx, 1)
      reject(new DOMException("Aborted", "AbortError"))
    }
    const grant = () => {
      signal?.removeEventListener("abort", onAbort)
      activeFetches++
      resolve()
    }
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"))
      return
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    waitQueue.push(grant)
  })
}

function releaseSlot() {
  activeFetches = Math.max(0, activeFetches - 1)
  const next = waitQueue.shift()
  if (next) next()
}

class FilmstripTerminalError extends Error {
  status: number
  constructor(status: number) {
    super(`Filmstrip unavailable (${status})`)
    this.status = status
  }
}

class FilmstripPendingError extends Error {
  constructor() {
    super("Filmstrip page preparing")
  }
}

async function fetchFilmstripPageObjectUrl(
  source: EditorFilmstripSource,
  tier: FilmstripTier,
  page: number,
  signal?: AbortSignal,
): Promise<string> {
  await acquireSlot(signal)
  try {
    const path = `${source.url.replace(/\/$/, "")}/${tier}/${page}`
    const response = await fetch(apiUrl(path), {
      credentials: "same-origin",
      signal,
    })
    if (response.status === 202) {
      throw new FilmstripPendingError()
    }
    if (response.status === 404 || response.status === 503 || !response.ok) {
      throw new FilmstripTerminalError(response.status)
    }
    const blob = await response.blob()
    if (!blob.size) {
      throw new FilmstripTerminalError(503)
    }
    return URL.createObjectURL(blob)
  } finally {
    releaseSlot()
  }
}

const SLOT_TARGET_PX = 76

type FilmstripSlot = {
  index: number
  leftPx: number
  widthPx: number
  localTimeSec: number
  page: number
  col: number
  row: number
}

export function EditorFilmstripTrack({
  clipId,
  source,
  segmentWidthPx,
  segmentLeftPx,
  sourceStartSec,
  sourceDurationSec,
  scrollLeft,
  viewportWidth,
  staticImageUrl,
  disabled = false,
}: {
  clipId: string
  source?: EditorFilmstripSource | null
  segmentWidthPx: number
  segmentLeftPx: number
  sourceStartSec: number
  sourceDurationSec: number
  scrollLeft: number
  viewportWidth: number
  staticImageUrl?: string | null
  disabled?: boolean
}) {
  const createdUrlsRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    const urls = createdUrlsRef.current
    return () => {
      for (const u of urls) URL.revokeObjectURL(u)
      urls.clear()
    }
  }, [source?.sourceKey])

  const safeWidth = Math.max(1, segmentWidthPx)
  const safeDur = Math.max(0.05, sourceDurationSec)
  const pxPerSourceSecond = safeWidth / safeDur
  const tier = chooseFilmstripTier(pxPerSourceSecond)

  const { visibleSlots, pagesToFetch, lowerTierPages } = useMemo(() => {
    if (!source || staticImageUrl || disabled || safeWidth < 20) {
      return { visibleSlots: [] as FilmstripSlot[], pagesToFetch: [] as number[], lowerTierPages: [] as number[] }
    }
    const slotCount = Math.max(1, Math.min(240, Math.ceil(safeWidth / SLOT_TARGET_PX)))
    const slotWidth = safeWidth / slotCount
    const overscanPx = SLOT_TARGET_PX * 2
    const visStart = scrollLeft - overscanPx
    const visEnd = scrollLeft + Math.max(viewportWidth, 320) + overscanPx

    const slots: FilmstripSlot[] = []
    const visiblePageSet = new Set<number>()
    const lowerPageSet = new Set<number>()

    for (let i = 0; i < slotCount; i++) {
      const localLeft = i * slotWidth
      const absLeft = segmentLeftPx + localLeft
      const absRight = absLeft + slotWidth
      if (absRight < visStart || absLeft > visEnd) continue
      const centerFraction = (i + 0.5) / slotCount
      const absSourceSec = sourceStartSec + centerFraction * safeDur
      const localTimeSec = source.segmentMap?.length
        ? mapSourceSecToProxySec(source.segmentMap, source.originSec, absSourceSec)
        : absSourceSec - source.originSec
      const pos = computeFilmstripCellPosition(localTimeSec, tier, source.durationSec)
      slots.push({
        index: i,
        leftPx: localLeft,
        widthPx: slotWidth,
        localTimeSec,
        page: pos.page,
        col: pos.col,
        row: pos.row,
      })
      visiblePageSet.add(pos.page)
      if (tier > 1) {
        const fallbackPos = computeFilmstripCellPosition(localTimeSec, 1, source.durationSec)
        lowerPageSet.add(fallbackPos.page)
      }
    }

    const sortedVisible = Array.from(visiblePageSet).sort((a, b) => a - b)
    const maxPage = Math.max(
      0,
      Math.floor(Math.max(0, source.durationSec - 0.001) * tier / 24),
    )
    const withAdjacent = new Set<number>(sortedVisible)
    if (sortedVisible.length > 0) {
      const nextPage = sortedVisible[sortedVisible.length - 1] + 1
      if (nextPage <= maxPage) withAdjacent.add(nextPage)
    }

    return {
      visibleSlots: slots,
      pagesToFetch: Array.from(withAdjacent).sort((a, b) => a - b),
      lowerTierPages: Array.from(lowerPageSet).sort((a, b) => a - b),
    }
  }, [
    disabled,
    safeDur,
    safeWidth,
    scrollLeft,
    segmentLeftPx,
    source,
    sourceStartSec,
    staticImageUrl,
    tier,
    viewportWidth,
  ])

  const queries = useQueries({
    queries: source
      ? pagesToFetch.map((page) => ({
          queryKey: ["editor-filmstrip", clipId, source.sourceKey, tier, page] as const,
          queryFn: async ({ signal }: { signal?: AbortSignal }) => {
            const url = await fetchFilmstripPageObjectUrl(source, tier, page, signal)
            createdUrlsRef.current.add(url)
            return url
          },
          staleTime: 10 * 60 * 1000,
          gcTime: 15 * 60 * 1000,
          retry: (failureCount: number, error: unknown) => {
            if (error instanceof FilmstripTerminalError) return false
            if (error instanceof FilmstripPendingError) return failureCount < 6
            return false
          },
          retryDelay: (attempt: number) => Math.min(4000, 1000 * Math.pow(2, attempt)),
          refetchOnWindowFocus: false,
        }))
      : [],
  })

  // Keep already-cached tier-1 strips available while a denser tier loads.
  const fallbackQueries = useQueries({
    queries:
      source && tier > 1
        ? lowerTierPages.map((page) => ({
            queryKey: ["editor-filmstrip", clipId, source.sourceKey, 1 as FilmstripTier, page] as const,
            queryFn: async ({ signal }: { signal?: AbortSignal }) => {
              const url = await fetchFilmstripPageObjectUrl(source, 1, page, signal)
              createdUrlsRef.current.add(url)
              return url
            },
            enabled: false,
            staleTime: 10 * 60 * 1000,
          }))
        : [],
  })

  const pageUrlMap = useMemo(() => {
    const map = new Map<number, string>()
    pagesToFetch.forEach((page, i) => {
      const data = queries[i]?.data
      if (typeof data === "string") map.set(page, data)
    })
    return map
  }, [pagesToFetch, queries])

  const fallbackUrlMap = useMemo(() => {
    const map = new Map<number, string>()
    lowerTierPages.forEach((page, i) => {
      const data = fallbackQueries[i]?.data
      if (typeof data === "string") map.set(page, data)
    })
    return map
  }, [lowerTierPages, fallbackQueries])

  if (staticImageUrl) {
    return (
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 overflow-hidden opacity-85"
        style={{
          backgroundImage: `url("${staticImageUrl}")`,
          backgroundRepeat: "repeat-x",
          backgroundSize: "auto 100%",
          backgroundPosition: "left center",
        }}
      />
    )
  }

  if (!source || visibleSlots.length === 0) {
    return null
  }

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden"
    >
      {visibleSlots.map((slot) => {
        let spriteUrl = pageUrlMap.get(slot.page)
        let col = slot.col
        let row = slot.row
        if (!spriteUrl && tier > 1) {
          const fb = computeFilmstripCellPosition(slot.localTimeSec, 1, source.durationSec)
          const fbUrl = fallbackUrlMap.get(fb.page)
          if (fbUrl) {
            spriteUrl = fbUrl
            col = fb.col
            row = fb.row
          }
        }
        if (!spriteUrl) return null
        const posX = FILMSTRIP_COLS > 1 ? (col / (FILMSTRIP_COLS - 1)) * 100 : 0
        const posY = FILMSTRIP_ROWS > 1 ? (row / (FILMSTRIP_ROWS - 1)) * 100 : 0
        return (
          <div
            key={slot.index}
            className="absolute inset-y-0 border-r border-black/25 last:border-r-0"
            style={{
              left: `${slot.leftPx}px`,
              width: `${Math.ceil(slot.widthPx) + 1}px`,
              backgroundImage: `url("${spriteUrl}")`,
              backgroundSize: `${FILMSTRIP_COLS * 100}% ${FILMSTRIP_ROWS * 100}%`,
              backgroundPosition: `${posX}% ${posY}%`,
              backgroundRepeat: "no-repeat",
              aspectRatio: `${FILMSTRIP_CELL_WIDTH} / ${FILMSTRIP_CELL_HEIGHT}`,
            }}
          />
        )
      })}
    </div>
  )
}
