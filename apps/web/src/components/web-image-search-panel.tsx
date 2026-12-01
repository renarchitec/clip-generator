import { useEffect, useId, useRef, useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Globe, ImageIcon, Link2, LoaderCircle, Search } from "lucide-react"
import { importWebImage, searchWebImages } from "@/lib/api"
import type {
  MediaAssetResponse,
  WebImageOrientation,
  WebImageResult,
  WebImageSearchSource,
} from "@/lib/split-screen"
import { useSplitText } from "./media-source-picker"
import { Button } from "./ui/button"
import { Input } from "./ui/input"

type Props = {
  initialQuery?: string
  orientation?: WebImageOrientation
  onSelect: (asset: MediaAssetResponse) => void
}

function ResultTile({
  item,
  busy,
  importing,
  onPick,
}: {
  item: WebImageResult
  busy: boolean
  importing: boolean
  onPick: () => void
}) {
  const [src, setSrc] = useState(item.thumbnailUrl || item.imageUrl)
  const [broken, setBroken] = useState(false)

  return (
    <button
      type="button"
      disabled={busy}
      onClick={onPick}
      title={item.title}
      data-testid={`web-image-result-${item.id}`}
      className="group relative flex flex-col overflow-hidden rounded-md border border-border/70 bg-background text-left transition-colors hover:border-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60"
    >
      <div className="relative aspect-video w-full overflow-hidden bg-secondary/40">
        {!broken ? (
          <img
            src={src}
            alt={item.title}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => {
              if (src !== item.imageUrl) {
                setSrc(item.imageUrl)
              } else {
                setBroken(true)
              }
            }}
            className="size-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
          />
        ) : (
          <div className="grid size-full place-items-center text-muted-foreground">
            <ImageIcon aria-hidden="true" className="size-5" />
          </div>
        )}
        {item.width && item.height && (
          <span className="pointer-events-none absolute right-1 top-1 rounded bg-black/70 px-1 py-0.5 font-mono text-[9px] tabular-nums text-white">
            {item.width}×{item.height}
          </span>
        )}
        {importing && (
          <div className="absolute inset-0 grid place-items-center bg-background/75 backdrop-blur-[1px]">
            <LoaderCircle aria-hidden="true" className="size-5 animate-spin text-accent" />
          </div>
        )}
      </div>
      <div className="min-w-0 px-1.5 py-1">
        <p className="truncate text-[11px] font-medium text-foreground">{item.title}</p>
        <p className="truncate text-[10px] text-muted-foreground">
          {item.sourceDomain || item.provider}
        </p>
      </div>
    </button>
  )
}

