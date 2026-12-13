import { useMutation, useQueryClient } from "@tanstack/react-query"
import {
  Check,
  ChevronDown,
  FolderInput,
  Inbox,
  Layers,
  LoaderCircle,
  Plus,
  Settings2,
} from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  Drawer,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from "@/components/ui/drawer"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Skeleton } from "@/components/ui/skeleton"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useIsMobile } from "@/hooks/use-mobile"
import {
  bulkMoveClipsWorkspace,
  setJobWorkspace,
  workspacesKey,
  type JobSnapshot,
} from "@/lib/api"
import { useT } from "@/lib/i18n"
import { cn } from "@/lib/utils"
import {
  useWorkspaces,
  WORKSPACE_MAX_PER_USER,
  WORKSPACE_UNCATEGORIZED,
  workspaceColorDotClass,
  workspaceIconComponent,
  type ActiveWorkspaceSelection,
  type WorkspaceResponse,
} from "@/lib/workspaces"

export function WorkspaceBadge({
  workspaceId,
  showUncategorized = false,
  className,
}: {
  workspaceId: string | null | undefined
  showUncategorized?: boolean
  className?: string
}) {
  const t = useT()
  const { workspacesById } = useWorkspaces()
  const workspace = workspaceId ? workspacesById.get(workspaceId) : undefined

  if (!workspace && !showUncategorized) return null

  const dotClass = workspace ? workspaceColorDotClass(workspace.color) : null
  const Icon = workspace ? workspaceIconComponent(workspace.icon) : Inbox
  const label = workspace ? workspace.name : t.workspaces.uncategorized

  return (
    <span
      className={cn(
        "inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-secondary/45 px-2 py-0.5 text-[11px] font-medium text-foreground",
        className,
      )}
    >
      {dotClass ? (
        <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", dotClass)} />
      ) : (
        <Icon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
      )}
      <span className="truncate">{label}</span>
    </span>
  )
}

