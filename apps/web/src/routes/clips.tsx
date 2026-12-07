import { useRuntime } from "@/lib/use-runtime"
import { CLIP_SORT_OPTIONS, parseClipSort, rankClips, type ClipSort } from "@clipper/shared"
import { createFileRoute, Link, redirect } from "@tanstack/react-router"
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronDown, FolderInput, Inbox, Layers, ListChecks, LoaderCircle, RefreshCw, Search, Trash2, X } from "lucide-react"
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { toast } from "sonner"
import { Alert, AlertDescription } from "@/components/ui/alert"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from "@/components/ui/drawer"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination"
import { Skeleton } from "@/components/ui/skeleton"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { WorkspaceShell } from "@/components/chrome"
import { WorkspaceBadge } from "@/components/workspace-switcher"
import { useIsMobile } from "@/hooks/use-mobile"
import { useSidebarState } from "@/lib/sidebar"
import {
  matchesWorkspaceFilter,
  useWorkspaces,
  WORKSPACE_UNCATEGORIZED,
  workspaceColorDotClass,
  workspaceIconComponent,
} from "@/lib/workspaces"
import { invalidatePublicationSummaries, useDesktopClipPublications } from "@/hooks/use-desktop-clip-publications"
import { useActiveEditorRenders } from "@/hooks/use-editor-renders"
import {
  api,
  bulkDeleteClips,
  bulkMoveClipsWorkspace,
  CLIP_BULK_MAX,
  CLIP_MERGE_MAX,
  CLIP_MERGE_MIN,
  linkedRemoteClipId,
  refreshBulkPublicationMetrics,
  workspacesKey,
  type PaginatedClipsResponse,
  type User,
} from "@/lib/api"
import { getCurrentUser } from "@/lib/auth"
import {
  CLIPS_PAGE_SIZE,
  clipsPageRange,
  collectClipPages,
  parseClipsPageParam,
  resolvePageJump,
} from "@/lib/clips-pagination"
import { getPublishSession, getPublishSessionRevision, subscribePublishSession } from "@/lib/desktop"
import { relativeAge, sourceLabel } from "@/lib/format"
import { useLanguage, useT } from "@/lib/i18n"
import { cn } from "@/lib/utils"
import { ClipCard, ClipCardGrid, ClipFeedContext, ClipFeedProvider } from "@/components/clip-card"
import { EditorRenderPlaceholderCard } from "@/components/job-assembly"
import { MergeClipsDialog } from "@/components/merge-clips-dialog"

type ClipsSearch = { page?: number; sort?: ClipSort }

function clipsSearch(page: number, sort: ClipSort): ClipsSearch {
  return { ...(page > 1 ? { page } : {}), ...(sort !== "newest" ? { sort } : {}) }
}

function clipsHref(page: number, sort: ClipSort) {
  const search = new URLSearchParams()
  if (page > 1) search.set("page", String(page))
  if (sort !== "newest") search.set("sort", sort)
  return search.size ? `/clips?${search}` : "/clips"
}

export const Route = createFileRoute("/clips")({
  validateSearch: (search: Record<string, unknown>): ClipsSearch =>
    clipsSearch(parseClipsPageParam(search.page) ?? 1, parseClipSort(search.sort)),
  beforeLoad: async ({ location }) => {
    const user = await getCurrentUser()
    if (!user) throw redirect({ to: "/login", search: { redirect: location.href } })
    return { user }
  },
  component: ClipsPage,
})