export function WebImageSearchPanel({
  initialQuery = "",
  orientation = "landscape",
  onSelect,
}: Props) {
  const t = useSplitText()
  const client = useQueryClient()
  const searchInputId = useId()
  const urlInputId = useId()
  const [query, setQuery] = useState(initialQuery)
  const [source, setSource] = useState<WebImageSearchSource>("auto")
  const [directUrl, setDirectUrl] = useState("")
  const [importingId, setImportingId] = useState<string | null>(null)
  const autoRanRef = useRef<string | null>(null)

  const search = useMutation({
    mutationFn: (vars: { q: string; src: WebImageSearchSource }) =>
      searchWebImages({
        query: vars.q,
        orientation,
        source: vars.src,
        limit: 12,
      }),
  })

  const importAsset = useMutation({
    mutationFn: (vars: { id: string; url: string; fallbackUrl?: string; name?: string }) =>
      importWebImage({
        url: vars.url,
        fallbackUrl: vars.fallbackUrl,
        name: vars.name,
      }),
    onMutate: (vars) => {
      setImportingId(vars.id)
    },
    onSuccess: (asset) => {
      void client.invalidateQueries({ queryKey: ["media"] })
      setDirectUrl("")
      onSelect(asset)
    },
    onSettled: () => {
      setImportingId(null)
    },
  })

  useEffect(() => {
    const trimmed = initialQuery.trim()
    if (!trimmed || autoRanRef.current === trimmed) return
    autoRanRef.current = trimmed
    setQuery(trimmed)
    search.mutate({ q: trimmed, src: "auto" })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialQuery])

  const runSearch = (nextSource: WebImageSearchSource = source) => {
    const trimmed = query.trim()
    if (!trimmed) return
    importAsset.reset()
    search.mutate({ q: trimmed, src: nextSource })
  }

  const busy = importAsset.isPending
  const results = search.data?.results ?? []
  const validDirectUrl = /^https?:\/\/.+/i.test(directUrl.trim())

  return (
    <div className="space-y-2 border-t border-border/70 pt-2">
      <div className="flex items-center gap-1.5">
        <label htmlFor={searchInputId} className="sr-only">
          {t.searchWebImage}
        </label>
        <Input
          id={searchInputId}
          value={query}
          maxLength={200}
          disabled={busy}
          placeholder={t.webSearchPlaceholder}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && query.trim() && !search.isPending && !busy) {
              event.preventDefault()
              runSearch()
            }
          }}
          className="h-8 text-xs"
        />
        <Button
          type="button"
          size="sm"
          disabled={!query.trim() || search.isPending || busy}
          onClick={() => runSearch()}
          className="h-8 shrink-0 gap-1 px-2.5 text-xs"
        >
          {search.isPending ? (
            <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
          ) : (
            <Search aria-hidden="true" className="size-3.5" />
          )}
          <span>{t.webSearchAction}</span>
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div role="group" aria-label={t.searchWebImage} className="inline-flex items-center gap-1">
          {(
            [
              { id: "auto", label: t.webSearchSourceAll },
              { id: "wikimedia", label: t.webSearchSourceWikimedia },
            ] as const
          ).map((opt) => (
            <Button
              key={opt.id}
              type="button"
              size="sm"
              variant={source === opt.id ? "secondary" : "ghost"}
              aria-pressed={source === opt.id}
              disabled={search.isPending || busy}
              onClick={() => {
                setSource(opt.id)
                if (query.trim()) runSearch(opt.id)
              }}
              className={`h-6 px-2 text-[11px] ${
                source === opt.id ? "border border-accent/50 bg-accent/15 text-foreground" : "text-muted-foreground"
              }`}
            >
              <Globe aria-hidden="true" className="mr-1 size-3" />
              {opt.label}
            </Button>
          ))}
        </div>
        {importAsset.isPending && (
          <span role="status" className="text-[11px] text-muted-foreground">
            {t.importingImage}
          </span>
        )}
      </div>

      {search.isPending && results.length === 0 && (
        <div role="status" className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
          <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
          <span>{t.working}</span>
        </div>
      )}

      {search.isError && (
        <p role="alert" className="text-xs text-destructive">
          {search.error.message || t.failed}
        </p>
      )}

      {importAsset.isError && (
        <p role="alert" className="text-xs text-destructive">
          {importAsset.error.message || t.failed}
        </p>
      )}

      {!search.isPending && search.isSuccess && results.length === 0 && (
        <p className="py-4 text-center text-xs text-muted-foreground">{t.webSearchEmpty}</p>
      )}

      {!search.isPending && !search.isSuccess && !search.isError && (
        <p className="text-[11px] text-muted-foreground">{t.webSearchHint}</p>
      )}

      {results.length > 0 && (
        <div
          data-testid="web-image-results-grid"
          className="grid max-h-64 grid-cols-2 gap-2 overflow-y-auto pr-0.5"
        >
          {results.map((item) => (
            <ResultTile
              key={item.id}
              item={item}
              busy={busy}
              importing={importingId === item.id}
              onPick={() =>
                importAsset.mutate({
                  id: item.id,
                  url: item.imageUrl,
                  fallbackUrl: item.thumbnailUrl,
                  name: item.title,
                })
              }
            />
          ))}
        </div>
      )}

      <div className="flex items-center gap-1.5 border-t border-border/60 pt-2">
        <label htmlFor={urlInputId} className="sr-only">
          {t.importImageUrl}
        </label>
        <Input
          id={urlInputId}
          type="url"
          value={directUrl}
          maxLength={2048}
          disabled={busy}
          placeholder={t.webImageUrlPlaceholder}
          onChange={(event) => setDirectUrl(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && validDirectUrl && !busy) {
              event.preventDefault()
              importAsset.mutate({ id: "direct-url", url: directUrl.trim() })
            }
          }}
          className="h-8 text-xs"
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!validDirectUrl || busy}
          onClick={() => importAsset.mutate({ id: "direct-url", url: directUrl.trim() })}
          className="h-8 shrink-0 gap-1 px-2 text-xs"
        >
          {importingId === "direct-url" ? (
            <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
          ) : (
            <Link2 aria-hidden="true" className="size-3.5" />
          )}
          <span>{t.importImageUrl}</span>
        </Button>
      </div>
    </div>
  )
}
