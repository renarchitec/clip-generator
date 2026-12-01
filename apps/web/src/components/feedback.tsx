import { useEffect, useId, useState } from "react"
import { useForm } from "@tanstack/react-form"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useRouterState } from "@tanstack/react-router"
import { CheckCircle2, LoaderCircle, MessageSquare, Send, Star } from "lucide-react"
import { toast } from "sonner"
import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_COMMENT_MAX,
  listMyFeedback,
  submitFeedback,
  type ApiError,
  type FeedbackCategory,
  type FeedbackItemResponse,
  type FeedbackSource,
} from "@/lib/api"
import { useLanguage, useT } from "@/lib/i18n"
import { cn } from "@/lib/utils"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"

const RATINGS = [1, 2, 3, 4, 5] as const

function formatShortDate(iso: string, locale: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  return date.toLocaleDateString(locale === "id" ? "id-ID" : "en-US", {
    day: "2-digit",
    month: "short",
  })
}

export function StarRatingDisplay({
  rating,
  className,
}: {
  rating: number
  className?: string
}) {
  return (
    <span
      className={cn("inline-flex items-center gap-0.5", className)}
      aria-label={`${rating}/5`}
    >
      {RATINGS.map((star) => (
        <Star
          key={star}
          aria-hidden="true"
          className={cn(
            "size-3.5",
            star <= rating
              ? "fill-amber-400 text-amber-500 dark:fill-amber-400 dark:text-amber-400"
              : "text-muted-foreground/35",
          )}
        />
      ))}
    </span>
  )
}

function StarRatingInput({
  value,
  onChange,
  disabled,
  invalid,
  labelId,
}: {
  value: number
  onChange: (next: number) => void
  disabled?: boolean
  invalid?: boolean
  labelId: string
}) {
  const t = useT()
  const [hovered, setHovered] = useState(0)
  const displayValue = hovered || value
  const activeLabel =
    displayValue >= 1 && displayValue <= 5
      ? t.feedbackRatingLabels[displayValue as 1 | 2 | 3 | 4 | 5]
      : ""

  return (
    <div className="flex flex-wrap items-center gap-2">
      <div
        role="radiogroup"
        aria-labelledby={labelId}
        aria-invalid={invalid || undefined}
        className="inline-flex items-center gap-1"
        onMouseLeave={() => setHovered(0)}
      >
        {RATINGS.map((star) => {
          const filled = star <= displayValue
          return (
            <button
              key={star}
              type="button"
              role="radio"
              aria-checked={value === star}
              aria-label={t.feedbackRatingStar.replace("{rating}", String(star))}
              disabled={disabled}
              onMouseEnter={() => setHovered(star)}
              onFocus={() => setHovered(0)}
              onClick={() => onChange(star)}
              onKeyDown={(event) => {
                if (event.key === "ArrowRight" || event.key === "ArrowUp") {
                  event.preventDefault()
                  onChange(Math.min(5, (value || 0) + 1))
                } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
                  event.preventDefault()
                  onChange(Math.max(1, (value || 2) - 1))
                }
              }}
              className={cn(
                "inline-flex size-11 items-center justify-center rounded-lg border transition-colors sm:size-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
                filled
                  ? "border-amber-400/50 bg-amber-500/10 text-amber-500 dark:border-amber-400/40 dark:bg-amber-400/10 dark:text-amber-400"
                  : "border-border bg-background text-muted-foreground hover:border-border/80 hover:bg-secondary hover:text-foreground",
              )}
            >
              <Star
                aria-hidden="true"
                className={cn("size-5 transition-transform", filled && "fill-current scale-105")}
              />
            </button>
          )
        })}
      </div>
      {displayValue > 0 && (
        <span className="text-xs font-medium tabular-nums text-muted-foreground">
          {displayValue}/5 · {activeLabel}
        </span>
      )}
    </div>
  )
}

interface FeedbackFormProps {
  source: FeedbackSource
  jobId?: string
  defaultComment?: string
  defaultCategory?: FeedbackCategory
  isFailedJob?: boolean
  variant?: "dialog" | "inline"
  onSubmitted?: (item: FeedbackItemResponse) => void
  onCancel?: () => void
}

