import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  BookmarkPlus,
  Check,
  ChevronDown,
  LayoutTemplate,
  LoaderCircle,
  Pencil,
  RefreshCw,
  Star,
  Trash2,
} from "lucide-react"
import { useMemo, useState } from "react"
import { toast } from "sonner"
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
import { Badge } from "@/components/ui/badge"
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
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useIsMobile } from "@/hooks/use-mobile"
import { api, type ApiError } from "@/lib/api"
import { useT } from "@/lib/i18n"
import {
  areTemplateSettingsEqual,
  buildTemplateSummaryChips,
  WORKSPACE_TEMPLATE_MAX_PER_USER,
  WORKSPACE_TEMPLATE_NAME_MAX,
  workspaceTemplatesKey,
  type TemplateSummaryLabels,
  type WorkspaceTemplate,
  type WorkspaceTemplateSettings,
} from "@/lib/workspace-templates"

export function useWorkspaceTemplates() {
  return useQuery({
    queryKey: workspaceTemplatesKey,
    queryFn: () => api<WorkspaceTemplate[]>("/templates"),
    staleTime: 30_000,
  })
}

export interface WorkspaceTemplatesMenuProps {
  currentSettings: WorkspaceTemplateSettings
  activeTemplateId: string | null
  onApply: (template: WorkspaceTemplate) => void
  onActiveTemplateChange: (id: string | null) => void
  disabled?: boolean
}

