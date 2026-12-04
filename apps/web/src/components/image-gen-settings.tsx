import { IMAGE_GEN_MODEL_MAX_LENGTH, type ImageGenSettings as ImageGenSettingsData } from "@clipper/shared"
import { useForm } from "@tanstack/react-form"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Check, CheckCircle2, Image, LoaderCircle, RotateCcw } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { getImageGenSettings, updateImageGenSettings, type ApiError } from "@/lib/api"
import { useT } from "@/lib/i18n"
import { cn } from "@/lib/utils"

export const IMAGE_GEN_MODEL_PRESETS = ["cx/gpt-image-1.5", "gpt-image-1"] as const

const imageGenSettingsKey = ["media", "image-settings"] as const

export function getImageGenStatus(
  draft: string,
  saved: string | null | undefined,
  t: ReturnType<typeof useT>["imageGenSettings"],
): { label: string; variant: "outline" | "secondary"; isDirty: boolean } {
  const normalizedSaved = (saved ?? "").trim()
  const isDirty = draft.trim() !== normalizedSaved
  if (isDirty) return { label: t.statusUnsaved, variant: "secondary", isDirty: true }
  if (normalizedSaved) return { label: t.statusCustom, variant: "outline", isDirty: false }
  return { label: t.statusDefault, variant: "outline", isDirty: false }
}

type ImageGenModelFieldsProps = {
  inputId: string
  inputRef?: React.RefObject<HTMLInputElement | null>
  value: string
  onChange: (value: string) => void
  onBlur?: () => void
  onReset?: () => void
  showInlineReset?: boolean
  disabled?: boolean
  hint: string
  error?: string | null
}