export function FeedbackForm({
  source,
  jobId,
  defaultComment = "",
  defaultCategory = "general",
  isFailedJob = false,
  variant = "dialog",
  onSubmitted,
  onCancel,
}: FeedbackFormProps) {
  const t = useT()
  const client = useQueryClient()
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const ratingLabelId = useId()
  const commentId = useId()
  const [ratingError, setRatingError] = useState("")
  const [submitError, setSubmitError] = useState("")

  const mutation = useMutation({
    mutationFn: submitFeedback,
    onSuccess: (created) => {
      setSubmitError("")
      setRatingError("")
      toast.success(t.feedbackSubmittedToast)
      void client.invalidateQueries({ queryKey: ["feedback", "me"] })
      void client.invalidateQueries({ queryKey: ["admin", "feedback"] })
      void client.invalidateQueries({ queryKey: ["admin", "overview"] })
      form.reset()
      onSubmitted?.(created)
    },
    onError: (err: Error) => {
      const apiErr = err as Partial<ApiError>
      if (apiErr.status === 429) {
        setSubmitError(t.feedbackRateLimited)
      } else {
        setSubmitError(apiErr.serverMessage || t.feedbackSubmitError)
      }
    },
  })

  const form = useForm({
    defaultValues: {
      rating: 0,
      category: defaultCategory,
      comment: defaultComment,
    },
    onSubmit: async ({ value }) => {
      if (value.rating < 1 || value.rating > 5) {
        setRatingError(t.feedbackRatingRequired)
        return
      }
      setRatingError("")
      setSubmitError("")
      await mutation.mutateAsync({
        rating: value.rating,
        category: value.category,
        comment: value.comment.trim() ? value.comment.trim() : undefined,
        jobId,
        source,
        pagePath: pathname,
      })
    },
  })

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        void form.handleSubmit()
      }}
      className="space-y-4"
    >
      <div
        className={cn(
          "grid gap-4",
          variant === "inline" ? "lg:grid-cols-[auto_minmax(0,1fr)] lg:items-start lg:gap-6" : "",
        )}
      >
        <form.Field name="rating">
          {(field) => (
            <Field data-invalid={Boolean(ratingError)}>
              <FieldLabel id={ratingLabelId}>{t.feedbackRatingLabel}</FieldLabel>
              <StarRatingInput
                value={field.state.value}
                onChange={(next) => {
                  field.handleChange(next)
                  if (ratingError) setRatingError("")
                }}
                disabled={mutation.isPending}
                invalid={Boolean(ratingError)}
                labelId={ratingLabelId}
              />
              {ratingError && (
                <FieldDescription className="text-destructive">{ratingError}</FieldDescription>
              )}
            </Field>
          )}
        </form.Field>

        <form.Field name="category">
          {(field) => (
            <Field>
              <FieldLabel>{t.feedbackCategoryLabel}</FieldLabel>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label={t.feedbackCategoryLabel}>
                {FEEDBACK_CATEGORIES.map((cat) => {
                  const selected = field.state.value === cat
                  return (
                    <button
                      key={cat}
                      type="button"
                      aria-pressed={selected}
                      disabled={mutation.isPending}
                      onClick={() => field.handleChange(cat)}
                      className={cn(
                        "inline-flex min-h-10 items-center rounded-md border px-3 py-1.5 text-xs transition-colors sm:min-h-8 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
                        selected
                          ? "border-accent bg-accent/15 font-medium text-foreground"
                          : "border-border bg-background text-muted-foreground hover:bg-secondary hover:text-foreground",
                      )}
                    >
                      {t.feedbackCategories[cat]}
                    </button>
                  )
                })}
              </div>
            </Field>
          )}
        </form.Field>
      </div>

      <form.Field name="comment">
        {(field) => (
          <Field>
            <div className="flex items-center justify-between gap-2">
              <FieldLabel htmlFor={commentId}>{t.feedbackCommentLabel}</FieldLabel>
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                {field.state.value.length}/{FEEDBACK_COMMENT_MAX}
              </span>
            </div>
            <textarea
              id={commentId}
              name="comment"
              rows={variant === "inline" ? 2 : 3}
              maxLength={FEEDBACK_COMMENT_MAX}
              value={field.state.value}
              onChange={(event) => field.handleChange(event.target.value)}
              disabled={mutation.isPending}
              placeholder={
                isFailedJob
                  ? t.feedbackCommentPlaceholderFailed
                  : t.feedbackCommentPlaceholder
              }
              className="field-sizing-content max-h-44 min-h-20 w-full resize-y rounded-lg border border-input bg-background px-3 py-2.5 text-sm leading-6 outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60"
            />
          </Field>
        )}
      </form.Field>

      {submitError && (
        <Alert variant="destructive">
          <AlertDescription>{submitError}</AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {onCancel && (
          <Button
            type="button"
            variant="outline"
            className="min-h-11 sm:min-h-9"
            disabled={mutation.isPending}
            onClick={onCancel}
          >
            {t.cancelAction}
          </Button>
        )}
        <Button
          type="submit"
          className="min-h-11 gap-2 sm:min-h-9"
          disabled={mutation.isPending}
        >
          {mutation.isPending ? (
            <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
          ) : (
            <Send aria-hidden="true" className="size-3.5" />
          )}
          {mutation.isPending ? t.feedbackSubmitting : t.feedbackSubmit}
        </Button>
      </div>
    </form>
  )
}

