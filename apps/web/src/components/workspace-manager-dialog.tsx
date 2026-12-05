import {
  CLIP_GOALS,
  DEFAULT_HOOK_DISPLAY_MODE,
  DEFAULT_HOOK_OVERLAY_DURATION,
  HOOK_DISPLAY_MODES,
  HOOK_OVERLAY_DURATION_PRESETS,
  isClipGoal,
  MICRO_PROMPT_DEFAULT_TEXTS,
  MICRO_PROMPT_PRESET_IDS,
  normalizeWorkspaceCaptionContext,
  resolveMicroPromptText,
  WORKSPACE_CAPTION_TEXT_LIMITS,
  type HookDisplayMode,
  type HookOverlayDuration,
  type MicroPromptConfig,
  type MicroPromptPresetId,
  type WorkspaceCaptionContext,
  type WorkspaceEngagementSettings,
} from "@clipper/shared"
import { useForm } from "@tanstack/react-form"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Ban, BookmarkCheck, Folder, LoaderCircle, Pencil, Plus, Trash2, X } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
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
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { Skeleton } from "@/components/ui/skeleton"
import {
  createWorkspace,
  deleteWorkspace,
  updateWorkspace,
  workspacesKey,
  type ApiError,
  type CreateWorkspacePayload,
  type UpdateWorkspacePayload,
} from "@/lib/api"
import {
  extractWorkspaceEngagement,
  isHookDisplayMode,
  isMicroPromptPresetId,
  isYoutubeCategoryId,
  MICRO_PROMPT_TEXT_MAX,
  normalizeHookOverlayDuration,
  YOUTUBE_CATEGORIES,
} from "@/lib/engagement"
import { useLanguage, useT } from "@/lib/i18n"
import { cn } from "@/lib/utils"
import { buildTemplateSummaryChips } from "@/lib/workspace-templates"
import {
  buildWorkspaceSummaryLabels,
  useWorkspaces,
  WORKSPACE_COLOR_STYLES,
  WORKSPACE_COLORS,
  WORKSPACE_ICON_COMPONENTS,
  WORKSPACE_ICONS,
  WORKSPACE_MAX_PER_USER,
  WORKSPACE_NAME_MAX,
  workspaceColorDotClass,
  workspaceIconComponent,
  type WorkspaceColor,
  type WorkspaceIcon,
  type WorkspacePreset,
  type WorkspaceResponse,
} from "@/lib/workspaces"

export interface WorkspaceFormDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  workspace?: WorkspaceResponse | null
  activateOnCreate?: boolean
}

const DEFAULT_YOUTUBE_CATEGORY_VALUE = "__default__"

interface WorkspaceDefaultsFormValues extends WorkspaceCaptionContext {
  youtubeCategoryId?: string
  hookDisplayMode: HookDisplayMode
  hookOverlayDuration: HookOverlayDuration
  microPromptEnabled: boolean
  microPromptPresetId: MicroPromptPresetId
  microPromptText: string
}

const emptyCaptionContext: WorkspaceCaptionContext = {
  niche: "",
  channelHandle: "",
  brandVoice: "",
  captionCreditTemplate: "",
  defaultClipGoal: undefined,
}
const emptyEngagementDefaults: Omit<WorkspaceDefaultsFormValues, keyof WorkspaceCaptionContext> = {
  youtubeCategoryId: undefined,
  hookDisplayMode: DEFAULT_HOOK_DISPLAY_MODE,
  hookOverlayDuration: DEFAULT_HOOK_OVERLAY_DURATION,
  microPromptEnabled: false,
  microPromptPresetId: "debate",
  microPromptText: "",
}
const captionContextFieldClass = "min-h-11 border-ring focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:min-h-9"

