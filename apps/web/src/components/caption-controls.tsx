import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query"
import type { CaptionJobResult, ClipGoal, RegenerateCaptionRequest, ShareSaveAction } from "@clipper/shared"
import { LoaderCircle, RefreshCw } from "lucide-react"
import { useId, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { api, CAPTION_LANGUAGES, isCaptionLanguage, resolveClipWorkspaceId, type CaptionLanguage } from "@/lib/api"
import { useT } from "@/lib/i18n"
import { useWorkspaces } from "@/lib/workspaces"

const CTA_CHOICES: { key: "debate" | "share" | "save" | "follow"; goal: ClipGoal; action?: ShareSaveAction }[] = [
  { key: "debate", goal: "debate_comment" },
  { key: "share", goal: "share_save", action: "share" },
  { key: "save", goal: "share_save", action: "save" },
  { key: "follow", goal: "follow_series" },
]
const goalChipClass = "min-h-11 cursor-pointer border-ring px-2.5 text-xs aria-pressed:border-transparent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:min-h-8 dark:border-ring"

export function formatSocialCaption(caption?: string | null, hashtags?: string[]) {
  const tags = (hashtags ?? []).map((tag) => tag.trim().replace(/^#+/, "")).filter(Boolean).map((tag) => `#${tag}`).join(" ")
  return [caption?.trim(), tags].filter(Boolean).join("\n\n")
}

export function withCaptionCta(caption: string, ctaLine?: string) {
  const copy = caption.trim()
  const cta = ctaLine?.trim()
  if (!cta) return copy
  // Keep a trailing hashtag block below the CTA in the copied or submitted caption.
  const tags = copy.match(/(^|\n\n)((?:#[\p{L}\p{N}_]+\s*)+)$/u)
  if (!tags) return [copy, cta].filter(Boolean).join("\n\n")
  return [copy.slice(0, tags.index).trim(), cta, tags[2].trim()].filter(Boolean).join("\n\n")
}

export function invalidateClipLists(client: QueryClient) {
  void client.invalidateQueries({ queryKey: ["jobs"] })
  void client.invalidateQueries({ queryKey: ["job"] })
  void client.invalidateQueries({ queryKey: ["clips"], predicate: (query) => query.queryKey[2] !== "publications" })
}

export async function copyCaptionText(text: string, success: string, failure: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(success)
  } catch {
    toast.error(failure)
  }
}

type CaptionClip = {
  id: string
  workspaceId?: string | null
  job?: { workspaceId?: string | null }
}

export function useCaptionRegeneration(clipId: string, onRegenerated?: (result: CaptionJobResult) => void) {
  const t = useT()
  const client = useQueryClient()
  return useMutation({
    scope: { id: `caption:${clipId}` },
    mutationFn: (request: RegenerateCaptionRequest) =>
      api<CaptionJobResult>(`/clips/${clipId}/caption`, { method: "POST", body: JSON.stringify(request) }),
    onSuccess: (result) => {
      invalidateClipLists(client)
      if (onRegenerated) onRegenerated(result)
      else toast.success(t.captionRegenerated)
    },
    onError: (error) => {
      const { status } = error as { status?: number }
      toast.error(status === 422 ? t.captionNoSource : status === 503 ? t.captionUnavailable : t.captionFailed)
    },
  })
}

export function CaptionRegenerationControls({ clip, disabled, regenerate }: {
  clip: CaptionClip
  disabled?: boolean
  regenerate: ReturnType<typeof useCaptionRegeneration>
}) {
  const t = useT()
  const { activeWorkspace, workspacesById } = useWorkspaces()
  const clipWorkspaceId = resolveClipWorkspaceId(clip)
  const workspace = activeWorkspace ?? (clipWorkspaceId ? workspacesById.get(clipWorkspaceId) : undefined)
  const defaultGoal = workspace?.captionContext?.defaultClipGoal ?? workspace?.preset?.defaultClipGoal ?? "reach"
  const [choice, setChoice] = useState<(typeof CTA_CHOICES)[number]["key"] | null>(null)
  const [language, setLanguage] = useState<CaptionLanguage>("auto")
  const languageId = useId()
  const busy = disabled || regenerate.isPending
  const currentChoice = CTA_CHOICES.find(({ key }) => key === choice)

  return (
    <div className="space-y-3">
      <fieldset disabled={busy} className="min-w-0 space-y-2">
        <legend className="text-sm font-medium">{t.captionGoalLabel}</legend>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant={choice === null ? "default" : "outline"} aria-pressed={choice === null} className={goalChipClass} onClick={() => setChoice(null)}>
            {t.captionDefaultGoal.replace("{goal}", t.captionGoals[defaultGoal])}
          </Button>
          {CTA_CHOICES.map(({ key }) => (
            <Button key={key} type="button" variant={choice === key ? "default" : "outline"} aria-pressed={choice === key} className={goalChipClass} onClick={() => setChoice(key)}>
              {t.captionGoalChips[key]}
            </Button>
          ))}
        </div>
      </fieldset>
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <label htmlFor={languageId} className="block text-xs font-medium">{t.captionLanguage}</label>
          <Select value={language} disabled={busy} onValueChange={(value) => { if (isCaptionLanguage(value)) setLanguage(value) }}>
            <SelectTrigger id={languageId} className="min-h-11 cursor-pointer border-ring bg-background text-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:min-h-8">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper">
              {CAPTION_LANGUAGES.map((option) => <SelectItem key={option} value={option}>{t.captionLanguageShort[option]}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <Button
          type="button"
          variant="outline"
          className="min-h-11 cursor-pointer border-ring text-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:min-h-8 dark:border-ring"
          disabled={busy}
          aria-busy={regenerate.isPending}
          onClick={() => regenerate.mutate({
            language,
            clipGoal: currentChoice?.goal,
            shareSaveAction: currentChoice?.action,
            workspaceId: activeWorkspace?.id,
          })}
        >
          {regenerate.isPending ? <LoaderCircle aria-hidden="true" className="motion-safe:animate-spin" /> : <RefreshCw aria-hidden="true" />}
          {regenerate.isPending ? t.captionWriting : t.regenerateCaptionAction}
        </Button>
        <span role="status" className="sr-only">{regenerate.isPending ? t.captionWriting : ""}</span>
      </div>
    </div>
  )
}