function ClipsPage() {
  const { user } = Route.useRouteContext() as { user: User }
  const { page: searchPage, sort = "newest" } = Route.useSearch()
  const navigate = Route.useNavigate()
  const page = searchPage ?? 1
  const t = useT()
  const locale = useLanguage().language === "id" ? "id" : "en"
  const [search, setSearch] = useState("")
  const [debouncedSearch, setDebouncedSearch] = useState("")
  const [pageInput, setPageInput] = useState(String(page))
  const [selectionMode, setSelectionMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [moveMenuOpen, setMoveMenuOpen] = useState(false)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [mergeDialogOpen, setMergeDialogOpen] = useState(false)
  const isDemo = user.role === "demo"
  const searchRef = useRef<HTMLInputElement>(null)
  const client = useQueryClient()
  const { isDesktop, publishEnabled } = useRuntime()
  useSyncExternalStore(subscribePublishSession, getPublishSessionRevision, () => 0)
  const desktopSort = isDesktop && sort !== "newest" && publishEnabled && Boolean(getPublishSession())
  const { hydrated, effectiveWorkspaceId, activeWorkspace, setActiveWorkspaceId, workspaces, workspacesById } = useWorkspaces()
  const prevWorkspaceIdRef = useRef<string | null>(null)

  useEffect(() => {
    if (!hydrated) return
    if (prevWorkspaceIdRef.current === null) {
      prevWorkspaceIdRef.current = effectiveWorkspaceId
      return
    }
    if (prevWorkspaceIdRef.current === effectiveWorkspaceId) return
    prevWorkspaceIdRef.current = effectiveWorkspaceId
    if (page !== 1) {
      void navigate({ search: clipsSearch(1, sort), replace: true })
    }
  }, [hydrated, effectiveWorkspaceId, page, sort, navigate])

  useEffect(() => {
    const trimmed = search.trim()
    const timer = window.setTimeout(() => setDebouncedSearch(trimmed), 250)
    return () => window.clearTimeout(timer)
  }, [search])

  const fetchPage = (page: number, limit: number, signal: AbortSignal, sort: ClipSort = "newest") => {
    const qs = new URLSearchParams({ page: String(page), limit: String(limit) })
    if (debouncedSearch) qs.set("search", debouncedSearch)
    if (effectiveWorkspaceId !== "all") qs.set("workspaceId", effectiveWorkspaceId)
    if (sort !== "newest") qs.set("sort", sort)
    return api<PaginatedClipsResponse>(`/clips?${qs.toString()}`, { signal })
  }
  const filters = { search: debouncedSearch, workspaceId: effectiveWorkspaceId }
  const clips = useQuery({
    queryKey: ["clips", "recent", "list", { ...filters, page, sort: isDesktop ? "newest" : sort }],
    queryFn: ({ signal }) => fetchPage(page, CLIPS_PAGE_SIZE, signal, isDesktop ? "newest" : sort),
    enabled: hydrated && !desktopSort,
    placeholderData: keepPreviousData,
  })
  const desktopClips = useQuery({
    queryKey: ["clips", "recent", "desktop-ranking", filters],
    queryFn: ({ signal }) => collectClipPages((page) => fetchPage(page, 48, signal)),
    enabled: hydrated && desktopSort,
  })
  const desktopPublications = useDesktopClipPublications(desktopSort ? desktopClips.data ?? [] : [])
  const desktopPage = useMemo(() => {
    if (!desktopSort || !desktopClips.data || desktopPublications.isPending) return undefined
    const summaries = desktopPublications.data
    const ranked = rankClips(desktopClips.data, sort, (clip) => {
      const id = linkedRemoteClipId(clip)
      return id ? summaries?.[id] : undefined
    })
    const total = ranked.length
    const limit = CLIPS_PAGE_SIZE
    const totalPages = Math.max(1, Math.ceil(total / limit))
    const current = Math.min(page, totalPages)
    return { items: ranked.slice((current - 1) * limit, current * limit), total, page: current, limit, totalPages }
  }, [desktopSort, desktopClips.data, desktopPublications.data, desktopPublications.isPending, page, sort])
  const data = desktopSort ? desktopPage : clips.data
  const isPending = desktopSort ? desktopClips.isPending || desktopPublications.isPending : clips.isPending
  const isError = desktopSort ? desktopClips.isError : clips.isError
  const isPlaceholder = !desktopSort && clips.isPlaceholderData
  const items = useMemo(() => data?.items ?? [], [data?.items])
  const feedItems = items.map((clip, index) => ({
    clip,
    index,
    meta: `${sourceLabel(clip.job.url)} · ${relativeAge(clip.createdAt, locale)}`,
  }))
  const total = data?.total ?? 0
  const totalPages = data?.totalPages ?? 1
  const currentPage = data?.page ?? page
  const activeEditorRenders = useActiveEditorRenders()
  const newCopyRenders = useMemo(() => {
    if (currentPage !== 1) return []
    const query = debouncedSearch.trim().toLowerCase()
    return activeEditorRenders.filter((render) => {
      if (render.mode !== "new") return false
      if (query && !(render.title ?? "").toLowerCase().includes(query)) return false
      if (effectiveWorkspaceId !== "all") {
        return matchesWorkspaceFilter(render.workspaceId ?? null, effectiveWorkspaceId)
      }
      return true
    })
  }, [activeEditorRenders, currentPage, debouncedSearch, effectiveWorkspaceId])

  const visibleIds = useMemo(() => new Set(items.map((clip) => clip.id)), [items])
  const itemsById = useMemo(() => new Map(items.map((clip) => [clip.id, clip])), [items])
  const selectablePageIds = useMemo(() => items.slice(0, CLIP_BULK_MAX).map((clip) => clip.id), [items])
  const activeSelectedIds = useMemo(
    () => [...selectedIds].filter((id) => visibleIds.has(id)),
    [selectedIds, visibleIds],
  )
  const selectedClips = useMemo(
    () =>
      activeSelectedIds.flatMap((id) => {
        const clip = itemsById.get(id)
        return clip ? [clip] : []
      }),
    [activeSelectedIds, itemsById],
  )
  const activeSelectedSet = useMemo(() => new Set(activeSelectedIds), [activeSelectedIds])

  const exitSelectionMode = useCallback(() => {
    setSelectionMode(false)
    setSelectedIds(new Set())
    setMoveMenuOpen(false)
    setDeleteDialogOpen(false)
    setMergeDialogOpen(false)
  }, [])

  useEffect(() => {
    setSelectedIds(new Set())
  }, [effectiveWorkspaceId, debouncedSearch, currentPage, sort])

  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (visibleIds.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [visibleIds])

  useEffect(() => {
    if (!selectionMode) return
    if (!isPending && !isPlaceholder && items.length === 0) {
      exitSelectionMode()
    }
  }, [selectionMode, isPending, isPlaceholder, items.length, exitSelectionMode])

  const handleToggleSelect = useCallback((clipId: string) => {
    setSelectionMode(true)
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(clipId)) {
        next.delete(clipId)
      } else if (next.size < CLIP_BULK_MAX) {
        next.add(clipId)
      }
      return next
    })
  }, [])

  const bulkMoveMutation = useMutation({
    mutationFn: ({ clipIds, workspaceId }: { clipIds: string[]; workspaceId: string | null }) =>
      bulkMoveClipsWorkspace(clipIds, workspaceId),
    onSuccess: (result, variables) => {
      exitSelectionMode()
      void client.invalidateQueries({ queryKey: ["clips"] })
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: workspacesKey })
      if (result.updatedCount === 0) {
        toast.error(t.workspaces.bulkMoveError)
        return
      }
      const target = variables.workspaceId ? workspacesById.get(variables.workspaceId) : null
      if (target) {
        toast.success(
          result.updatedCount === 1
            ? t.workspaces.bulkMovedOneToWorkspaceToast.replace("{name}", target.name)
            : t.workspaces.bulkMovedManyToWorkspaceToast
                .replace("{count}", String(result.updatedCount))
                .replace("{name}", target.name),
        )
      } else {
        toast.success(
          result.updatedCount === 1
            ? t.workspaces.bulkMovedOneToUncategorizedToast
            : t.workspaces.bulkMovedManyToUncategorizedToast.replace("{count}", String(result.updatedCount)),
        )
      }
    },
    onError: () => {
      toast.error(t.workspaces.bulkMoveError)
    },
  })

  const bulkDeleteMutation = useMutation({
    mutationFn: (clipIds: string[]) => bulkDeleteClips(clipIds),
    onSuccess: (result) => {
      exitSelectionMode()
      void client.invalidateQueries({ queryKey: ["clips"] })
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: workspacesKey })
      if (result.deletedCount === 0) {
        toast.error(t.workspaces.bulkDeleteError)
        return
      }
      toast.success(
        result.deletedCount === 1
          ? t.workspaces.bulkDeletedOneToast
          : t.workspaces.bulkDeletedManyToast.replace("{count}", String(result.deletedCount)),
      )
    },
    onError: () => {
      toast.error(t.workspaces.bulkDeleteError)
    },
  })

  const bulkMutating = bulkMoveMutation.isPending || bulkDeleteMutation.isPending

  useEffect(() => {
    setPageInput(String(currentPage))
  }, [currentPage])

  useEffect(() => {
    if (!data || isPlaceholder || isError) return
    if (data.page !== page) {
      void navigate({ search: clipsSearch(data.page, sort), replace: true })
    }
  }, [data, isPlaceholder, isError, page, sort, navigate])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault()
        searchRef.current?.focus()
        return
      }
      if (event.key !== "Escape" || !selectionMode || event.defaultPrevented) return
      if (moveMenuOpen || deleteDialogOpen || mergeDialogOpen || bulkMutating) return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return
      }
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')) return
      exitSelectionMode()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [selectionMode, moveMenuOpen, deleteDialogOpen, mergeDialogOpen, bulkMutating, exitSelectionMode])

  const goToPage = (target: number) => {
    const clamped = Math.min(Math.max(1, totalPages), Math.max(1, Math.trunc(target)))
    setPageInput(String(clamped))
    if (clamped === page) return
    void navigate({ search: clipsSearch(clamped, sort) })
    window.scrollTo({ top: 0, behavior: "smooth" })
  }

  const commitPageJump = () => {
    const target = resolvePageJump(pageInput, totalPages)
    if (target === null) {
      setPageInput(String(currentPage))
      return
    }
    goToPage(target)
  }

  const handleSearchChange = (value: string) => {
    setSearch(value)
    if (page !== 1) {
      void navigate({ search: clipsSearch(1, sort), replace: true })
    }
  }

  const { from, to } = clipsPageRange(currentPage, data?.limit ?? CLIPS_PAGE_SIZE, total)
  const isFirstPage = currentPage <= 1
  const isLastPage = currentPage >= totalPages
  const prevPage = Math.max(1, currentPage - 1)
  const nextPage = Math.min(totalPages, currentPage + 1)

  return <ClipFeedProvider items={feedItems} desktopSummaries={desktopSort ? desktopPublications.data ?? {} : undefined}><WorkspaceShell user={user}>
    <div className="mb-5 flex flex-wrap items-end justify-between gap-4 border-b border-border pb-4 sm:mb-7 sm:gap-5 sm:pb-6">
      <div>
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="font-display text-3xl font-medium tracking-[-.045em]">{t.clips}</h2>
          {(activeWorkspace || effectiveWorkspaceId === WORKSPACE_UNCATEGORIZED) && (
            <WorkspaceBadge
              workspaceId={activeWorkspace?.id ?? null}
              showUncategorized={effectiveWorkspaceId === WORKSPACE_UNCATEGORIZED}
            />
          )}
        </div>
        <p className="mt-2 text-sm text-muted-foreground">
          {total > 0 ? `${total} ${t.clipCountLabel}` : ""}
        </p>
      </div>
      <div className="flex w-full min-w-0 flex-wrap items-center gap-2.5 sm:w-auto">
        <RefreshClipStats />
        <div className="flex w-full items-center gap-2 sm:w-auto">
          <label htmlFor="clips-sort" className="shrink-0 text-xs font-medium text-muted-foreground">{t.clipSort.label}</label>
          <Select value={sort} onValueChange={(value) => void navigate({ search: clipsSearch(1, parseClipSort(value)) })}>
            <SelectTrigger id="clips-sort" className="min-h-11 min-w-0 max-w-full flex-1 cursor-pointer bg-card hover:bg-muted sm:min-h-9">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" align="end">
              {CLIP_SORT_OPTIONS.map((option) => <SelectItem key={option} value={option} className="min-h-11 cursor-pointer sm:min-h-8">{t.clipSort[option]}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
          {items.length > 0 && (
            <Button
              type="button"
              variant={selectionMode ? "secondary" : "outline"}
              size="sm"
              aria-pressed={selectionMode}
              disabled={bulkMutating}
              onClick={() => {
                if (selectionMode) exitSelectionMode()
                else setSelectionMode(true)
              }}
              className="min-h-11 shrink-0 gap-1.5 px-3 sm:min-h-9"
            >
              {selectionMode ? (
                <X aria-hidden="true" className="size-3.5" />
              ) : (
                <ListChecks aria-hidden="true" className="size-3.5" />
              )}
              <span>{selectionMode ? t.workspaces.bulkCancelSelect : t.workspaces.bulkSelectToggle}</span>
            </Button>
          )}
          <div className="relative min-w-0 flex-1 sm:w-72 sm:flex-none">
            <Search aria-hidden className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"/>
            <label className="sr-only" htmlFor="clip-search">{t.searchClips}</label>
            <Input
              ref={searchRef}
              id="clip-search"
              type="search"
              placeholder={t.searchClips}
              value={search}
              onChange={(event) => handleSearchChange(event.target.value)}
              className="h-11 bg-card pl-9 pr-3 sm:pr-16 [@media(hover:none)]:pr-3"
            />
            <kbd className="pointer-events-none absolute right-3 top-1/2 hidden -translate-y-1/2 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground sm:inline-flex [@media(hover:none)]:hidden">
              {t.searchShortcut}
            </kbd>
          </div>
        </div>
      </div>
    </div>
    {desktopSort && desktopPublications.error && !desktopPublications.data && (
      <Alert variant="destructive" className="mb-4">
        <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
          <span>{t.clipSort.syncError}</span>
          <Button variant="outline" onClick={() => desktopPublications.refetch()}>{t.retry}</Button>
        </AlertDescription>
      </Alert>
    )}
    {isPending ? (
      <div role="status" aria-label={t.loading} className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7 2xl:grid-cols-8">
        {[0, 1, 2, 3, 4, 5, 6, 7].map((item) => (
          <div key={item}>
            <Skeleton className="aspect-[9/16] w-full rounded-lg"/>
            <Skeleton className="mt-3 h-4 w-4/5"/>
            <Skeleton className="mt-2 h-3 w-2/3"/>
          </div>
        ))}
      </div>
    ) : isError ? (
      <Alert variant="destructive">
        <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
          <span>{t.apiError}</span>
          <Button variant="outline" onClick={() => desktopSort ? desktopClips.refetch() : clips.refetch()}>{t.retry}</Button>
        </AlertDescription>
      </Alert>
    ) : items.length || newCopyRenders.length ? (
      <div className={cn(selectionMode && "pb-28 sm:pb-24")}>
        <div className={cn(isPlaceholder && "opacity-60 transition-opacity")}>
          <ClipCardGrid aspectRatio="9:16">
            {newCopyRenders.map((render, index) => (
              <EditorRenderPlaceholderCard
                key={render.renderId}
                render={render}
                aspectRatio="9:16"
                index={index}
                t={t}
              />
            ))}
            {feedItems.map((item) => (
              <ClipCard
                key={item.clip.id}
                frame="uniform"
                selectable
                selectionMode={selectionMode}
                selected={activeSelectedSet.has(item.clip.id)}
                onToggleSelect={handleToggleSelect}
                {...item}
              />
            ))}
          </ClipCardGrid>
        </div>

        {totalPages > 1 && (
          <div className="mt-6 flex flex-col items-center justify-between gap-3 border-t border-border pt-5 sm:mt-8 sm:flex-row sm:pt-6">
            <p className="text-xs tabular-nums text-muted-foreground">
              {t.paginationShowing
                .replace("{from}", String(from))
                .replace("{to}", String(to))
                .replace("{total}", String(total))}
            </p>
            <Pagination className="mx-0 w-auto">
              <PaginationContent className="gap-1.5">
                <PaginationItem>
                  <PaginationPrevious
                    href={clipsHref(prevPage, sort)}
                    text={t.paginationPrevious}
                    aria-label={t.previousClips}
                    aria-disabled={isFirstPage}
                    tabIndex={isFirstPage ? -1 : undefined}
                    className={cn(
                      "h-9 border border-border bg-card px-2.5",
                      isFirstPage && "pointer-events-none opacity-50",
                    )}
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
                        if (isFirstPage) event.preventDefault()
                        return
                      }
                      event.preventDefault()
                      if (!isFirstPage) goToPage(currentPage - 1)
                    }}
                  />
                </PaginationItem>

                <PaginationItem>
                  <form
                    onSubmit={(event) => {
                      event.preventDefault()
                      commitPageJump()
                    }}
                    className="flex items-center gap-1.5 px-1"
                  >
                    <label htmlFor="clips-page-input" className="text-xs text-muted-foreground">
                      {t.paginationPage}
                    </label>
                    <Input
                      id="clips-page-input"
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      aria-label={t.paginationGoToPage}
                      value={pageInput}
                      onChange={(event) => setPageInput(event.target.value.replace(/\D+/g, ""))}
                      onBlur={commitPageJump}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          setPageInput(String(currentPage))
                          event.currentTarget.blur()
                        }
                      }}
                      className="h-9 w-14 bg-card px-2 text-center font-mono text-xs tabular-nums"
                    />
                    <span className="text-xs tabular-nums text-muted-foreground">/ {totalPages}</span>
                  </form>
                </PaginationItem>

                <PaginationItem>
                  <PaginationNext
                    href={clipsHref(nextPage, sort)}
                    text={t.paginationNext}
                    aria-label={t.nextClips}
                    aria-disabled={isLastPage}
                    tabIndex={isLastPage ? -1 : undefined}
                    className={cn(
                      "h-9 border border-border bg-card px-2.5",
                      isLastPage && "pointer-events-none opacity-50",
                    )}
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
                        if (isLastPage) event.preventDefault()
                        return
                      }
                      event.preventDefault()
                      if (!isLastPage) goToPage(currentPage + 1)
                    }}
                  />
                </PaginationItem>
              </PaginationContent>
            </Pagination>
          </div>
        )}
      </div>
    ) : (
      <div className="grid min-h-64 place-items-center rounded-xl border border-dashed border-border bg-card/40 px-5 py-8 text-center">
        <div>
          <p className="font-medium">
            {debouncedSearch
              ? t.noSearchResults
              : activeWorkspace
                ? t.workspaces.emptyClipsInWorkspace.replace("{name}", activeWorkspace.name)
                : effectiveWorkspaceId === WORKSPACE_UNCATEGORIZED
                  ? t.workspaces.emptyClipsInUncategorized
                  : t.empty}
          </p>
          <p className="mt-2 text-sm text-muted-foreground">
            {debouncedSearch
              ? t.noSearchResults
              : effectiveWorkspaceId !== "all"
                ? t.workspaces.emptyClipsHint
                : t.startNow}
          </p>
          {!debouncedSearch && (
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <Button asChild size="sm" className="min-h-10 sm:min-h-9">
                <Link to="/">{t.workspaces.createClipCta}</Link>
              </Button>
              {effectiveWorkspaceId !== "all" && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setActiveWorkspaceId("all")}
                  className="min-h-10 sm:min-h-9"
                >
                  {t.workspaces.viewAllCta}
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    )}
    {selectionMode && (
      <ClipBulkActionBar
        selectedCount={activeSelectedIds.length}
        allPageSelected={selectablePageIds.length > 0 && selectablePageIds.every((id) => activeSelectedSet.has(id))}
        canMerge={!isDemo}
        isMoving={bulkMoveMutation.isPending}
        isDeleting={bulkDeleteMutation.isPending}
        moveMenuOpen={moveMenuOpen}
        onMoveMenuOpenChange={setMoveMenuOpen}
        deleteDialogOpen={deleteDialogOpen}
        onDeleteDialogOpenChange={setDeleteDialogOpen}
        onOpenMerge={() => setMergeDialogOpen(true)}
        onToggleSelectAll={() => {
          if (selectablePageIds.length > 0 && selectablePageIds.every((id) => activeSelectedSet.has(id))) {
            setSelectedIds(new Set())
          } else {
            setSelectedIds(new Set(selectablePageIds))
          }
        }}
        onMoveToWorkspace={(workspaceId) => {
          if (activeSelectedIds.length === 0 || bulkMutating) return
          setMoveMenuOpen(false)
          bulkMoveMutation.mutate({ clipIds: activeSelectedIds, workspaceId })
        }}
        onConfirmDelete={() => {
          if (activeSelectedIds.length === 0 || bulkMutating) return
          bulkDeleteMutation.mutate(activeSelectedIds)
        }}
        onExit={exitSelectionMode}
      />
    )}
    {!isDemo && (
      <MergeClipsDialog
        open={mergeDialogOpen}
        onOpenChange={setMergeDialogOpen}
        initialClips={selectedClips}
        workspaces={workspaces}
        onMerged={() => exitSelectionMode()}
      />
    )}
  </WorkspaceShell></ClipFeedProvider>
}