export function ImageGenModelFields({
  inputId,
  inputRef,
  value,
  onChange,
  onBlur,
  onReset,
  showInlineReset = false,
  disabled = false,
  hint,
  error,
}: ImageGenModelFieldsProps) {
  const t = useT().imageGenSettings
  const trimmed = value.trim()
  const hintId = `${inputId}-hint`
  const errorId = `${inputId}-error`
  const presetsLabelId = `${inputId}-presets-label`
  const describedBy = error ? `${hintId} ${errorId}` : hintId

  return (
    <div className="space-y-4">
      <Field data-invalid={Boolean(error) || undefined}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <FieldLabel htmlFor={inputId}>{t.fieldLabel}</FieldLabel>
          {trimmed.length > 0 && (
            <span className="font-mono text-xs tabular-nums text-muted-foreground" aria-hidden="true">
              {trimmed.length}/{IMAGE_GEN_MODEL_MAX_LENGTH}
            </span>
          )}
        </div>
        <Input
          ref={inputRef}
          id={inputId}
          name="imageGenModel"
          type="text"
          maxLength={IMAGE_GEN_MODEL_MAX_LENGTH}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          enterKeyHint="done"
          placeholder={t.placeholder}
          aria-describedby={describedBy}
          aria-invalid={Boolean(error) || undefined}
          disabled={disabled}
          className="min-h-11 font-mono text-base md:text-sm"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onBlur={onBlur}
        />
        <FieldDescription id={hintId} className="text-xs leading-5">
          {hint}
        </FieldDescription>
        {error && <FieldError id={errorId}>{error}</FieldError>}
      </Field>

      <div role="group" aria-labelledby={presetsLabelId} className="space-y-2">
        <span id={presetsLabelId} className="block text-xs font-medium text-muted-foreground">
          {t.presetsLabel}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          {IMAGE_GEN_MODEL_PRESETS.map((preset) => {
            const selected = trimmed === preset
            return (
              <Button
                key={preset}
                type="button"
                variant={selected ? "secondary" : "outline"}
                aria-pressed={selected}
                disabled={disabled}
                onClick={() => onChange(preset)}
                className={cn(
                  "min-h-11 max-w-full px-3 font-mono text-xs",
                  selected && "border-foreground/40 font-medium text-foreground",
                )}
              >
                {selected && <Check aria-hidden="true" className="size-3.5 shrink-0" />}
                <span className="truncate">{preset}</span>
              </Button>
            )
          })}
          {showInlineReset && onReset && trimmed.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              disabled={disabled}
              onClick={onReset}
              className="min-h-11 px-3 text-xs text-muted-foreground hover:text-foreground"
            >
              <RotateCcw aria-hidden="true" className="size-3.5 shrink-0" />
              {t.resetToDefault}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

export function ImageGenSettings() {
  const t = useT()
  const copy = t.imageGenSettings
  const client = useQueryClient()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [pendingAction, setPendingAction] = useState<"save" | "reset" | null>(null)
  const [justSaved, setJustSaved] = useState(false)
  const [validationError, setValidationError] = useState<string | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)

  const settingsQuery = useQuery<ImageGenSettingsData, ApiError>({
    queryKey: imageGenSettingsKey,
    queryFn: getImageGenSettings,
  })

  const saveMutation = useMutation({
    mutationFn: updateImageGenSettings,
    onSuccess: (next) => {
      client.setQueryData<ImageGenSettingsData>(imageGenSettingsKey, next)
      form.setFieldValue("imageGenModel", next.imageGenModel ?? "")
      setSubmitError(null)
      setValidationError(null)
      setJustSaved(true)
      toast.success(next.imageGenModel ? copy.savedToast : copy.resetToast)
    },
    onError: (error: ApiError) => {
      const message = error.serverMessage || copy.saveFailed
      setJustSaved(false)
      setSubmitError(message)
      toast.error(message)
    },
    onSettled: () => {
      setPendingAction(null)
    },
  })

  const form = useForm({
    defaultValues: { imageGenModel: settingsQuery.data?.imageGenModel ?? "" },
    onSubmit: async ({ value }) => {
      const trimmed = value.imageGenModel.trim()
      if (trimmed.length > IMAGE_GEN_MODEL_MAX_LENGTH) {
        setValidationError(copy.tooLong)
        inputRef.current?.focus()
        return
      }
      setValidationError(null)
      setSubmitError(null)
      setJustSaved(false)
      setPendingAction("save")
      try {
        await saveMutation.mutateAsync({ imageGenModel: trimmed })
      } catch {
        // Handled by mutation onError; preserve unsaved input.
      }
    },
  })

  useEffect(() => {
    if (!settingsQuery.data) return
    form.setFieldValue("imageGenModel", settingsQuery.data.imageGenModel ?? "")
  }, [settingsQuery.data, form])

  async function handleReset(clearLocal: () => void) {
    setValidationError(null)
    setSubmitError(null)
    setJustSaved(false)
    if (!settingsQuery.data?.imageGenModel) {
      clearLocal()
      return
    }
    setPendingAction("reset")
    try {
      await saveMutation.mutateAsync({ imageGenModel: "" })
    } catch {
      // Handled by mutation onError.
    }
  }

  return (
    <section aria-labelledby="image-gen-heading">
      <div className="mb-4">
        <h3 id="image-gen-heading" className="font-display text-lg font-medium tracking-[-.02em]">
          {copy.heading}
        </h3>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{copy.introWeb}</p>
      </div>

      {settingsQuery.isPending ? (
        <div aria-busy="true" className="space-y-3 rounded-xl border border-border bg-card p-4 sm:p-5">
          <p className="text-xs text-muted-foreground">{copy.loading}</p>
          <Skeleton className="h-11 w-full" />
          <div className="flex flex-wrap gap-2">
            <Skeleton className="h-11 w-40" />
            <Skeleton className="h-11 w-28" />
          </div>
        </div>
      ) : settingsQuery.isError ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>{settingsQuery.error.serverMessage || copy.loadError}</span>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => void settingsQuery.refetch()}>
              {t.retry}
            </Button>
          </AlertDescription>
        </Alert>
      ) : (
        <form
          aria-labelledby="image-gen-heading"
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            void form.handleSubmit()
          }}
          className="rounded-xl border border-border bg-card p-4 sm:p-5"
        >
          <form.Field name="imageGenModel">
            {(field) => {
              const savedModel = settingsQuery.data?.imageGenModel ?? null
              const status = getImageGenStatus(field.state.value, savedModel, copy)
              const busy = saveMutation.isPending
              const canReset = Boolean(savedModel || field.state.value.trim())

              return (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Image aria-hidden="true" className="size-4 text-accent" />
                      <h4 className="text-sm font-semibold">{copy.heading}</h4>
                    </div>
                    <Badge variant={status.variant} className="font-normal">
                      {status.label}
                    </Badge>
                  </div>

                  <ImageGenModelFields
                    inputId="web-image-gen-model"
                    inputRef={inputRef}
                    value={field.state.value}
                    disabled={busy}
                    hint={copy.hintWeb}
                    error={validationError}
                    onBlur={field.handleBlur}
                    onChange={(next) => {
                      if (validationError) setValidationError(null)
                      if (submitError) setSubmitError(null)
                      if (justSaved) setJustSaved(false)
                      field.handleChange(next)
                    }}
                  />

                  {submitError && (
                    <Alert variant="destructive">
                      <AlertDescription className="text-sm">{submitError}</AlertDescription>
                    </Alert>
                  )}

                  <div className="flex flex-wrap items-center gap-2.5 pt-1">
                    <Button type="submit" className="min-h-11 px-4" disabled={busy || !status.isDirty}>
                      {pendingAction === "save" && (
                        <LoaderCircle aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />
                      )}
                      {pendingAction === "save" ? copy.saving : copy.save}
                    </Button>
                    {canReset && (
                      <Button
                        type="button"
                        variant="outline"
                        className="min-h-11 px-4"
                        disabled={busy}
                        onClick={() => void handleReset(() => field.handleChange(""))}
                      >
                        {pendingAction === "reset" ? (
                          <LoaderCircle aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />
                        ) : (
                          <RotateCcw aria-hidden="true" className="size-3.5" />
                        )}
                        {pendingAction === "reset" ? copy.resetting : copy.resetToDefault}
                      </Button>
                    )}
                    <span role="status" aria-live="polite" className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                      {justSaved && (
                        <>
                          <CheckCircle2 aria-hidden="true" className="size-3.5 text-accent" />
                          {copy.savedStatus}
                        </>
                      )}
                    </span>
                  </div>
                </div>
              )
            }}
          </form.Field>
        </form>
      )}
    </section>
  )
}