export function WorkspaceFormDialog({
  open,
  onOpenChange,
  workspace = null,
  activateOnCreate = true,
}: WorkspaceFormDialogProps) {
  const t = useT()
  const { language } = useLanguage()
  const lang: "id" | "en" = language === "id" ? "id" : "en"
  const w = t.workspaces
  const client = useQueryClient()
  const { setActiveWorkspaceId, getCurrentPreset, hasPresetGetter } = useWorkspaces()

  const isEdit = Boolean(workspace)
  const [name, setName] = useState("")
  const [color, setColor] = useState<WorkspaceColor | null>(null)
  const [icon, setIcon] = useState<WorkspaceIcon | null>(null)
  const [draftPreset, setDraftPreset] = useState<WorkspacePreset | null>(null)
  const [presetTouched, setPresetTouched] = useState(false)
  const [formError, setFormError] = useState("")
  const captionDefaults = useMemo<WorkspaceDefaultsFormValues>(() => {
    const caption = normalizeWorkspaceCaptionContext(workspace?.captionContext ?? workspace?.preset)
    const engagement = extractWorkspaceEngagement(workspace)
    return {
      ...emptyCaptionContext,
      ...emptyEngagementDefaults,
      ...caption,
      youtubeCategoryId: engagement.youtubeCategoryId,
      hookDisplayMode: engagement.hookDisplayMode ?? DEFAULT_HOOK_DISPLAY_MODE,
      hookOverlayDuration: engagement.hookOverlayDuration ?? DEFAULT_HOOK_OVERLAY_DURATION,
      microPromptEnabled: Boolean(engagement.microPrompt?.enabled),
      microPromptPresetId: engagement.microPrompt?.presetId ?? "debate",
      microPromptText: engagement.microPrompt?.text ?? "",
    }
  }, [workspace])
  const captionForm = useForm({ defaultValues: captionDefaults })

  useEffect(() => {
    if (!open) return
    setName(workspace?.name ?? "")
    setColor(workspace?.color ?? null)
    setIcon(workspace?.icon ?? null)
    setDraftPreset(workspace?.preset ?? null)
    setPresetTouched(false)
    setFormError("")
    captionForm.reset(captionDefaults)
  }, [open, workspace, captionForm, captionDefaults])

  const summaryLabels = useMemo(() => buildWorkspaceSummaryLabels(t), [t])
  const presetChips = useMemo(
    () => (draftPreset ? buildTemplateSummaryChips(draftPreset, summaryLabels) : []),
    [draftPreset, summaryLabels],
  )

  const createMutation = useMutation({
    mutationFn: (payload: CreateWorkspacePayload) => createWorkspace(payload),
    onSuccess: (created) => {
      void client.invalidateQueries({ queryKey: workspacesKey })
      if (activateOnCreate) setActiveWorkspaceId(created.id)
      onOpenChange(false)
      toast.success(w.createdToast.replace("{name}", created.name))
    },
    onError: (err: Error) => {
      const apiErr = err as ApiError
      const msg = apiErr.serverMessage || apiErr.message || w.saveError
      setFormError(msg)
      toast.error(msg)
    },
  })

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: UpdateWorkspacePayload }) =>
      updateWorkspace(id, payload),
    onSuccess: (updated) => {
      void client.invalidateQueries({ queryKey: workspacesKey })
      onOpenChange(false)
      toast.success(w.updatedToast.replace("{name}", updated.name))
    },
    onError: (err: Error) => {
      const apiErr = err as ApiError
      const msg = apiErr.serverMessage || apiErr.message || w.saveError
      setFormError(msg)
      toast.error(msg)
    },
  })

  const pending = createMutation.isPending || updateMutation.isPending
  const trimmedName = name.trim()

  const handleCaptureCurrent = () => {
    const live = getCurrentPreset()
    if (!live) return
    setDraftPreset(live)
    setPresetTouched(true)
  }

  const handleClearPreset = () => {
    setDraftPreset(null)
    setPresetTouched(true)
  }

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    event.stopPropagation()
    if (pending) return
    if (!trimmedName) {
      setFormError(w.nameRequired)
      return
    }
    setFormError("")
    const values = captionForm.state.values
    const context = normalizeWorkspaceCaptionContext(values)
    const trimmedPrompt = values.microPromptText.trim().slice(0, MICRO_PROMPT_TEXT_MAX)
    const microPrompt: MicroPromptConfig = {
      presetId: values.microPromptPresetId,
      enabled: values.microPromptEnabled,
      ...(trimmedPrompt ? { text: trimmedPrompt } : {}),
    }
    const engagement: WorkspaceEngagementSettings = {
      ...(isYoutubeCategoryId(values.youtubeCategoryId) ? { youtubeCategoryId: values.youtubeCategoryId } : {}),
      hookDisplayMode: values.hookDisplayMode,
      hookOverlayDuration: normalizeHookOverlayDuration(values.hookOverlayDuration),
      microPrompt,
    }
    const hasCustomEngagement =
      Boolean(engagement.youtubeCategoryId) ||
      engagement.hookDisplayMode !== DEFAULT_HOOK_DISPLAY_MODE ||
      engagement.hookOverlayDuration !== DEFAULT_HOOK_OVERLAY_DURATION ||
      Boolean(microPrompt.enabled || microPrompt.text)
    const preset = draftPreset
      ? {
          ...draftPreset,
          ...emptyCaptionContext,
          ...context,
          youtubeCategoryId: engagement.youtubeCategoryId,
          hookDisplayMode: engagement.hookDisplayMode,
          hookOverlayDuration: engagement.hookOverlayDuration,
          microPrompt: engagement.microPrompt,
        }
      : Object.keys(context).length || hasCustomEngagement
        ? { ...context, ...engagement }
        : null

    if (workspace) {
      const payload: UpdateWorkspacePayload = {
        name: trimmedName,
        color,
        icon,
        ...(presetTouched || captionForm.state.isDirty ? { preset, ...engagement, youtubeCategoryId: engagement.youtubeCategoryId ?? null } : {}),
      }
      updateMutation.mutate({ id: workspace.id, payload })
    } else {
      const payload: CreateWorkspacePayload = {
        name: trimmedName,
        color,
        icon,
        ...(preset ? { preset } : {}),
        ...(hasCustomEngagement ? engagement : {}),
      }
      createMutation.mutate(payload)
    }
  }

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next)
      }}
    >
      <ResponsiveDialogContent className="flex flex-col overflow-clip sm:max-w-lg" mobileClassName="overflow-clip">
        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col overflow-clip">
          <ResponsiveDialogHeader className="z-10 bg-card px-4 pt-4 pb-2 sm:px-0 sm:pt-0">
            <ResponsiveDialogTitle>{isEdit ? w.editTitle : w.createTitle}</ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              {isEdit ? w.editDescription : w.createDescription}
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>

          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-4 py-3 sm:px-0">
            {formError && (
              <Alert variant="destructive">
                <AlertDescription>{formError}</AlertDescription>
              </Alert>
            )}

            <Field>
              <div className="flex items-center justify-between gap-2">
                <FieldLabel htmlFor="workspace-form-name">{w.nameLabel}</FieldLabel>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {trimmedName.length}/{WORKSPACE_NAME_MAX}
                </span>
              </div>
              <Input
                id="workspace-form-name"
                autoFocus
                maxLength={WORKSPACE_NAME_MAX}
                placeholder={w.namePlaceholder}
                value={name}
                onChange={(event) => {
                  setName(event.target.value)
                  if (formError) setFormError("")
                }}
                className="h-11 rounded-md sm:h-10"
              />
            </Field>

            <Field>
              <FieldLabel>{w.colorLabel}</FieldLabel>
              <div role="radiogroup" aria-label={w.colorLabel} className="mt-1.5 flex flex-wrap gap-2">
                <button
                  type="button"
                  role="radio"
                  aria-checked={color === null}
                  aria-label={w.colorNone}
                  title={w.colorNone}
                  onClick={() => setColor(null)}
                  className={cn(
                    "grid size-11 place-items-center rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:size-9",
                    color === null
                      ? "border-foreground bg-secondary text-foreground ring-1 ring-foreground/25"
                      : "border-border bg-card text-muted-foreground hover:bg-secondary/60 hover:text-foreground",
                  )}
                >
                  <Ban aria-hidden="true" className="size-3.5" />
                </button>
                {WORKSPACE_COLORS.map((key) => {
                  const selected = color === key
                  const label = w.colors[key]
                  return (
                    <button
                      key={key}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-label={label}
                      title={label}
                      onClick={() => setColor(key)}
                      className={cn(
                        "grid size-11 place-items-center rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:size-9",
                        selected
                          ? "border-foreground bg-secondary ring-2 ring-foreground/30"
                          : "border-border bg-card hover:bg-secondary/60",
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "size-4 rounded-full ring-1 ring-black/15 dark:ring-white/20",
                          WORKSPACE_COLOR_STYLES[key].swatch,
                        )}
                      />
                    </button>
                  )
                })}
              </div>
            </Field>

            <Field>
              <FieldLabel>{w.iconLabel}</FieldLabel>
              <div role="radiogroup" aria-label={w.iconLabel} className="mt-1.5 flex flex-wrap gap-2">
                <button
                  type="button"
                  role="radio"
                  aria-checked={icon === null}
                  aria-label={w.iconNone}
                  title={w.iconNone}
                  onClick={() => setIcon(null)}
                  className={cn(
                    "grid size-11 place-items-center rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:size-9",
                    icon === null
                      ? "border-foreground bg-secondary text-foreground ring-1 ring-foreground/25"
                      : "border-border bg-card text-muted-foreground hover:bg-secondary/60 hover:text-foreground",
                  )}
                >
                  <Ban aria-hidden="true" className="size-3.5" />
                </button>
                {WORKSPACE_ICONS.map((key) => {
                  const IconComponent = WORKSPACE_ICON_COMPONENTS[key]
                  const selected = icon === key
                  const label = w.icons[key]
                  return (
                    <button
                      key={key}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-label={label}
                      title={label}
                      onClick={() => setIcon(key)}
                      className={cn(
                        "grid size-11 place-items-center rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:size-9",
                        selected
                          ? "border-foreground bg-secondary text-foreground ring-1 ring-foreground/25"
                          : "border-border bg-card text-muted-foreground hover:bg-secondary/60 hover:text-foreground",
                      )}
                    >
                      <IconComponent aria-hidden="true" className="size-4" />
                    </button>
                  )
                })}
              </div>
            </Field>

            <Field>
              <FieldLabel>{w.presetLabel}</FieldLabel>
              <div className="mt-1.5 space-y-2.5 rounded-lg border border-border bg-secondary/25 p-3">
                {draftPreset ? (
                  <div className="flex flex-wrap gap-1.5">
                    {presetChips.map((chip) => (
                      <Badge key={chip} variant="secondary" className="text-[11px] font-normal">
                        {chip}
                      </Badge>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {presetTouched && workspace?.preset ? w.presetClearedNote : w.presetEmpty}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  {hasPresetGetter ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={pending}
                      onClick={handleCaptureCurrent}
                      className="min-h-10 gap-1.5 text-xs sm:min-h-8"
                    >
                      <BookmarkCheck aria-hidden="true" className="size-3.5" />
                      {draftPreset ? w.presetUpdateAction : w.presetCaptureAction}
                    </Button>
                  ) : (
                    <FieldDescription className="text-xs leading-relaxed">
                      {w.presetCaptureFromDashboard}
                    </FieldDescription>
                  )}
                  {draftPreset && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      onClick={handleClearPreset}
                      className="min-h-10 gap-1 text-xs text-muted-foreground hover:text-destructive sm:min-h-8"
                    >
                      <X aria-hidden="true" className="size-3.5" />
                      {w.presetClearAction}
                    </Button>
                  )}
                </div>
              </div>
            </Field>

            <fieldset disabled={pending} className="min-w-0 space-y-3 border-t border-border pt-4">
              <legend className="pr-2 text-sm font-medium">{w.captionContextLabel}</legend>
              <p className="text-xs text-muted-foreground">{w.captionContextHint}</p>
              <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                {(["niche", "channelHandle", "brandVoice", "captionCreditTemplate"] as const).map((key) => (
                  <captionForm.Field key={key} name={key}>
                    {(field) => (
                      <Field className={key === "brandVoice" || key === "captionCreditTemplate" ? "sm:col-span-2" : undefined}>
                        <FieldLabel htmlFor={`workspace-${key}`}>{w.captionContextFields[key]}</FieldLabel>
                        <Input
                          id={`workspace-${key}`}
                          value={field.state.value ?? ""}
                          maxLength={WORKSPACE_CAPTION_TEXT_LIMITS[key]}
                          onChange={(event) => field.handleChange(event.target.value)}
                          onBlur={field.handleBlur}
                          aria-describedby={key === "captionCreditTemplate" ? "workspace-caption-credit-hint" : undefined}
                          className={captionContextFieldClass}
                        />
                        {key === "captionCreditTemplate" && <FieldDescription id="workspace-caption-credit-hint">{w.captionCreditHint}</FieldDescription>}
                      </Field>
                    )}
                  </captionForm.Field>
                ))}
                <captionForm.Field name="defaultClipGoal">
                  {(field) => (
                    <Field>
                      <FieldLabel htmlFor="workspace-defaultClipGoal">{w.captionContextFields.defaultClipGoal}</FieldLabel>
                      <Select disabled={pending} value={field.state.value ?? "reach"}
                        onValueChange={(value) => field.handleChange(isClipGoal(value) ? value : undefined)}>
                        <SelectTrigger id="workspace-defaultClipGoal" className={cn(captionContextFieldClass, "w-full cursor-pointer")}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent position="popper">
                          {CLIP_GOALS.map((goal) => (
                            <SelectItem key={goal} value={goal}>{t.captionGoals[goal]}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </Field>
                  )}
                </captionForm.Field>
              </div>
            </fieldset>

            <fieldset disabled={pending} className="min-w-0 space-y-4 border-t border-border pt-4">
              <legend className="pr-2 text-sm font-medium">{w.engagementSectionLabel}</legend>
              <p className="text-xs text-muted-foreground">{w.engagementSectionHint}</p>

              <captionForm.Field name="youtubeCategoryId">
                {(field) => (
                  <Field>
                    <FieldLabel htmlFor="workspace-youtubeCategoryId">{t.youtubeCategoryLabel}</FieldLabel>
                    <Select
                      disabled={pending}
                      value={field.state.value ?? DEFAULT_YOUTUBE_CATEGORY_VALUE}
                      onValueChange={(value) =>
                        field.handleChange(
                          value === DEFAULT_YOUTUBE_CATEGORY_VALUE
                            ? undefined
                            : isYoutubeCategoryId(value)
                              ? value
                              : undefined,
                        )
                      }
                    >
                      <SelectTrigger
                        id="workspace-youtubeCategoryId"
                        data-testid="workspace-youtube-category"
                        aria-describedby="workspace-youtube-category-hint"
                        className={cn(captionContextFieldClass, "w-full cursor-pointer")}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent position="popper">
                        <SelectItem value={DEFAULT_YOUTUBE_CATEGORY_VALUE}>
                          {t.youtubeCategoryWorkspaceDefault}
                        </SelectItem>
                        {YOUTUBE_CATEGORIES.map((category) => (
                          <SelectItem key={category.id} value={category.id}>
                            {t.youtubeCategories[category.key]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FieldDescription id="workspace-youtube-category-hint">
                      {t.youtubeCategoryHint}
                    </FieldDescription>
                  </Field>
                )}
              </captionForm.Field>

              <captionForm.Field name="hookDisplayMode">
                {(modeField) => (
                  <div className="space-y-3">
                    <Field>
                      <FieldLabel>{t.hookDisplayModeLabel}</FieldLabel>
                      <ToggleGroup
                        type="single"
                        value={modeField.state.value}
                        onValueChange={(value) => {
                          if (isHookDisplayMode(value)) modeField.handleChange(value)
                        }}
                        aria-label={t.hookDisplayModeLabel}
                        data-testid="workspace-hook-display-mode"
                        spacing={1}
                        className="grid w-full grid-cols-2 rounded-lg border border-border bg-secondary/40 p-0.5"
                      >
                        {HOOK_DISPLAY_MODES.map((modeOption) => (
                          <ToggleGroupItem
                            key={modeOption}
                            value={modeOption}
                            size="sm"
                            className="min-h-11 rounded-md px-2 text-xs font-medium data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs sm:min-h-9"
                          >
                            {t.hookDisplayModes[modeOption]}
                          </ToggleGroupItem>
                        ))}
                      </ToggleGroup>
                      <FieldDescription>{t.hookDisplayModeHints[modeField.state.value]}</FieldDescription>
                    </Field>

                    {modeField.state.value === "live_overlay" && (
                      <captionForm.Field name="hookOverlayDuration">
                        {(durationField) => (
                          <Field>
                            <FieldLabel>{t.hookOverlayDurationLabel}</FieldLabel>
                            <ToggleGroup
                              type="single"
                              value={String(durationField.state.value)}
                              onValueChange={(value) => {
                                if (!value) return
                                const next: HookOverlayDuration =
                                  value === "full_clip" ? "full_clip" : Number(value)
                                durationField.handleChange(next)
                              }}
                              aria-label={t.hookOverlayDurationLabel}
                              data-testid="workspace-hook-overlay-duration"
                              spacing={1}
                              className="grid w-full grid-cols-4 rounded-lg border border-border bg-secondary/40 p-0.5"
                            >
                              {HOOK_OVERLAY_DURATION_PRESETS.map((sec) => (
                                <ToggleGroupItem
                                  key={sec}
                                  value={String(sec)}
                                  size="sm"
                                  className="min-h-11 rounded-md px-2 font-mono text-xs tabular-nums data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs sm:min-h-9"
                                >
                                  {sec}s
                                </ToggleGroupItem>
                              ))}
                              <ToggleGroupItem
                                value="full_clip"
                                size="sm"
                                className="min-h-11 rounded-md px-2 text-xs data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs sm:min-h-9"
                              >
                                {t.hookOverlayDurationFull}
                              </ToggleGroupItem>
                            </ToggleGroup>
                          </Field>
                        )}
                      </captionForm.Field>
                    )}
                  </div>
                )}
              </captionForm.Field>

              <captionForm.Subscribe
                selector={(state) => ({
                  enabled: state.values.microPromptEnabled,
                  presetId: state.values.microPromptPresetId,
                  text: state.values.microPromptText,
                  niche: state.values.niche,
                  channelHandle: state.values.channelHandle,
                })}
              >
                {({ enabled, presetId, text, niche, channelHandle }) => {
                  const defaultPresetText = MICRO_PROMPT_DEFAULT_TEXTS[presetId][lang]
                  const resolvedPreview = resolveMicroPromptText(
                    { presetId, enabled, text },
                    lang,
                    { niche, channelHandle },
                  )
                  return (
                    <div className="space-y-3 rounded-lg border border-border bg-secondary/20 p-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 space-y-0.5">
                          <FieldLabel htmlFor="workspace-microPrompt-enabled">
                            {t.microPromptEnable}
                          </FieldLabel>
                          <p className="text-xs text-muted-foreground">{t.microPromptEnableHint}</p>
                        </div>
                        <captionForm.Field name="microPromptEnabled">
                          {(enabledField) => (
                            <Switch
                              id="workspace-microPrompt-enabled"
                              data-testid="workspace-micro-prompt-toggle"
                              checked={enabledField.state.value}
                              disabled={pending}
                              onCheckedChange={enabledField.handleChange}
                            />
                          )}
                        </captionForm.Field>
                      </div>

                      {enabled && (
                        <div className="space-y-3 border-t border-border/70 pt-3">
                          <captionForm.Field name="microPromptPresetId">
                            {(presetField) => (
                              <Field>
                                <FieldLabel>{t.microPromptPresetLabel}</FieldLabel>
                                <ToggleGroup
                                  type="single"
                                  value={presetField.state.value}
                                  onValueChange={(value) => {
                                    if (!isMicroPromptPresetId(value)) return
                                    const prevDefaultId = MICRO_PROMPT_DEFAULT_TEXTS[presetField.state.value].id
                                    const prevDefaultEn = MICRO_PROMPT_DEFAULT_TEXTS[presetField.state.value].en
                                    presetField.handleChange(value)
                                    const trimmed = captionForm.state.values.microPromptText.trim()
                                    if (trimmed === prevDefaultId || trimmed === prevDefaultEn) {
                                      captionForm.setFieldValue("microPromptText", "")
                                    }
                                  }}
                                  aria-label={t.microPromptPresetLabel}
                                  data-testid="workspace-micro-prompt-preset"
                                  spacing={1}
                                  className="grid w-full grid-cols-2 gap-1 sm:grid-cols-4"
                                >
                                  {MICRO_PROMPT_PRESET_IDS.map((id) => (
                                    <ToggleGroupItem
                                      key={id}
                                      value={id}
                                      variant="outline"
                                      size="sm"
                                      className="min-h-11 rounded-md px-2 text-xs font-medium data-[state=on]:border-foreground data-[state=on]:bg-card data-[state=on]:text-foreground sm:min-h-8"
                                    >
                                      {t.microPromptPresets[id]}
                                    </ToggleGroupItem>
                                  ))}
                                </ToggleGroup>
                              </Field>
                            )}
                          </captionForm.Field>

                          <captionForm.Field name="microPromptText">
                            {(textField) => (
                              <Field>
                                <div className="flex items-center justify-between gap-2">
                                  <FieldLabel htmlFor="workspace-microPrompt-text">
                                    {t.microPromptTextLabel}
                                  </FieldLabel>
                                  <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                                    {textField.state.value.length}/{MICRO_PROMPT_TEXT_MAX}
                                  </span>
                                </div>
                                <Input
                                  id="workspace-microPrompt-text"
                                  data-testid="workspace-micro-prompt-text"
                                  value={textField.state.value}
                                  maxLength={MICRO_PROMPT_TEXT_MAX}
                                  placeholder={defaultPresetText}
                                  onChange={(event) => textField.handleChange(event.target.value)}
                                  onBlur={textField.handleBlur}
                                  aria-describedby="workspace-micro-prompt-hint"
                                  className={captionContextFieldClass}
                                />
                                <FieldDescription id="workspace-micro-prompt-hint">
                                  {t.microPromptTextHint}
                                </FieldDescription>
                              </Field>
                            )}
                          </captionForm.Field>

                          {resolvedPreview && (
                            <p
                              data-testid="workspace-micro-prompt-preview"
                              className="flex flex-wrap items-center gap-1.5 rounded-md border border-border/70 bg-background px-2.5 py-1.5 text-xs text-foreground"
                            >
                              <span className="text-muted-foreground">{t.microPromptPreviewLabel}</span>
                              <span className="font-medium break-words">{resolvedPreview}</span>
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  )
                }}
              </captionForm.Subscribe>
            </fieldset>
          </div>

          <ResponsiveDialogFooter className="z-10 border-t border-border/60 bg-card px-4 pt-3 sm:border-0 sm:px-0 sm:pt-3">
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => onOpenChange(false)}
              className="min-h-11 sm:min-h-9"
            >
              {t.cancelAction}
            </Button>
            <Button
              type="submit"
              disabled={!trimmedName || pending}
              className="min-h-11 sm:min-h-9"
            >
              {pending && (
                <LoaderCircle aria-hidden="true" className="mr-1.5 size-4 animate-spin motion-reduce:animate-none" />
              )}
              {isEdit
                ? pending
                  ? w.saving
                  : w.saveChanges
                : pending
                  ? w.creating
                  : w.createSubmit}
            </Button>
          </ResponsiveDialogFooter>
        </form>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}

export function WorkspaceDeleteAlert({
  workspace,
  onOpenChange,
}: {
  workspace: WorkspaceResponse | null
  onOpenChange: (open: boolean) => void
}) {
  const t = useT()
  const w = t.workspaces
  const client = useQueryClient()
  const { activeWorkspaceId, setActiveWorkspaceId } = useWorkspaces()

  const removeMutation = useMutation({
    mutationFn: (target: WorkspaceResponse) => deleteWorkspace(target.id),
    onSuccess: (_void, deleted) => {
      if (activeWorkspaceId === deleted.id) {
        setActiveWorkspaceId("all")
      }
      void client.invalidateQueries({ queryKey: workspacesKey })
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: ["clips"] })
      onOpenChange(false)
      toast.success(w.deletedToast.replace("{name}", deleted.name))
    },
    onError: () => {
      toast.error(w.deleteError)
    },
  })

  return (
    <AlertDialog
      open={Boolean(workspace)}
      onOpenChange={(open) => {
        if (!removeMutation.isPending) onOpenChange(open)
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {w.deleteConfirmTitle.replace("{name}", workspace?.name ?? "")}
          </AlertDialogTitle>
          <AlertDialogDescription>{w.deleteConfirmDescription}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={removeMutation.isPending}>{t.cancelAction}</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-white hover:bg-destructive/90 dark:bg-red-700 dark:hover:bg-red-700/90"
            disabled={removeMutation.isPending}
            onClick={(event) => {
              event.preventDefault()
              if (workspace) removeMutation.mutate(workspace)
            }}
          >
            {removeMutation.isPending && (
              <LoaderCircle aria-hidden="true" className="mr-1.5 size-4 animate-spin motion-reduce:animate-none" />
            )}
            {w.deleteAction}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export function WorkspaceManagerList({
  onSelectWorkspace,
}: {
  onSelectWorkspace?: (workspaceId: string) => void
}) {
  const t = useT()
  const w = t.workspaces
  const { workspaces, isPending, isError, refetch, activeWorkspaceId, setActiveWorkspaceId } = useWorkspaces()
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<WorkspaceResponse | null>(null)
  const [deleting, setDeleting] = useState<WorkspaceResponse | null>(null)

  const summaryLabels = useMemo(() => buildWorkspaceSummaryLabels(t), [t])
  const limitReached = workspaces.length >= WORKSPACE_MAX_PER_USER

  const openCreate = () => {
    setEditing(null)
    setFormOpen(true)
  }

  const openEdit = (workspace: WorkspaceResponse) => {
    setEditing(workspace)
    setFormOpen(true)
  }

  const formatJobsCount = (count: number) =>
    count === 1 ? w.jobsCountOne : w.jobsCountMany.replace("{count}", String(count))

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {workspaces.length} / {WORKSPACE_MAX_PER_USER}
        </span>
        <Button
          type="button"
          size="sm"
          disabled={limitReached}
          onClick={openCreate}
          className="min-h-10 gap-1.5 sm:min-h-9"
        >
          <Plus aria-hidden="true" className="size-4" />
          {w.newAction}
        </Button>
      </div>

      {limitReached && (
        <p className="text-xs text-muted-foreground">
          {w.limitReached.replace("{max}", String(WORKSPACE_MAX_PER_USER))}
        </p>
      )}

      {isPending ? (
        <div className="space-y-2" role="status" aria-label={t.loading}>
          <Skeleton className="h-16 w-full rounded-lg" />
          <Skeleton className="h-16 w-full rounded-lg" />
        </div>
      ) : isError ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>{w.loadError}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
              {t.retry}
            </Button>
          </AlertDescription>
        </Alert>
      ) : workspaces.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-secondary/15 px-5 py-8 text-center">
          <Folder aria-hidden="true" className="mx-auto size-6 text-muted-foreground" />
          <p className="mt-2.5 text-sm font-medium text-foreground">{w.emptyTitle}</p>
          <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-muted-foreground">
            {w.emptyDescription}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={openCreate} className="mt-4 min-h-10 gap-1.5 sm:min-h-9">
            <Plus aria-hidden="true" className="size-4" />
            {w.newAction}
          </Button>
        </div>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border bg-card">
          {workspaces.map((workspace) => {
            const dotClass = workspaceColorDotClass(workspace.color)
            const IconComponent = workspaceIconComponent(workspace.icon)
            const isActive = activeWorkspaceId === workspace.id
            const chips = workspace.preset
              ? buildTemplateSummaryChips(workspace.preset, summaryLabels)
              : []

            return (
              <li
                key={workspace.id}
                className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3 transition-colors hover:bg-secondary/25 sm:flex-nowrap"
              >
                <button
                  type="button"
                  onClick={() => {
                    setActiveWorkspaceId(workspace.id)
                    onSelectWorkspace?.(workspace.id)
                  }}
                  className="flex min-h-11 min-w-0 flex-1 items-start gap-3 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-md border border-border bg-secondary/40 text-foreground">
                    <IconComponent aria-hidden="true" className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      {dotClass && (
                        <span
                          aria-hidden="true"
                          className={cn("size-2 shrink-0 rounded-full", dotClass)}
                        />
                      )}
                      <span className="truncate text-sm font-medium text-foreground">
                        {workspace.name}
                      </span>
                      {isActive && (
                        <Badge variant="secondary" className="h-5 px-1.5 text-[10px] font-medium">
                          {w.activeBadge}
                        </Badge>
                      )}
                      {workspace.preset && (
                        <Badge variant="outline" className="h-5 px-1.5 text-[10px] font-normal">
                          {w.presetSavedBadge}
                        </Badge>
                      )}
                    </span>
                    <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                      <span className="font-mono tabular-nums">{formatJobsCount(workspace.jobsCount)}</span>
                      {chips.length > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="line-clamp-1">{chips.join(" · ")}</span>
                        </>
                      )}
                    </span>
                  </span>
                </button>

                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={`${w.editAction}: ${workspace.name}`}
                    title={w.editAction}
                    onClick={() => openEdit(workspace)}
                    className="size-11 rounded-lg text-muted-foreground hover:text-foreground sm:size-8"
                  >
                    <Pencil aria-hidden="true" className="size-4 sm:size-3.5" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={`${w.deleteAction}: ${workspace.name}`}
                    title={w.deleteAction}
                    onClick={() => setDeleting(workspace)}
                    className="size-11 rounded-lg text-muted-foreground hover:bg-destructive/10 hover:text-destructive sm:size-8"
                  >
                    <Trash2 aria-hidden="true" className="size-4 sm:size-3.5" />
                  </Button>
                </div>
              </li>
            )
          })}
        </ul>
      )}

      <WorkspaceFormDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        workspace={editing}
      />

      <WorkspaceDeleteAlert
        workspace={deleting}
        onOpenChange={(open) => {
          if (!open) setDeleting(null)
        }}
      />
    </div>
  )
}

export function WorkspaceManagerDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const t = useT()
  const w = t.workspaces

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent className="sm:max-w-xl">
        <ResponsiveDialogHeader className="px-4 pt-4 pb-2 sm:px-0 sm:pt-0">
          <ResponsiveDialogTitle>{w.manageTitle}</ResponsiveDialogTitle>
          <ResponsiveDialogDescription>{w.manageDescription}</ResponsiveDialogDescription>
        </ResponsiveDialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-0 sm:pb-1">
          <WorkspaceManagerList onSelectWorkspace={() => onOpenChange(false)} />
        </div>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