function ClipBulkActionBar({
  selectedCount,
  allPageSelected,
  canMerge,
  isMoving,
  isDeleting,
  moveMenuOpen,
  onMoveMenuOpenChange,
  deleteDialogOpen,
  onDeleteDialogOpenChange,
  onOpenMerge,
  onToggleSelectAll,
  onMoveToWorkspace,
  onConfirmDelete,
  onExit,
}: {
  selectedCount: number
  allPageSelected: boolean
  canMerge: boolean
  isMoving: boolean
  isDeleting: boolean
  moveMenuOpen: boolean
  onMoveMenuOpenChange: (open: boolean) => void
  deleteDialogOpen: boolean
  onDeleteDialogOpenChange: (open: boolean) => void
  onOpenMerge: () => void
  onToggleSelectAll: () => void
  onMoveToWorkspace: (workspaceId: string | null) => void
  onConfirmDelete: () => void
  onExit: () => void
}) {
  const t = useT()
  const w = t.workspaces
  const m = t.mergeClips
  const isMobile = useIsMobile()
  const { minimized: sidebarMinimized } = useSidebarState()
  const { workspaces } = useWorkspaces()

  const mutating = isMoving || isDeleting
  const actionDisabled = selectedCount === 0 || mutating
  const mergeTooMany = selectedCount > CLIP_MERGE_MAX
  const mergeTooFew = selectedCount < CLIP_MERGE_MIN
  const mergeDisabled = mutating || mergeTooFew || mergeTooMany
  const mergeHint = mergeTooMany
    ? m.maxHint.replace("{max}", String(CLIP_MERGE_MAX))
    : mergeTooFew
      ? m.minHint.replace("{min}", String(CLIP_MERGE_MIN))
      : ""
  const countLabel =
    selectedCount === 0
      ? w.bulkSelectClipsPrompt
      : selectedCount === 1
        ? w.bulkSelectedCountOne
        : w.bulkSelectedCountMany.replace("{count}", String(selectedCount))
  const moveDrawerTitle =
    selectedCount === 1
      ? w.bulkMoveTitleOne
      : w.bulkMoveTitle.replace("{count}", String(selectedCount))
  const deleteTitle =
    selectedCount === 1
      ? w.bulkDeleteTitleOne
      : w.bulkDeleteTitleMany.replace("{count}", String(selectedCount))
  const deleteDescription =
    selectedCount === 1
      ? w.bulkDeleteDescriptionOne
      : w.bulkDeleteDescriptionMany.replace("{count}", String(selectedCount))
  const deleteConfirmLabel =
    selectedCount === 1
      ? w.bulkDeleteConfirmOne
      : w.bulkDeleteConfirmMany.replace("{count}", String(selectedCount))

  const moveTrigger = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={actionDisabled}
      className="min-h-11 flex-1 gap-1.5 px-3 text-xs font-medium sm:min-h-9 sm:flex-none"
    >
      {isMoving ? (
        <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
      ) : (
        <FolderInput aria-hidden="true" className="size-3.5" />
      )}
      <span>{isMoving ? w.bulkMoving : w.bulkMoveTo}</span>
      {!isMoving && <ChevronDown aria-hidden="true" className="size-3.5 opacity-65" />}
    </Button>
  )

  return (
    <>
      <div
        className={cn(
          "pointer-events-none fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-40 transition-[left] duration-200 ease-out motion-reduce:transition-none md:right-3",
          sidebarMinimized ? "md:left-[80px]" : "md:left-[80px] xl:left-[228px]",
        )}
      >
        <div
          role="region"
          aria-label={w.bulkActionsBarLabel}
          className="pointer-events-auto mx-auto flex w-full max-w-2xl flex-col gap-2 rounded-2xl border border-border bg-card/95 p-2.5 shadow-xl shadow-black/10 backdrop-blur-md dark:shadow-black/50 sm:flex-row sm:items-center sm:justify-between sm:gap-3 sm:px-3.5 sm:py-2.5"
        >
          <div className="flex min-w-0 items-center justify-between gap-2 sm:justify-start">
            <span
              aria-live="polite"
              className="truncate pl-1 text-sm font-medium tabular-nums text-foreground"
            >
              {countLabel}
            </span>
            <span aria-hidden="true" className="hidden h-4 w-px bg-border sm:inline-block" />
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={mutating}
                onClick={onToggleSelectAll}
                className="min-h-11 px-2.5 text-xs font-medium text-foreground sm:min-h-9"
              >
                {allPageSelected ? w.bulkClearSelection : w.bulkSelectAll}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={mutating}
                onClick={onExit}
                aria-label={w.bulkExitSelection}
                title={w.bulkExitSelection}
                className="size-11 shrink-0 rounded-lg text-muted-foreground hover:text-foreground sm:hidden"
              >
                <X aria-hidden="true" className="size-4" />
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
            {canMerge && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex flex-1 sm:flex-none">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={mergeDisabled}
                      onClick={onOpenMerge}
                      aria-describedby={mergeTooMany ? "bulk-merge-limit-hint" : undefined}
                      className="min-h-11 w-full gap-1.5 px-3 text-xs font-medium sm:min-h-9 sm:w-auto"
                    >
                      <Layers aria-hidden="true" className="size-3.5" />
                      <span>{m.trigger}</span>
                    </Button>
                  </span>
                </TooltipTrigger>
                {mergeHint && <TooltipContent side="top">{mergeHint}</TooltipContent>}
              </Tooltip>
            )}
            {isMobile ? (
              <Drawer open={moveMenuOpen} onOpenChange={onMoveMenuOpenChange}>
                <DrawerTrigger asChild>{moveTrigger}</DrawerTrigger>
                <DrawerContent className="flex max-h-[85dvh] flex-col overflow-hidden pb-0">
                  <DrawerHeader className="shrink-0 border-b border-border px-4 py-3.5 text-left">
                    <DrawerTitle className="font-display text-base font-medium tracking-[-.01em]">
                      {moveDrawerTitle}
                    </DrawerTitle>
                    <DrawerDescription className="text-xs leading-snug text-muted-foreground">
                      {w.moveClipsHint}
                    </DrawerDescription>
                  </DrawerHeader>
                  <div className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain px-3 py-2.5 pb-[max(1rem,env(safe-area-inset-bottom))]">
                    <button
                      type="button"
                      disabled={mutating}
                      onClick={() => onMoveToWorkspace(null)}
                      className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-sm text-foreground transition-colors hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    >
                      <Inbox aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{w.uncategorized}</span>
                    </button>
                    {workspaces.map((ws) => {
                      const dot = workspaceColorDotClass(ws.color)
                      const Icon = workspaceIconComponent(ws.icon)
                      return (
                        <button
                          key={ws.id}
                          type="button"
                          disabled={mutating}
                          onClick={() => onMoveToWorkspace(ws.id)}
                          className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-sm text-foreground transition-colors hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                        >
                          {dot ? (
                            <span aria-hidden="true" className={cn("size-2.5 shrink-0 rounded-full", dot)} />
                          ) : (
                            <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                          )}
                          <span className="min-w-0 flex-1 truncate">{ws.name}</span>
                        </button>
                      )
                    })}
                  </div>
                </DrawerContent>
              </Drawer>
            ) : (
              <DropdownMenu modal={false} open={moveMenuOpen} onOpenChange={onMoveMenuOpenChange}>
                <DropdownMenuTrigger asChild>{moveTrigger}</DropdownMenuTrigger>
                <DropdownMenuContent side="top" align="end" sideOffset={8} className="w-64">
                  <DropdownMenuLabel className="text-xs">{moveDrawerTitle}</DropdownMenuLabel>
                  <p className="px-2 pb-1.5 text-[11px] leading-snug text-muted-foreground">{w.moveClipsHint}</p>
                  <DropdownMenuSeparator />
                  <div className="max-h-64 overflow-y-auto">
                    <DropdownMenuItem
                      disabled={mutating}
                      onSelect={() => onMoveToWorkspace(null)}
                      className="min-h-9 gap-2 text-xs"
                    >
                      <Inbox aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{w.uncategorized}</span>
                    </DropdownMenuItem>
                    {workspaces.map((ws) => {
                      const dot = workspaceColorDotClass(ws.color)
                      const Icon = workspaceIconComponent(ws.icon)
                      return (
                        <DropdownMenuItem
                          key={ws.id}
                          disabled={mutating}
                          onSelect={() => onMoveToWorkspace(ws.id)}
                          className="min-h-9 gap-2 text-xs"
                        >
                          {dot ? (
                            <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", dot)} />
                          ) : (
                            <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                          )}
                          <span className="min-w-0 flex-1 truncate">{ws.name}</span>
                        </DropdownMenuItem>
                      )
                    })}
                  </div>
                </DropdownMenuContent>
              </DropdownMenu>
            )}

            <Button
              type="button"
              size="sm"
              disabled={actionDisabled}
              onClick={() => onDeleteDialogOpenChange(true)}
              className="min-h-11 flex-1 gap-1.5 bg-destructive px-3 text-xs font-medium text-white hover:bg-destructive/90 focus-visible:ring-destructive/40 dark:bg-red-700 dark:text-white dark:hover:bg-red-800 sm:min-h-9 sm:flex-none"
            >
              {isDeleting ? (
                <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
              ) : (
                <Trash2 aria-hidden="true" className="size-3.5" />
              )}
              <span>{isDeleting ? w.bulkDeleting : w.bulkDelete}</span>
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={mutating}
              onClick={onExit}
              aria-label={w.bulkExitSelection}
              title={w.bulkExitSelection}
              className="hidden size-9 shrink-0 rounded-lg text-muted-foreground hover:text-foreground sm:inline-flex"
            >
              <X aria-hidden="true" className="size-4" />
            </Button>
          </div>
          {canMerge && mergeTooMany && (
            <p id="bulk-merge-limit-hint" className="px-1 text-xs text-muted-foreground sm:hidden">
              {mergeHint}
            </p>
          )}
        </div>
      </div>

      <AlertDialog
        open={deleteDialogOpen}
        onOpenChange={(open) => {
          if (!isDeleting) onDeleteDialogOpenChange(open)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{deleteTitle}</AlertDialogTitle>
            <AlertDialogDescription>{deleteDescription}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeleting}>{t.cancelAction}</AlertDialogCancel>
            <AlertDialogAction
              disabled={isDeleting}
              className="bg-destructive text-white hover:bg-destructive/90 dark:bg-red-700 dark:text-white dark:hover:bg-red-800"
              onClick={(event) => {
                event.preventDefault()
                onConfirmDelete()
              }}
            >
              {isDeleting && <LoaderCircle aria-hidden="true" className="mr-2 size-4 animate-spin motion-reduce:animate-none" />}
              {deleteConfirmLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

function RefreshClipStats() {
  const t = useT()
  const { isDesktop, publishEnabled } = useRuntime()
  const feed = useContext(ClipFeedContext)
  const client = useQueryClient()
  const publishedClipIds = new Set<string>()
  for (const { clip } of feed?.items ?? []) {
    const id = isDesktop ? linkedRemoteClipId(clip) : clip.id
    if (id && feed?.publicationsFor(clip)?.some((pub) => pub.status === "published")) publishedClipIds.add(id)
  }

  const refreshStats = useMutation({
    mutationFn: (clipIds: string[]) => refreshBulkPublicationMetrics(clipIds),
    onSuccess: (result) => {
      void client.invalidateQueries({ queryKey: ["clips", "recent"] })
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void invalidatePublicationSummaries(client)
      if (result.refreshed > 0) {
        toast.success(
          result.refreshed === 1
            ? t.statsRefreshedOne
            : t.statsRefreshed.replace("{count}", String(result.refreshed)),
        )
      } else {
        toast.info(t.statsUpToDate)
      }
    },
    onError: () => toast.error(t.statsRefreshFailed),
  })

  if (!publishEnabled || !publishedClipIds.size) return null
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="w-full min-h-10 gap-1.5 px-3 sm:w-auto sm:min-h-9"
      disabled={refreshStats.isPending}
      onClick={() => refreshStats.mutate([...publishedClipIds])}
    >
      <RefreshCw aria-hidden="true" className={cn("size-3.5", refreshStats.isPending && "motion-safe:animate-spin")}/>
      {refreshStats.isPending ? t.refreshingStats : t.refreshStats}
    </Button>
  )
}