export function FeedbackDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const t = useT()
  const { language } = useLanguage()
  const [submitted, setSubmitted] = useState<FeedbackItemResponse | null>(null)

  const recentQuery = useQuery({
    queryKey: ["feedback", "me"],
    queryFn: listMyFeedback,
    enabled: open,
    staleTime: 60_000,
  })

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setSubmitted(null)
    }
    onOpenChange(nextOpen)
  }

  const recentItems = (recentQuery.data?.items ?? []).slice(0, 3)

  return (
    <ResponsiveDialog open={open} onOpenChange={handleOpenChange}>
      <ResponsiveDialogContent
        desktopClassName="max-w-lg"
        mobileClassName="px-4"
      >
        <ResponsiveDialogHeader className="px-4 pt-2 sm:px-0 sm:pt-0">
          <ResponsiveDialogTitle className="font-display text-lg font-medium tracking-[-.02em]">
            {t.feedbackDialogTitle}
          </ResponsiveDialogTitle>
          <ResponsiveDialogDescription>
            {t.feedbackDialogDesc}
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>

        <div className="overflow-y-auto px-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-2 sm:px-0 sm:pb-0">
          {submitted ? (
            <div className="space-y-4 rounded-xl border border-border bg-muted/25 p-5 text-center">
              <div className="mx-auto grid size-10 place-items-center rounded-full bg-accent/15 text-accent">
                <CheckCircle2 aria-hidden="true" className="size-5" />
              </div>
              <div className="space-y-1">
                <p className="font-display text-base font-medium text-foreground">
                  {t.feedbackDoneTitle}
                </p>
                <p className="text-sm text-muted-foreground">
                  {t.feedbackDialogDoneSubtitle.replace("{rating}", String(submitted.rating))}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  onClick={() => setSubmitted(null)}
                >
                  {t.feedbackSendAnother}
                </Button>
                <Button
                  type="button"
                  className="min-h-11 sm:min-h-9"
                  onClick={() => handleOpenChange(false)}
                >
                  {t.feedbackClose}
                </Button>
              </div>
            </div>
          ) : (
            <FeedbackForm
              source="menu"
              variant="dialog"
              onSubmitted={(item) => setSubmitted(item)}
              onCancel={() => handleOpenChange(false)}
            />
          )}

          {recentItems.length > 0 && (
            <div className="mt-5 border-t border-border pt-4">
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {t.feedbackRecentTitle}
              </p>
              <ul className="mt-2.5 space-y-2">
                {recentItems.map((item) => (
                  <li
                    key={item.id}
                    className="rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <StarRatingDisplay rating={item.rating} />
                        <Badge variant="secondary" className="h-5 px-1.5 text-[10px] font-normal">
                          {t.feedbackCategories[item.category]}
                        </Badge>
                      </div>
                      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                        {formatShortDate(item.createdAt, language)}
                      </span>
                    </div>
                    {item.comment && (
                      <p className="mt-1.5 line-clamp-2 text-muted-foreground">{item.comment}</p>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}

export function PostGenerateFeedback({
  jobId,
  jobStatus,
  source,
}: {
  jobId: string
  jobStatus: "done" | "failed"
  source: "post_generate" | "job_details"
}) {
  const t = useT()
  const [localSubmitted, setLocalSubmitted] = useState<FeedbackItemResponse | null>(null)
  const [composeAnother, setComposeAnother] = useState(false)

  const myFeedback = useQuery({
    queryKey: ["feedback", "me"],
    queryFn: listMyFeedback,
    staleTime: 60_000,
  })

  const savedForJob =
    localSubmitted && localSubmitted.jobId === jobId
      ? localSubmitted
      : myFeedback.data?.items.find((item) => item.jobId === jobId) ?? null

  const isFailed = jobStatus === "failed"

  if (savedForJob && !composeAnother) {
    return (
      <div
        role="status"
        className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/20 px-4 py-3.5"
      >
        <div className="flex min-w-0 items-start gap-3">
          <CheckCircle2
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-accent"
          />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-medium text-foreground">{t.feedbackDoneTitle}</p>
              <StarRatingDisplay rating={savedForJob.rating} />
              <Badge variant="secondary" className="h-5 px-1.5 text-[10px] font-normal">
                {t.feedbackCategories[savedForJob.category]}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {t.feedbackDoneSubtitle.replace("{rating}", String(savedForJob.rating))}
            </p>
            {savedForJob.comment && (
              <p className="line-clamp-2 text-xs text-muted-foreground">
                “{savedForJob.comment}”
              </p>
            )}
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-10 shrink-0 text-xs sm:min-h-8"
          onClick={() => setComposeAnother(true)}
        >
          {t.feedbackSendAnother}
        </Button>
      </div>
    )
  }

  return (
    <div
      aria-label={isFailed ? t.feedbackPostFailedTitle : t.feedbackPostDoneTitle}
      className="mt-4 rounded-xl border border-border bg-muted/25 p-4 sm:p-5"
    >
      <div className="mb-4 flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-background text-accent">
          <MessageSquare aria-hidden="true" className="size-4" />
        </span>
        <div className="min-w-0">
          <h4 className="font-display text-base font-medium tracking-[-.01em] text-foreground">
            {isFailed ? t.feedbackPostFailedTitle : t.feedbackPostDoneTitle}
          </h4>
          <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
            {isFailed ? t.feedbackPostFailedDesc : t.feedbackPostDoneDesc}
          </p>
        </div>
      </div>
      <FeedbackForm
        key={`${jobId}-${jobStatus}`}
        source={source}
        jobId={jobId}
        defaultCategory={isFailed ? "bug" : "clip_quality"}
        isFailedJob={isFailed}
        variant="inline"
        onSubmitted={(item) => {
          setLocalSubmitted(item)
          setComposeAnother(false)
        }}
        onCancel={composeAnother ? () => setComposeAnother(false) : undefined}
      />
    </div>
  )
}

export function DemoResultInvite({ userId, jobId }: { userId: string; jobId: string }) {
  const t = useT()
  const [step, setStep] = useState<"invite" | "request" | null>(null)
  useEffect(() => {
    const key = `dartclip:demo-result-invite:v1:${userId}`
    try {
      if (localStorage.getItem(key)) return
      localStorage.setItem(key, "seen")
      setStep("invite")
    } catch {
      // Skip the invitation if we cannot remember showing it.
    }
  }, [userId])

  return <ResponsiveDialog open={step !== null} onOpenChange={(open) => { if (!open) setStep(null) }}>
    <ResponsiveDialogContent desktopClassName="max-w-lg" mobileClassName="px-4">
      <ResponsiveDialogHeader>
        <ResponsiveDialogTitle>{step === "request" ? t.demoInviteAsk : t.demoInviteTitle}</ResponsiveDialogTitle>
        <ResponsiveDialogDescription>{step === "request" ? t.feedbackDialogDesc : t.demoInviteBody}</ResponsiveDialogDescription>
      </ResponsiveDialogHeader>
      <div className="overflow-y-auto pb-5 sm:pb-0">
        {step === "request" ? <FeedbackForm source="post_generate" jobId={jobId} defaultComment={t.demoInviteDraft} onSubmitted={() => setStep(null)} onCancel={() => setStep(null)} /> :
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button onClick={() => setStep("request")}>{t.demoInviteAsk}</Button>
            <Button variant="outline" onClick={() => setStep(null)}>{t.demoInviteView}</Button>
          </div>}
      </div>
    </ResponsiveDialogContent>
  </ResponsiveDialog>
}