export function WorkspaceTemplatesMenu({
  currentSettings,
  activeTemplateId,
  onApply,
  onActiveTemplateChange,
  disabled,
}: WorkspaceTemplatesMenuProps) {
  const t = useT()
  const isMobile = useIsMobile()
  const client = useQueryClient()
  const templatesQuery = useWorkspaceTemplates()
  const templates = templatesQuery.data ?? []

  const [menuOpen, setMenuOpen] = useState(false)
  const [saveOpen, setSaveOpen] = useState(false)
  const [saveName, setSaveName] = useState("")
  const [saveAsDefault, setSaveAsDefault] = useState(false)
  const [renameTarget, setRenameTarget] = useState<WorkspaceTemplate | null>(null)
  const [renameValue, setRenameValue] = useState("")
  const [deleteTarget, setDeleteTarget] = useState<WorkspaceTemplate | null>(null)

  const summaryLabels: TemplateSummaryLabels = useMemo(
    () => ({
      auto: t.autoMode,
      manual: t.manualMode,
      facecam: t.facecam,
      twoSpeakers: t.twoSpeakers,
      splitScreen: t.workspaceTemplateChipSplit,
      captions: t.burnCaptions,
      hook: t.workspaceTemplateChipHook,
      watermark: t.workspaceTemplateChipWatermark,
      sourceWatermark: t.workspaceTemplateChipSourceWatermark,
      outro: t.outro,
      brief: t.workspaceTemplateChipBrief,
      hashtags: t.customHashtags,
      reframe: {
        center_crop: t.centerCrop,
        free_crop: t.freeCrop,
        face_tracking: t.faceTracking,
        blurred_fill: t.blurredFill,
        black_bars: t.blackBars,
      },
    }),
    [t],
  )

  const activeTemplate = useMemo(
    () => templates.find((item) => item.id === activeTemplateId) ?? null,
    [templates, activeTemplateId],
  )
  const isModified = useMemo(
    () => (activeTemplate ? !areTemplateSettingsEqual(currentSettings, activeTemplate.settings) : false),
    [activeTemplate, currentSettings],
  )
  const currentChips = useMemo(
    () => buildTemplateSummaryChips(currentSettings, summaryLabels),
    [currentSettings, summaryLabels],
  )
  const limitReached = templates.length >= WORKSPACE_TEMPLATE_MAX_PER_USER

  const createTemplate = useMutation({
    mutationFn: (payload: { name: string; settings: WorkspaceTemplateSettings; isDefault: boolean }) =>
      api<WorkspaceTemplate>("/templates", { method: "POST", body: JSON.stringify(payload) }),
    onSuccess: (created) => {
      void client.invalidateQueries({ queryKey: workspaceTemplatesKey })
      onActiveTemplateChange(created.id)
      setSaveOpen(false)
      setSaveName("")
      setSaveAsDefault(false)
      toast.success(t.workspaceTemplateSaved.replace("{name}", created.name))
    },
    onError: (err: Error) => {
      const apiErr = err as ApiError
      toast.error(apiErr.message || t.workspaceTemplateSaveError)
    },
  })

  const updateTemplate = useMutation({
    mutationFn: ({
      id,
      patch,
    }: {
      id: string
      patch: { name?: string; settings?: WorkspaceTemplateSettings; isDefault?: boolean }
      kind: "settings" | "rename" | "default"
    }) =>
      api<WorkspaceTemplate>(`/templates/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    onSuccess: (updated, variables) => {
      void client.invalidateQueries({ queryKey: workspaceTemplatesKey })
      if (variables.kind === "rename") {
        setRenameTarget(null)
        setRenameValue("")
        toast.success(t.workspaceTemplateUpdated.replace("{name}", updated.name))
      } else if (variables.kind === "default") {
        toast.success(t.workspaceTemplateDefaultUpdated)
      } else {
        onActiveTemplateChange(updated.id)
        toast.success(t.workspaceTemplateUpdated.replace("{name}", updated.name))
      }
    },
    onError: (err: Error) => {
      const apiErr = err as ApiError
      toast.error(apiErr.message || t.workspaceTemplateUpdateError)
    },
  })

  const deleteTemplate = useMutation({
    mutationFn: (template: WorkspaceTemplate) =>
      api<void>(`/templates/${encodeURIComponent(template.id)}`, { method: "DELETE" }),
    onSuccess: (_void, deleted) => {
      void client.invalidateQueries({ queryKey: workspaceTemplatesKey })
      if (activeTemplateId === deleted.id) {
        onActiveTemplateChange(null)
      }
      setDeleteTarget(null)
      toast.success(t.workspaceTemplateDeleted.replace("{name}", deleted.name))
    },
    onError: () => {
      toast.error(t.workspaceTemplateDeleteError)
    },
  })

  const openSaveDialog = () => {
    setMenuOpen(false)
    setSaveName("")
    setSaveAsDefault(templates.length === 0)
    setSaveOpen(true)
  }

  const openRenameDialog = (template: WorkspaceTemplate) => {
    setMenuOpen(false)
    setRenameTarget(template)
    setRenameValue(template.name)
  }

  const openDeleteDialog = (template: WorkspaceTemplate) => {
    setMenuOpen(false)
    setDeleteTarget(template)
  }

  const handleApply = (template: WorkspaceTemplate) => {
    onApply(template)
    setMenuOpen(false)
  }

  const handleUpdateCurrent = (template: WorkspaceTemplate) => {
    updateTemplate.mutate({
      id: template.id,
      patch: { settings: currentSettings },
      kind: "settings",
    })
  }

  const handleToggleDefault = (template: WorkspaceTemplate) => {
    updateTemplate.mutate({
      id: template.id,
      patch: { isDefault: !template.isDefault },
      kind: "default",
    })
  }

  const triggerButton = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={disabled}
      data-testid="workspace-templates-trigger"
      className="h-8 max-w-[11.5rem] gap-1.5 rounded-md px-2.5 text-xs font-medium sm:max-w-[13rem]"
    >
      <LayoutTemplate aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate">{activeTemplate ? activeTemplate.name : t.workspaceTemplates}</span>
      {isModified && (
        <span
          aria-label={t.workspaceTemplateModifiedBadge}
          title={t.workspaceTemplateModifiedBadge}
          className="size-1.5 shrink-0 rounded-full bg-amber-500"
        />
      )}
      <ChevronDown aria-hidden="true" className="size-3 shrink-0 opacity-65" />
    </Button>
  )

  const renderTemplateRows = (mobile: boolean) => {
    if (templatesQuery.isPending) {
      return (
        <div className="space-y-2 p-2" aria-busy="true">
          <Skeleton className="h-11 w-full rounded-md" />
          <Skeleton className="h-11 w-4/5 rounded-md" />
        </div>
      )
    }

    if (templatesQuery.isError) {
      return (
        <p role="alert" className="px-2.5 py-4 text-xs text-destructive">
          {t.workspaceTemplatesError}
        </p>
      )
    }

    if (templates.length === 0) {
      return (
        <p className="px-2.5 py-5 text-center text-xs leading-5 text-muted-foreground">
          {t.workspaceTemplatesEmpty}
        </p>
      )
    }

    return (
      <div className={mobile ? "divide-y divide-border/70" : "space-y-1 p-1"}>
        {templates.map((template) => {
          const isActive = template.id === activeTemplateId
          const chips = buildTemplateSummaryChips(template.settings, summaryLabels)
          const busyThis =
            (updateTemplate.isPending && updateTemplate.variables?.id === template.id) ||
            (deleteTemplate.isPending && deleteTemplate.variables?.id === template.id)

          return (
            <div
              key={template.id}
              className={`group/tpl flex items-center gap-1 rounded-md transition-colors ${
                mobile
                  ? "py-1.5"
                  : isActive
                    ? "bg-accent/10 ring-1 ring-accent/35"
                    : "hover:bg-secondary/60"
              }`}
            >
              <button
                type="button"
                disabled={busyThis}
                onClick={() => handleApply(template)}
                className={`flex min-w-0 flex-1 flex-col items-start gap-1 rounded-md px-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
                  mobile ? "min-h-11 py-1.5" : "py-1.5"
                }`}
              >
                <span className="flex w-full min-w-0 items-center gap-1.5">
                  {isActive && <Check aria-hidden="true" className="size-3.5 shrink-0 text-accent" />}
                  <span className="min-w-0 truncate text-xs font-medium text-foreground sm:text-[13px]">
                    {template.name}
                  </span>
                  {template.isDefault && (
                    <Badge
                      variant="secondary"
                      className="h-4 shrink-0 rounded-sm px-1 text-[9px] font-medium"
                    >
                      {t.workspaceTemplateDefaultBadge}
                    </Badge>
                  )}
                  {isActive && isModified && (
                    <Badge
                      variant="outline"
                      className="h-4 shrink-0 rounded-sm border-amber-500/40 px-1 text-[9px] font-medium text-amber-600 dark:text-amber-400"
                    >
                      {t.workspaceTemplateModifiedBadge}
                    </Badge>
                  )}
                </span>
                <span className="line-clamp-1 w-full text-[11px] text-muted-foreground">
                  {chips.join(" · ")}
                </span>
              </button>

              <div className="flex shrink-0 items-center gap-0.5 pr-1">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={busyThis}
                      aria-label={
                        template.isDefault
                          ? t.workspaceTemplateUnsetDefault
                          : t.workspaceTemplateMakeDefault
                      }
                      onClick={(event) => {
                        event.stopPropagation()
                        handleToggleDefault(template)
                      }}
                      className={`${mobile ? "size-9" : "size-7"} ${
                        template.isDefault
                          ? "text-amber-500 hover:text-amber-600"
                          : "text-muted-foreground opacity-70 hover:opacity-100"
                      }`}
                    >
                      <Star
                        aria-hidden="true"
                        className={`size-3.5 ${template.isDefault ? "fill-current" : ""}`}
                      />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    {template.isDefault
                      ? t.workspaceTemplateUnsetDefault
                      : t.workspaceTemplateMakeDefault}
                  </TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={busyThis}
                      aria-label={t.workspaceTemplateRenameAction}
                      onClick={(event) => {
                        event.stopPropagation()
                        openRenameDialog(template)
                      }}
                      className={`${mobile ? "size-9" : "size-7"} text-muted-foreground opacity-70 hover:opacity-100`}
                    >
                      <Pencil aria-hidden="true" className="size-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{t.workspaceTemplateRenameAction}</TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={busyThis}
                      aria-label={t.workspaceTemplateDeleteAction}
                      onClick={(event) => {
                        event.stopPropagation()
                        openDeleteDialog(template)
                      }}
                      className={`${mobile ? "size-9" : "size-7"} text-muted-foreground opacity-70 hover:bg-destructive/10 hover:text-destructive hover:opacity-100`}
                    >
                      <Trash2 aria-hidden="true" className="size-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{t.workspaceTemplateDeleteAction}</TooltipContent>
                </Tooltip>
              </div>
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <>
      {isMobile ? (
        <Drawer open={menuOpen} onOpenChange={setMenuOpen}>
          <DrawerTrigger asChild>{triggerButton}</DrawerTrigger>
          <DrawerContent className="flex max-h-[85dvh] flex-col overflow-hidden pb-0">
            <DrawerHeader className="shrink-0 border-b border-border px-4 py-3.5 text-left">
              <div className="flex items-center justify-between gap-2">
                <DrawerTitle className="font-display text-base font-medium tracking-[-.01em]">
                  {t.workspaceTemplatesTitle}
                </DrawerTitle>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {templates.length}/{WORKSPACE_TEMPLATE_MAX_PER_USER}
                </span>
              </div>
            </DrawerHeader>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-2">
              {renderTemplateRows(true)}
            </div>
            <DrawerFooter className="shrink-0 gap-2 border-t border-border bg-card px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
              {activeTemplate && (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={updateTemplate.isPending}
                  onClick={() => handleUpdateCurrent(activeTemplate)}
                  className="min-h-11 w-full gap-2 text-sm"
                >
                  {updateTemplate.isPending && updateTemplate.variables?.kind === "settings" ? (
                    <LoaderCircle aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />
                  ) : (
                    <RefreshCw aria-hidden="true" className="size-4" />
                  )}
                  {t.workspaceTemplateUpdateAction.replace("{name}", activeTemplate.name)}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                disabled={limitReached}
                onClick={openSaveDialog}
                className="min-h-11 w-full gap-2 text-sm"
              >
                <BookmarkPlus aria-hidden="true" className="size-4" />
                {t.workspaceTemplateSaveNew}
              </Button>
              {limitReached && (
                <p className="text-center text-xs text-muted-foreground">
                  {t.workspaceTemplateLimitReached.replace("{max}", String(WORKSPACE_TEMPLATE_MAX_PER_USER))}
                </p>
              )}
            </DrawerFooter>
          </DrawerContent>
        </Drawer>
      ) : (
        <DropdownMenu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>{triggerButton}</DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="w-[min(23rem,calc(100vw-2rem))] overflow-hidden p-0"
          >
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <DropdownMenuLabel className="p-0 text-xs font-semibold text-foreground">
                {t.workspaceTemplatesTitle}
              </DropdownMenuLabel>
              <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                {templates.length}/{WORKSPACE_TEMPLATE_MAX_PER_USER}
              </span>
            </div>
            <DropdownMenuSeparator className="m-0" />
            <div className="p-1">
              <DropdownMenuGroup>
                <DropdownMenuItem
                  disabled={limitReached}
                  onSelect={(event) => {
                    event.preventDefault()
                    openSaveDialog()
                  }}
                  className="gap-2 text-xs font-medium"
                >
                  <BookmarkPlus aria-hidden="true" className="size-3.5 text-accent" />
                  <span className="truncate">
                    {limitReached
                      ? t.workspaceTemplateLimitReached.replace("{max}", String(WORKSPACE_TEMPLATE_MAX_PER_USER))
                      : t.workspaceTemplateSaveNew}
                  </span>
                </DropdownMenuItem>
                {activeTemplate && (
                  <DropdownMenuItem
                    disabled={updateTemplate.isPending}
                    onSelect={(event) => {
                      event.preventDefault()
                      handleUpdateCurrent(activeTemplate)
                    }}
                    className="gap-2 text-xs"
                  >
                    {updateTemplate.isPending && updateTemplate.variables?.kind === "settings" ? (
                      <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
                    ) : (
                      <RefreshCw aria-hidden="true" className="size-3.5 text-muted-foreground" />
                    )}
                    <span className="truncate">
                      {t.workspaceTemplateUpdateAction.replace("{name}", activeTemplate.name)}
                    </span>
                  </DropdownMenuItem>
                )}
              </DropdownMenuGroup>
            </div>
            <DropdownMenuSeparator className="m-0" />
            <div className="max-h-[min(20rem,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto">
              {renderTemplateRows(false)}
            </div>
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {/* Save as new template dialog */}
      <ResponsiveDialog open={saveOpen} onOpenChange={setSaveOpen}>
        <ResponsiveDialogContent className="sm:max-w-md">
          <form
            onSubmit={(event) => {
              event.preventDefault()
              event.stopPropagation()
              const trimmed = saveName.trim()
              if (!trimmed || createTemplate.isPending) return
              createTemplate.mutate({
                name: trimmed,
                settings: currentSettings,
                isDefault: saveAsDefault,
              })
            }}
            className="flex min-h-0 flex-1 flex-col"
          >
            <ResponsiveDialogHeader className="px-4 pt-4 pb-2 sm:px-0 sm:pt-0">
              <ResponsiveDialogTitle>{t.workspaceTemplateSaveTitle}</ResponsiveDialogTitle>
              <ResponsiveDialogDescription>
                {t.workspaceTemplateSaveDescription}
              </ResponsiveDialogDescription>
            </ResponsiveDialogHeader>

            <div className="space-y-4 overflow-y-auto px-4 py-3 sm:px-0">
              <Field>
                <div className="flex items-center justify-between gap-2">
                  <FieldLabel htmlFor="workspace-template-name">
                    {t.workspaceTemplateNameLabel}
                  </FieldLabel>
                  <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                    {saveName.trim().length}/{WORKSPACE_TEMPLATE_NAME_MAX}
                  </span>
                </div>
                <Input
                  id="workspace-template-name"
                  autoFocus
                  maxLength={WORKSPACE_TEMPLATE_NAME_MAX}
                  placeholder={t.workspaceTemplateNamePlaceholder}
                  value={saveName}
                  onChange={(event) => setSaveName(event.target.value)}
                  className="h-10 rounded-md"
                />
              </Field>

              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-muted-foreground">
                  {t.workspaceTemplateIncludedLabel}
                </span>
                <div className="flex flex-wrap gap-1.5 rounded-lg border border-border/70 bg-secondary/25 p-2.5">
                  {currentChips.map((chip) => (
                    <Badge key={chip} variant="secondary" className="text-[11px] font-normal">
                      {chip}
                    </Badge>
                  ))}
                </div>
              </div>

              <label
                htmlFor="workspace-template-default"
                className="relative flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border/70 bg-secondary/20 px-3 py-2.5"
              >
                <span className="text-xs font-medium text-foreground">
                  {t.workspaceTemplateSetDefault}
                </span>
                <Switch
                  id="workspace-template-default"
                  checked={saveAsDefault}
                  onCheckedChange={setSaveAsDefault}
                />
              </label>
            </div>

            <ResponsiveDialogFooter className="border-t border-border/60 px-4 pt-3 sm:border-0 sm:px-0 sm:pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setSaveOpen(false)}
                disabled={createTemplate.isPending}
              >
                {t.cancelAction}
              </Button>
              <Button
                type="submit"
                disabled={!saveName.trim() || createTemplate.isPending}
              >
                {createTemplate.isPending && (
                  <LoaderCircle aria-hidden="true" className="mr-1.5 size-4 animate-spin motion-reduce:animate-none" />
                )}
                {createTemplate.isPending ? t.workspaceTemplateSaving : t.workspaceTemplateSaveAction}
              </Button>
            </ResponsiveDialogFooter>
          </form>
        </ResponsiveDialogContent>
      </ResponsiveDialog>

      {/* Rename template dialog */}
      <ResponsiveDialog
        open={Boolean(renameTarget)}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null)
        }}
      >
        <ResponsiveDialogContent className="sm:max-w-sm">
          <form
            onSubmit={(event) => {
              event.preventDefault()
              event.stopPropagation()
              const trimmed = renameValue.trim()
              if (!renameTarget || !trimmed || updateTemplate.isPending) return
              updateTemplate.mutate({
                id: renameTarget.id,
                patch: { name: trimmed },
                kind: "rename",
              })
            }}
            className="flex min-h-0 flex-1 flex-col"
          >
            <ResponsiveDialogHeader className="px-4 pt-4 pb-2 sm:px-0 sm:pt-0">
              <ResponsiveDialogTitle>{t.workspaceTemplateRenameTitle}</ResponsiveDialogTitle>
            </ResponsiveDialogHeader>

            <div className="px-4 py-3 sm:px-0">
              <Field>
                <div className="flex items-center justify-between gap-2">
                  <FieldLabel htmlFor="workspace-template-rename">
                    {t.workspaceTemplateNameLabel}
                  </FieldLabel>
                  <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                    {renameValue.trim().length}/{WORKSPACE_TEMPLATE_NAME_MAX}
                  </span>
                </div>
                <Input
                  id="workspace-template-rename"
                  autoFocus
                  maxLength={WORKSPACE_TEMPLATE_NAME_MAX}
                  value={renameValue}
                  onChange={(event) => setRenameValue(event.target.value)}
                  className="h-10 rounded-md"
                />
              </Field>
            </div>

            <ResponsiveDialogFooter className="border-t border-border/60 px-4 pt-3 sm:border-0 sm:px-0 sm:pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setRenameTarget(null)}
                disabled={updateTemplate.isPending}
              >
                {t.cancelAction}
              </Button>
              <Button
                type="submit"
                disabled={!renameValue.trim() || updateTemplate.isPending}
              >
                {updateTemplate.isPending && (
                  <LoaderCircle aria-hidden="true" className="mr-1.5 size-4 animate-spin motion-reduce:animate-none" />
                )}
                {t.workspaceTemplateRenameSave}
              </Button>
            </ResponsiveDialogFooter>
          </form>
        </ResponsiveDialogContent>
      </ResponsiveDialog>

      {/* Delete confirmation dialog */}
      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t.workspaceTemplateDeleteTitle.replace("{name}", deleteTarget?.name ?? "")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t.workspaceTemplateDeleteDescription}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteTemplate.isPending}>{t.cancelAction}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              disabled={deleteTemplate.isPending}
              onClick={(event) => {
                event.preventDefault()
                if (deleteTarget) deleteTemplate.mutate(deleteTarget)
              }}
            >
              {deleteTemplate.isPending && (
                <LoaderCircle aria-hidden="true" className="mr-1.5 size-4 animate-spin motion-reduce:animate-none" />
              )}
              {t.workspaceTemplateDeleteAction}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