function WorkspaceMoveMenu({
  workspaceId,
  variant = "icon",
  surface = "default",
  className,
  hint,
  isPending,
  onSelectWorkspace,
}: {
  workspaceId: string | null | undefined
  variant?: "icon" | "pill" | "row"
  surface?: "default" | "dark"
  className?: string
  hint: string
  isPending: boolean
  onSelectWorkspace: (nextWorkspaceId: string | null) => void
}) {
  const t = useT()
  const w = t.workspaces
  const { workspaces, workspacesById } = useWorkspaces()

  const currentWorkspace = workspaceId ? workspacesById.get(workspaceId) ?? null : null
  const currentDot = currentWorkspace ? workspaceColorDotClass(currentWorkspace.color) : null
  const CurrentIcon = currentWorkspace ? workspaceIconComponent(currentWorkspace.icon) : Inbox

  return (
    <DropdownMenu modal={false}>
      {variant === "icon" ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={isPending}
                aria-label={w.moveToWorkspace}
                className={cn("size-11 rounded-lg text-muted-foreground hover:text-foreground sm:size-8", className)}
              >
                {isPending ? (
                  <LoaderCircle aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />
                ) : (
                  <FolderInput aria-hidden="true" className="size-4" />
                )}
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent sideOffset={4}>{w.moveToWorkspace}</TooltipContent>
        </Tooltip>
      ) : (
        <DropdownMenuTrigger asChild>
          {variant === "row" ? (
          <Button
            type="button"
            variant="outline"
            disabled={isPending}
            className={cn("min-h-11 w-full justify-between gap-2 px-4 text-sm", className)}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              {isPending ? (
                <LoaderCircle aria-hidden="true" className="size-4 shrink-0 animate-spin motion-reduce:animate-none" />
              ) : (
                <FolderInput aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate">{w.moveToWorkspace}</span>
            </span>
            <span className="flex min-w-0 max-w-[45%] items-center gap-1.5 text-xs text-muted-foreground">
              {currentDot && <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", currentDot)} />}
              <span className="truncate">{currentWorkspace ? currentWorkspace.name : w.uncategorized}</span>
              <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 opacity-65" />
            </span>
          </Button>
        ) : (
          <Button
            type="button"
            variant={surface === "dark" ? "ghost" : "outline"}
            size="sm"
            disabled={isPending}
            aria-label={`${w.moveToWorkspace}: ${currentWorkspace ? currentWorkspace.name : w.uncategorized}`}
            className={cn(
              "min-h-10 max-w-[14rem] gap-1.5 rounded-lg px-2.5 text-xs font-medium sm:min-h-8",
              surface === "dark" &&
                "border border-white/15 bg-white/[0.06] text-white/90 hover:bg-white/[0.14] hover:text-white",
              className,
            )}
          >
            {isPending ? (
              <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
            ) : currentDot ? (
              <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", currentDot)} />
            ) : (
              <CurrentIcon aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
            )}
            <span className="truncate">{currentWorkspace ? currentWorkspace.name : w.uncategorized}</span>
            <ChevronDown aria-hidden="true" className="size-3 shrink-0 opacity-65" />
          </Button>
          )}
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent align="end" className="w-[min(16rem,calc(100vw-2rem))]">
        <DropdownMenuLabel className="text-xs">{w.moveToWorkspace}</DropdownMenuLabel>
        <p className="px-2 pb-1.5 text-[11px] leading-snug text-muted-foreground">{hint}</p>
        <DropdownMenuSeparator />
        <div className="max-h-64 overflow-y-auto">
          <DropdownMenuItem
            onSelect={() => onSelectWorkspace(null)}
            className="min-h-9 gap-2 text-xs"
          >
            <Inbox aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{w.uncategorized}</span>
            {!workspaceId && <Check aria-hidden="true" className="size-3.5 shrink-0 text-accent" />}
          </DropdownMenuItem>
          {workspaces.map((ws) => {
            const dot = workspaceColorDotClass(ws.color)
            const Icon = workspaceIconComponent(ws.icon)
            const selected = workspaceId === ws.id
            return (
              <DropdownMenuItem
                key={ws.id}
                onSelect={() => onSelectWorkspace(ws.id)}
                className="min-h-9 gap-2 text-xs"
              >
                {dot ? (
                  <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", dot)} />
                ) : (
                  <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="min-w-0 flex-1 truncate">{ws.name}</span>
                {selected && <Check aria-hidden="true" className="size-3.5 shrink-0 text-accent" />}
              </DropdownMenuItem>
            )
          })}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function MoveJobWorkspaceMenu({
  jobId,
  workspaceId,
  variant = "icon",
  surface = "default",
  className,
  onMoved,
}: {
  jobId: string
  workspaceId: string | null | undefined
  variant?: "icon" | "pill" | "row"
  surface?: "default" | "dark"
  className?: string
  onMoved?: (updated: JobSnapshot) => void
}) {
  const t = useT()
  const w = t.workspaces
  const client = useQueryClient()
  const { workspacesById } = useWorkspaces()

  const moveMutation = useMutation({
    mutationFn: (nextWorkspaceId: string | null) => setJobWorkspace(jobId, nextWorkspaceId),
    onSuccess: (updated, nextWorkspaceId) => {
      client.setQueryData(["jobs", jobId], updated)
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: ["clips"] })
      void client.invalidateQueries({ queryKey: workspacesKey })
      onMoved?.(updated)
      const target = nextWorkspaceId ? workspacesById.get(nextWorkspaceId) : null
      toast.success(
        target
          ? w.movedToWorkspaceToast.replace("{name}", target.name)
          : w.movedToUncategorizedToast,
      )
    },
    onError: () => {
      toast.error(w.moveError)
    },
  })

  const handleMove = (nextWorkspaceId: string | null) => {
    if ((workspaceId ?? null) === nextWorkspaceId || moveMutation.isPending) return
    moveMutation.mutate(nextWorkspaceId)
  }

  return (
    <WorkspaceMoveMenu
      workspaceId={workspaceId}
      variant={variant}
      surface={surface}
      className={className}
      hint={w.moveJobHint}
      isPending={moveMutation.isPending}
      onSelectWorkspace={handleMove}
    />
  )
}

export function MoveClipWorkspaceMenu({
  clipId,
  workspaceId,
  variant = "pill",
  surface = "default",
  className,
}: {
  clipId: string
  workspaceId: string | null | undefined
  variant?: "icon" | "pill" | "row"
  surface?: "default" | "dark"
  className?: string
}) {
  const t = useT()
  const w = t.workspaces
  const client = useQueryClient()
  const { workspacesById } = useWorkspaces()

  const moveMutation = useMutation({
    mutationFn: (nextWorkspaceId: string | null) => bulkMoveClipsWorkspace([clipId], nextWorkspaceId),
    onSuccess: (updated, nextWorkspaceId) => {
      void client.invalidateQueries({ queryKey: ["clips"] })
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: workspacesKey })
      if (updated.updatedCount === 0) {
        toast.error(w.moveClipError)
        return
      }
      const target = nextWorkspaceId ? workspacesById.get(nextWorkspaceId) : null
      toast.success(
        target
          ? w.movedClipToWorkspaceToast.replace("{name}", target.name)
          : w.movedClipToUncategorizedToast,
      )
    },
    onError: () => {
      toast.error(w.moveClipError)
    },
  })

  const handleMove = (nextWorkspaceId: string | null) => {
    if ((workspaceId ?? null) === nextWorkspaceId || moveMutation.isPending) return
    moveMutation.mutate(nextWorkspaceId)
  }

  return (
    <WorkspaceMoveMenu
      workspaceId={workspaceId}
      variant={variant}
      surface={surface}
      className={className}
      hint={w.moveClipHint}
      isPending={moveMutation.isPending}
      onSelectWorkspace={handleMove}
    />
  )
}

export interface WorkspaceSwitcherProps {
  variant: "sidebar" | "mobile" | "mobile-inline"
  minimized?: boolean
  onOpenCreate: () => void
  onOpenManage: () => void
}

export function WorkspaceSwitcher({
  variant,
  minimized = false,
  onOpenCreate,
  onOpenManage,
}: WorkspaceSwitcherProps) {
  const t = useT()
  const w = t.workspaces
  const isMobile = useIsMobile()
  const [open, setOpen] = useState(false)
  const {
    workspaces,
    isPending,
    isError,
    refetch,
    activeWorkspaceId,
    setActiveWorkspaceId,
    activeWorkspace,
  } = useWorkspaces()

  const activeLabel =
    activeWorkspaceId === "all"
      ? w.all
      : activeWorkspaceId === WORKSPACE_UNCATEGORIZED
        ? w.uncategorized
        : activeWorkspace?.name ?? w.all

  const activeDot = activeWorkspace ? workspaceColorDotClass(activeWorkspace.color) : null
  const ActiveIcon =
    activeWorkspaceId === "all"
      ? Layers
      : activeWorkspaceId === WORKSPACE_UNCATEGORIZED
        ? Inbox
        : workspaceIconComponent(activeWorkspace?.icon)

  const limitReached = workspaces.length >= WORKSPACE_MAX_PER_USER

  const handleSelect = (next: ActiveWorkspaceSelection) => {
    setActiveWorkspaceId(next)
    setOpen(false)
  }

  const handleCreate = () => {
    setOpen(false)
    onOpenCreate()
  }

  const handleManage = () => {
    setOpen(false)
    onOpenManage()
  }

  const renderWorkspaceGlyph = (workspace: WorkspaceResponse) => {
    const dot = workspaceColorDotClass(workspace.color)
    const Icon = workspaceIconComponent(workspace.icon)
    return (
      <span className="flex shrink-0 items-center gap-1.5">
        {dot && <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", dot)} />}
        <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </span>
    )
  }

  const renderDrawerContent = () => (
    <DrawerContent className="flex max-h-[85dvh] flex-col overflow-hidden pb-0">
      <DrawerHeader className="shrink-0 border-b border-border px-4 py-3.5 text-left">
        <DrawerTitle className="font-display text-base font-medium tracking-[-.01em]">
          {w.title}
        </DrawerTitle>
      </DrawerHeader>
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain px-3 py-2.5">
        <button
          type="button"
          onClick={() => handleSelect("all")}
          className={cn(
            "flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            activeWorkspaceId === "all"
              ? "bg-accent/12 font-medium text-foreground"
              : "text-foreground hover:bg-secondary/60",
          )}
        >
          <Layers aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{w.all}</span>
          {activeWorkspaceId === "all" && <Check aria-hidden="true" className="size-4 shrink-0 text-accent" />}
        </button>

        {isPending ? (
          <div className="space-y-1.5 py-1" role="status" aria-label={t.loading}>
            <Skeleton className="h-11 w-full rounded-lg" />
            <Skeleton className="h-11 w-full rounded-lg" />
          </div>
        ) : isError ? (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-xs text-destructive">
            <span>{w.loadError}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => void refetch()} className="h-8 text-xs">
              {t.retry}
            </Button>
          </div>
        ) : (
          workspaces.map((ws) => {
            const selected = activeWorkspaceId === ws.id
            return (
              <button
                key={ws.id}
                type="button"
                onClick={() => handleSelect(ws.id)}
                className={cn(
                  "flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "bg-accent/12 font-medium text-foreground"
                    : "text-foreground hover:bg-secondary/60",
                )}
              >
                {renderWorkspaceGlyph(ws)}
                <span className="min-w-0 flex-1 truncate">{ws.name}</span>
                <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                  {ws.jobsCount}
                </span>
                {selected && <Check aria-hidden="true" className="size-4 shrink-0 text-accent" />}
              </button>
            )
          })
        )}

        <button
          type="button"
          onClick={() => handleSelect(WORKSPACE_UNCATEGORIZED)}
          className={cn(
            "flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            activeWorkspaceId === WORKSPACE_UNCATEGORIZED
              ? "bg-accent/12 font-medium text-foreground"
              : "text-foreground hover:bg-secondary/60",
          )}
        >
          <Inbox aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{w.uncategorized}</span>
          {activeWorkspaceId === WORKSPACE_UNCATEGORIZED && (
            <Check aria-hidden="true" className="size-4 shrink-0 text-accent" />
          )}
        </button>
      </div>
      <DrawerFooter className="shrink-0 gap-2 border-t border-border bg-card px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <Button
          type="button"
          variant="default"
          disabled={limitReached}
          onClick={handleCreate}
          className="min-h-11 w-full gap-2 text-sm"
        >
          <Plus aria-hidden="true" className="size-4" />
          {w.newAction}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={handleManage}
          className="min-h-11 w-full gap-2 text-sm"
        >
          <Settings2 aria-hidden="true" className="size-4" />
          {w.manageAction}
        </Button>
      </DrawerFooter>
    </DrawerContent>
  )

  const trigger =
    variant === "sidebar" ? (
      minimized ? (
        <button
          type="button"
          data-testid="workspace-switcher-trigger"
          aria-label={`${w.switcherLabel}: ${activeLabel}`}
          className="relative mx-auto flex size-10 items-center justify-center rounded-xl border border-sidebar-border/80 bg-background/60 text-sidebar-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ActiveIcon aria-hidden="true" className="size-4 shrink-0" />
          {activeDot && (
            <span
              aria-hidden="true"
              className={cn(
                "absolute right-1.5 top-1.5 size-2 rounded-full ring-2 ring-sidebar",
                activeDot,
              )}
            />
          )}
        </button>
      ) : (
        <button
          type="button"
          data-testid="workspace-switcher-trigger"
          aria-label={`${w.switcherLabel}: ${activeLabel}`}
          className="flex min-h-10 w-full items-center gap-2 rounded-lg border border-sidebar-border/80 bg-background/60 px-2.5 text-left text-xs font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {activeDot ? (
            <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", activeDot)} />
          ) : (
            <ActiveIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 flex-1 truncate">{activeLabel}</span>
          <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 opacity-65" />
        </button>
      )
    ) : variant === "mobile-inline" ? (
      <button
        type="button"
        data-testid="mobile-workspace-switcher-trigger"
        aria-label={`${w.switcherLabel}: ${activeLabel}`}
        className="inline-flex min-h-11 max-w-[13rem] min-w-0 items-center gap-1.5 rounded-xl border border-sidebar-border/80 bg-background/60 px-2.5 text-xs font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {activeDot ? (
          <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", activeDot)} />
        ) : (
          <ActiveIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 truncate">{activeLabel}</span>
        <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 opacity-65" />
      </button>
    ) : (
      <button
        type="button"
        data-testid="mobile-workspace-switcher-trigger"
        aria-label={`${w.switcherLabel}: ${activeLabel}`}
        className="flex min-h-11 w-full min-w-0 items-center justify-between gap-2 rounded-xl px-2.5 text-left text-xs font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex min-w-0 items-center gap-2">
          {activeDot ? (
            <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", activeDot)} />
          ) : (
            <ActiveIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate">{activeLabel}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5 text-[11px] font-normal text-muted-foreground">
          {activeWorkspace && (
            <span className="font-mono tabular-nums">{activeWorkspace.jobsCount}</span>
          )}
          <ChevronDown aria-hidden="true" className="size-3.5 opacity-65" />
        </span>
      </button>
    )

  if (variant !== "sidebar" || isMobile) {
    return (
      <Drawer open={open} onOpenChange={setOpen}>
        <DrawerTrigger asChild>{trigger}</DrawerTrigger>
        {renderDrawerContent()}
      </Drawer>
    )
  }

  return (
    <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
      {minimized ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="right" sideOffset={8}>
            {`${w.activeContextLabel}: ${activeLabel}`}
          </TooltipContent>
        </Tooltip>
      ) : (
        <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      )}
      <DropdownMenuContent
        side={minimized ? "right" : "bottom"}
        align="start"
        sideOffset={8}
        className="w-60 overflow-hidden p-1"
      >
        <DropdownMenuLabel className="px-2 py-1.5 text-xs font-semibold text-foreground">
          {w.title}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <div className="max-h-64 overflow-y-auto">
          <DropdownMenuGroup>
            <DropdownMenuItem
              onSelect={() => handleSelect("all")}
              className="min-h-9 gap-2 text-xs"
            >
              <Layers aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{w.all}</span>
              {activeWorkspaceId === "all" && (
                <Check aria-hidden="true" className="size-3.5 shrink-0 text-accent" />
              )}
            </DropdownMenuItem>

            {isPending ? (
              <div className="space-y-1 p-1.5" role="status" aria-label={t.loading}>
                <Skeleton className="h-7 w-full rounded-sm" />
                <Skeleton className="h-7 w-4/5 rounded-sm" />
              </div>
            ) : isError ? (
              <div className="flex items-center justify-between gap-2 px-2 py-2 text-xs text-destructive">
                <span className="truncate">{w.loadError}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void refetch()}
                  className="h-7 px-2 text-xs"
                >
                  {t.retry}
                </Button>
              </div>
            ) : (
              workspaces.map((ws) => {
                const selected = activeWorkspaceId === ws.id
                return (
                  <DropdownMenuItem
                    key={ws.id}
                    onSelect={() => handleSelect(ws.id)}
                    className="min-h-9 gap-2 text-xs"
                  >
                    {renderWorkspaceGlyph(ws)}
                    <span className="min-w-0 flex-1 truncate">{ws.name}</span>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                      {ws.jobsCount}
                    </span>
                    {selected && <Check aria-hidden="true" className="size-3.5 shrink-0 text-accent" />}
                  </DropdownMenuItem>
                )
              })
            )}

            <DropdownMenuItem
              onSelect={() => handleSelect(WORKSPACE_UNCATEGORIZED)}
              className="min-h-9 gap-2 text-xs"
            >
              <Inbox aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{w.uncategorized}</span>
              {activeWorkspaceId === WORKSPACE_UNCATEGORIZED && (
                <Check aria-hidden="true" className="size-3.5 shrink-0 text-accent" />
              )}
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuItem
            disabled={limitReached}
            onSelect={(event) => {
              event.preventDefault()
              handleCreate()
            }}
            className="min-h-9 gap-2 text-xs font-medium"
          >
            <Plus aria-hidden="true" className="size-3.5 shrink-0 text-accent" />
            <span className="truncate">{w.newAction}</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={(event) => {
              event.preventDefault()
              handleManage()
            }}
            className="min-h-9 gap-2 text-xs"
          >
            <Settings2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{w.manageAction}</span>
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
