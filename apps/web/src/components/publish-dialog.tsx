import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { CTA_LINE_MAX, PINNED_COMMENT_MAX, isObservedCount, type CaptionJobResult, type ClipRemoteLink, type HookDisplayMode, type HookOverlayDuration } from "@clipper/shared"
import {
  Ban,
  CalendarClock,
  Check,
  CircleAlert,
  Clock,
  ExternalLink,
  Eye,
  Folder,
  Info,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  Send,
  TriangleAlert,
  X,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { invalidatePublicationSummaries } from "@/hooks/use-desktop-clip-publications"
import { CaptionRegenerationControls, copyCaptionText, formatSocialCaption, invalidateClipLists, useCaptionRegeneration, withCaptionCta } from "@/components/caption-controls"
import { PublicationCounts } from "@/components/publication-counts"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  ResponsiveDialog,
  ResponsiveDialogClose,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Progress } from "@/components/ui/progress"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { hookCoverDefaultMs, type HookMotionPair } from "@/lib/hook-motion"
import { PublishCoverPicker, type PublishCoverPickerHandle } from "@/components/publish-cover-picker"
import { InstagramMark, TikTokMark, YouTubeMark, type SocialAccount, type SocialPlatform } from "@/components/social-accounts"
import {
  api,
  importDesktopClipToRemote,
  isActivePublication,
  isScheduledPublication,
  isUploadingPublication,
  linkedRemoteClipId,
  resolveClipWorkspaceId,
  saveClipRemoteLink,
  uploadClipCover,
  type ApiError,
  type AspectRatio,
  type ClipPublicationSummary,
  type PlatformCaptions,
  type PlatformCaptionVariant,
  type Publication,
  type PublicationStatus,
  type TikTokCreatorInfo,
} from "@/lib/api"
import { cachedPublishApiBase, isDesktopBuild, publishSetupMessage } from "@/lib/desktop"
import { DEFAULT_YOUTUBE_CATEGORY_ID, extractWorkspaceEngagement, isYoutubeCategoryId, YOUTUBE_CATEGORIES } from "@/lib/engagement"
import { formatScheduledDateTime, relativeAge, toDatetimeLocalValue } from "@/lib/format"
import { formatCompactCount, formatExactCount, summarizeClipViews } from "@/lib/format-views"
import { useLanguage, useT } from "@/lib/i18n"
import { cn } from "@/lib/utils"
import { WorkspaceBadge } from "@/components/workspace-switcher"
import { resolvePublishWorkspace, useWorkspaces } from "@/lib/workspaces"

export type Privacy = "public" | "unlisted" | "private"
export type { PublicationStatus }
export { isActivePublication, isScheduledPublication, isUploadingPublication }
export type ClipPublication = ClipPublicationSummary
export type PublicationResponse = Publication

export interface RefreshMetricsResponse {
  publications: PublicationResponse[]
  refreshed: number
  skipped: number
  nextAllowedAt: string | null
}

export function refreshClipPublicationMetrics(clipId: string) {
  return api<RefreshMetricsResponse>(`/clips/${clipId}/publications/refresh-metrics`, {
    method: "POST",
    body: JSON.stringify({}),
  })
}

export function metricsErrorMessage(code: string | null | undefined, t: ReturnType<typeof useT>): string {
  if (!code) return t.metricsErrorUnknown
  return t.metricsErrors[code as keyof typeof t.metricsErrors] ?? t.metricsErrorUnknown
}

export type PublishableClip = Partial<ClipRemoteLink> & {
  id: string
  workspaceId?: string | null
  title: string
  caption?: string | null
  hashtags?: string[]
  platformCaptions?: PlatformCaptions | null
  startSec?: number
  endSec?: number
  hookText?: string | null
  hookBanner?: boolean
  hookMotion?: HookMotionPair
  hookDisplayMode?: HookDisplayMode
  hookOverlayDuration?: HookOverlayDuration
  job?: { aspectRatio?: AspectRatio; workspaceId?: string | null }
}

const TITLE_MAX = 100
const CAPTION_FIELD_CLASS = "min-h-11 border-ring bg-background focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:min-h-9"
const CAPTION_COPY_CLASS = "min-h-11 cursor-pointer border-ring focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:min-h-9 dark:border-ring"
const CAPTION_MAX = 5000
const TIKTOK_CAPTION_MAX = 2200
const INSTAGRAM_CAPTION_MAX = 2200
const INSTAGRAM_HASHTAG_MAX = 30
const SCHEDULE_MAX_DAYS = 90
const PRIVACY: Privacy[] = ["public", "unlisted", "private"]
const DEFAULT_YOUTUBE_CATEGORY_VALUE = "__default__"
const PLATFORM_ORDER: readonly SocialPlatform[] = ["youtube", "tiktok", "instagram"]
const TIKTOK_PRIVACY = ["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"]

export const publicationsKey = (clipId: string) => ["clips", clipId, "publications"] as const

const emptyRemoteLink: ClipRemoteLink = { remoteClipId: null, remoteApiBaseUrl: null }

function invalidatePublicationLists(client: QueryClient) {
  void client.invalidateQueries({ queryKey: ["clips", "recent"] })
  void client.invalidateQueries({ queryKey: ["jobs"] })
  void invalidatePublicationSummaries(client)
}

export async function clearDesktopClipRemoteLink(client: QueryClient, localClipId: string) {
  await saveClipRemoteLink(localClipId, emptyRemoteLink).catch(() => undefined)
  invalidateClipLists(client)
}

class PublishStepError extends Error {
  constructor(readonly step: "cover" | "sync", readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : undefined)
  }
}

function publishApiError(error: unknown) {
  return (error instanceof PublishStepError ? error.cause : error) as Partial<ApiError> | undefined
}

function defaultCaption(clip: PublishableClip) {
  return formatSocialCaption(clip.caption, clip.hashtags)
}

function composeVariantCaption(variant: PlatformCaptionVariant | undefined, fallback: string) {
  if (!variant) return fallback
  const composed = formatSocialCaption(variant.caption, variant.hashtags)
  return composed || fallback
}

function countHashtags(text: string): number {
  return (text.match(/(^|\s)#[\p{L}\p{N}_]+/gu) ?? []).length
}

function defaultScheduleDate(hoursAhead = 3): Date {
  const next = new Date(Date.now() + hoursAhead * 3_600_000)
  next.setSeconds(0, 0)
  const remainder = next.getMinutes() % 5
  if (remainder !== 0) next.setMinutes(next.getMinutes() + (5 - remainder))
  return next
}

function tomorrowAt19(): Date {
  const date = new Date()
  date.setDate(date.getDate() + 1)
  date.setHours(19, 0, 0, 0)
  return date
}

function PlatformIcon({ platform, className }: { platform: SocialPlatform; className?: string }) {
  if (platform === "tiktok") return <TikTokMark className={className} />
  if (platform === "instagram") return <InstagramMark className={className} />
  return <YouTubeMark className={className} />
}

function Counter({ value, max, id, className }: { value: number; max: number; id: string; className?: string }) {
  const locale = useLanguage().language === "id" ? "id-ID" : "en-US"
  const over = value > max
  return (
    <span
      id={id}
      aria-live={over ? "polite" : "off"}
      className={cn(
        "ml-auto font-mono text-[11px] tabular-nums text-muted-foreground",
        over && "font-semibold text-destructive",
        !over && value > max * 0.9 && "text-amber-700 dark:text-amber-400",
        className,
      )}
    >
      {value.toLocaleString(locale)}/{max.toLocaleString(locale)}
    </span>
  )
}

export function PublishDialog({ clip, open, onOpenChange }: { clip: PublishableClip; open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useT()
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent
        className="flex max-w-xl flex-col gap-0 overflow-hidden p-0 sm:p-0"
        mobileClassName="pb-0"
        onInteractOutside={(event) => {
          if ((event.target as Element | null)?.closest?.("[data-sonner-toaster]")) event.preventDefault()
        }}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-4 py-3.5 sm:px-6 sm:py-4">
          <div className="min-w-0">
            <ResponsiveDialogTitle className="font-display text-lg font-medium tracking-[-.02em]">{t.publishClip}</ResponsiveDialogTitle>
            <ResponsiveDialogDescription className="mt-1 truncate">{clip.title || t.clip}</ResponsiveDialogDescription>
          </div>
          <ResponsiveDialogClose asChild>
            <Button type="button" variant="ghost" className="size-10 shrink-0 px-0" aria-label={t.closePlayer}>
              <X className="size-4" />
            </Button>
          </ResponsiveDialogClose>
        </div>
        {open && <PublishBody key={clip.id} clip={clip} onClose={() => onOpenChange(false)} />}
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}

function PublishBody({ clip, onClose }: { clip: PublishableClip; onClose: () => void }) {
  const t = useT()
  const { language } = useLanguage()
  const locale = language === "id" ? "id-ID" : "en-US"
  const client = useQueryClient()
  const desktop = isDesktopBuild()

  const fallbackCaption = defaultCaption(clip)
  const [view, setView] = useState<"form" | "progress">("form")
  const [submittedIds, setSubmittedIds] = useState<string[]>([])
  const [submittedPinnedComment, setSubmittedPinnedComment] = useState("")
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [accountError, setAccountError] = useState("")

  // Per-platform copy state
  const [youtubeTitle, setYoutubeTitle] = useState(() => (clip.platformCaptions?.youtube?.title?.trim() || clip.title || "").slice(0, TITLE_MAX))
  const [youtubeTitleTouched, setYoutubeTitleTouched] = useState(false)
  const [platformCopy, setPlatformCopy] = useState<Record<SocialPlatform, string>>(() => ({
    youtube: composeVariantCaption(clip.platformCaptions?.youtube, fallbackCaption),
    tiktok: composeVariantCaption(clip.platformCaptions?.tiktok, fallbackCaption),
    instagram: composeVariantCaption(clip.platformCaptions?.instagram, fallbackCaption),
  }))
  const [platformExtras, setPlatformExtras] = useState<PlatformCaptions>(() => clip.platformCaptions ?? {})
  const [activePlatformTab, setActivePlatformTab] = useState<SocialPlatform>("youtube")

  // Platform settings
  const {
    workspaces,
    workspacesById,
    activeWorkspaceUuidOrNull,
    isPending: workspacesPending,
    isError: workspacesError,
    refetch: refetchWorkspaces,
  } = useWorkspaces()
  const clipWorkspaceId = resolveClipWorkspaceId(clip)
  const [privacy, setPrivacy] = useState<Privacy>("public")
  const [madeForKids, setMadeForKids] = useState(false)
  const [youtubeCategoryOverride, setYoutubeCategoryOverride] = useState<string>("")
  const [mode, setMode] = useState<"direct" | "inbox">("direct")
  const [privacyLevel, setPrivacyLevel] = useState("")
  const [allowComment, setAllowComment] = useState(false)
  const [allowDuet, setAllowDuet] = useState(false)
  const [allowStitch, setAllowStitch] = useState(false)
  const [disclose, setDisclose] = useState(false)
  const [brandOrganic, setBrandOrganic] = useState(false)
  const [brandContent, setBrandContent] = useState(false)

  // Schedule controls
  const [publishTiming, setPublishTiming] = useState<"now" | "schedule">("now")
  const [scheduledLocal, setScheduledLocal] = useState(() => toDatetimeLocalValue(defaultScheduleDate(3)))
  const defaultCoverMs = hookCoverDefaultMs(clip)
  const coverTouchedRef = useRef(false)
  const [coverTimestampMs, setCoverTimestampMs] = useState<number | null>(() => defaultCoverMs)
  const coverPickerRef = useRef<PublishCoverPickerHandle>(null)
  const [submitError, setSubmitError] = useState("")
  const submitErrorRef = useRef<HTMLDivElement>(null)
  const [syncProgress, setSyncProgress] = useState<number | null>(null)
  const [syncedLink, setSyncedLink] = useState<ClipRemoteLink>()
  const remoteClipId = desktop ? linkedRemoteClipId(syncedLink ?? clip) : clip.id

  useEffect(() => {
    if (!coverTouchedRef.current) setCoverTimestampMs(defaultCoverMs)
  }, [defaultCoverMs])

  useEffect(() => {
    if (submitError) submitErrorRef.current?.scrollIntoView({ block: "nearest" })
  }, [submitError])

  const accounts = useQuery({ queryKey: ["social", "accounts"], queryFn: () => api<SocialAccount[]>("/social/accounts") })
  const publications = useQuery({
    queryKey: publicationsKey(remoteClipId ?? ""),
    enabled: Boolean(remoteClipId),
    queryFn: async ({ signal }) => {
      try {
        return await api<PublicationResponse[]>(`/clips/${remoteClipId}/publications`, { signal })
      } catch (error) {
        if (!desktop || signal.aborted || (error as ApiError).status !== 404) throw error
        setSyncedLink(emptyRemoteLink)
        await clearDesktopClipRemoteLink(client, clip.id)
        return []
      }
    },
    refetchInterval: (query) => (query.state.data?.some((item) => isUploadingPublication(item.status)) ? 3000 : false),
  })
  const wasUploading = useRef(false)
  const anyUploading = !!publications.data?.some((item) => isUploadingPublication(item.status))
  useEffect(() => {
    if (wasUploading.current && !anyUploading) {
      invalidatePublicationLists(client)
    }
    wasUploading.current = anyUploading
  }, [anyUploading, client])

  const allAccounts = accounts.data ?? []
  const { targetWorkspaceId, targetWorkspace, accounts: available } = useMemo(
    () =>
      resolvePublishWorkspace({
        clipOrJobWorkspaceId: clipWorkspaceId,
        activeWorkspaceUuidOrNull,
        workspacesById,
        accounts: allAccounts,
        desktop,
      }),
    [clipWorkspaceId, activeWorkspaceUuidOrNull, workspacesById, allAccounts, desktop],
  )
  const workspaceYoutubeCategoryId = extractWorkspaceEngagement(targetWorkspace).youtubeCategoryId
  const effectiveYoutubeCategoryId =
    (isYoutubeCategoryId(youtubeCategoryOverride) ? youtubeCategoryOverride : workspaceYoutubeCategoryId) ??
    DEFAULT_YOUTUBE_CATEGORY_ID
  const usable = useMemo(() => available.filter((account) => !account.needsReconnect), [available])
  const selected = available.filter((item) => selectedIds.includes(item.id))
  const selectedTikTok = selected.filter((item) => item.platform === "tiktok")
  const selectedYouTube = selected.filter((item) => item.platform === "youtube")
  const selectedInstagram = selected.filter((item) => item.platform === "instagram")
  const selectedPlatforms = PLATFORM_ORDER.filter((platform) => selected.some((account) => account.platform === platform))
  const currentPlatform: SocialPlatform = selectedPlatforms.includes(activePlatformTab)
    ? activePlatformTab
    : (selectedPlatforms[0] ?? activePlatformTab)

  useEffect(() => {
    if (selectedPlatforms.length > 0 && !selectedPlatforms.includes(activePlatformTab)) {
      setActivePlatformTab(selectedPlatforms[0])
    }
  }, [selectedPlatforms, activePlatformTab])

  const tiktokAccount = selectedTikTok[0]
  const creatorQuery = useQuery({
    queryKey: ["social", "accounts", tiktokAccount?.id, "tiktok", "creator-info"],
    queryFn: () => api<TikTokCreatorInfo>(`/social/accounts/${tiktokAccount!.id}/tiktok/creator-info`),
    enabled: !!tiktokAccount && mode === "direct",
    staleTime: 0,
    refetchOnMount: "always",
  })

  const composedCopy = {
    youtube: withCaptionCta(platformCopy.youtube, platformExtras.youtube?.ctaLine),
    tiktok: withCaptionCta(platformCopy.tiktok, platformExtras.tiktok?.ctaLine),
    instagram: withCaptionCta(platformCopy.instagram, platformExtras.instagram?.ctaLine),
  }
  const youtubeTitleEmpty = selectedYouTube.length > 0 && !youtubeTitle.trim()
  const youtubeTitleTooLong = selectedYouTube.length > 0 && youtubeTitle.length > TITLE_MAX
  const youtubeCaptionTooLong = selectedYouTube.length > 0 && composedCopy.youtube.length > CAPTION_MAX
  const youtubeHasError = youtubeTitleEmpty || youtubeTitleTooLong || youtubeCaptionTooLong

  const tiktokCaptionTooLong = selectedTikTok.length > 0 && composedCopy.tiktok.length > TIKTOK_CAPTION_MAX
  const tiktokHasError = tiktokCaptionTooLong

  const instagramCaptionTooLong = selectedInstagram.length > 0 && composedCopy.instagram.length > INSTAGRAM_CAPTION_MAX
  const instagramHashtagCount = countHashtags(composedCopy.instagram)
  const tooManyInstagramHashtags = selectedInstagram.length > 0 && instagramHashtagCount > INSTAGRAM_HASHTAG_MAX
  const instagramHasError = instagramCaptionTooLong || tooManyInstagramHashtags

  const platformHasError: Record<SocialPlatform, boolean> = {
    youtube: youtubeHasError,
    tiktok: tiktokHasError,
    instagram: instagramHasError,
  }

  const brandedCantPrivate = brandContent && privacyLevel === "SELF_ONLY"
  const duration = clip.startSec !== undefined && clip.endSec !== undefined ? Math.max(0, clip.endSec - clip.startSec) : null
  const durationTooLong = !!duration && !!creatorQuery.data && duration > creatorQuery.data.maxVideoPostDurationSec
  const disclosureInvalid = disclose && !brandOrganic && !brandContent

  // Schedule validation
  const nowMs = Date.now()
  const minLocal = toDatetimeLocalValue(new Date(nowMs + 60_000))
  const maxLocal = toDatetimeLocalValue(new Date(nowMs + SCHEDULE_MAX_DAYS * 86_400_000))
  const parsedScheduleDate = publishTiming === "schedule" && scheduledLocal ? new Date(scheduledLocal) : null
  const scheduleInvalidDate = publishTiming === "schedule" && (!parsedScheduleDate || Number.isNaN(parsedScheduleDate.getTime()))
  const scheduleInPast =
    publishTiming === "schedule" && !!parsedScheduleDate && !Number.isNaN(parsedScheduleDate.getTime()) && parsedScheduleDate.getTime() <= nowMs + 60_000
  const scheduleTooFar =
    publishTiming === "schedule" &&
    !!parsedScheduleDate &&
    !Number.isNaN(parsedScheduleDate.getTime()) &&
    parsedScheduleDate.getTime() > nowMs + SCHEDULE_MAX_DAYS * 86_400_000
  const scheduleInvalid = scheduleInvalidDate || scheduleInPast || scheduleTooFar
  const scheduledIso = publishTiming === "schedule" && parsedScheduleDate && !scheduleInvalid ? parsedScheduleDate.toISOString() : undefined

  const hasCoverSupportingTarget = selected.some((account) => account.platform !== "tiktok" || mode === "direct")
  const hasTikTokInbox = selectedTikTok.length > 0 && mode === "inbox"

  const publish = useMutation({
    mutationFn: async () => {
      const pinnedComment = platformExtras.youtube?.pinnedComment?.trim() ?? ""
      const hasYoutube = selectedYouTube.length > 0
      const sendCoverTimestamp = hasCoverSupportingTarget && (coverTimestampMs !== null || coverTouchedRef.current)
      let jpegBlob: Blob | undefined

      if (sendCoverTimestamp && coverTimestampMs !== null && hasYoutube) {
        try {
          if (!coverPickerRef.current) throw new Error("Cover picker unavailable")
          jpegBlob = await coverPickerRef.current.captureJpeg()
        } catch (error) {
          throw new PublishStepError("cover", error)
        }
      }

      const payload = {
        ...(!desktop && targetWorkspaceId ? { workspaceId: targetWorkspaceId } : {}),
        ...(scheduledIso ? { scheduledAt: scheduledIso } : {}),
        ...(sendCoverTimestamp ? { coverTimestampMs } : {}),
        ...(hasYoutube ? { youtubeCategoryId: effectiveYoutubeCategoryId } : {}),
        targets: selectedIds.map((accountId) => {
          const account = available.find((item) => item.id === accountId)!
          if (account.platform === "instagram") {
            return { accountId, title: "", caption: composedCopy.instagram }
          }
          if (account.platform === "youtube") {
            return {
              accountId,
              title: youtubeTitle.trim(),
              caption: composedCopy.youtube,
              privacy,
              madeForKids,
              youtubeCategoryId: effectiveYoutubeCategoryId,
            }
          }
          return mode === "inbox"
            ? { accountId, mode: "inbox", title: "", caption: composedCopy.tiktok }
            : {
                accountId,
                mode: "direct",
                title: "",
                caption: composedCopy.tiktok,
                tiktok: {
                  privacyLevel,
                  disableComment: !allowComment,
                  disableDuet: !allowDuet,
                  disableStitch: !allowStitch,
                  brandContent,
                  brandOrganic,
                },
              }
        }),
      }

      async function syncClip() {
        setSyncProgress(0)
        const remoteApiBaseUrl = cachedPublishApiBase()
        try {
          const imported = await importDesktopClipToRemote(clip, { onProgress: setSyncProgress })
          setSyncedLink({ remoteClipId: imported.clipId, remoteApiBaseUrl })
          invalidateClipLists(client)
          if (cachedPublishApiBase() !== remoteApiBaseUrl) throw new Error("The web API address changed.")
          return imported.clipId
        } catch (error) {
          throw new PublishStepError("sync", error)
        } finally {
          setSyncProgress(null)
        }
      }

      async function uploadAndPublish(targetId: string) {
        let coverId: string | undefined
        if (jpegBlob) {
          try {
            coverId = (await uploadClipCover(targetId, jpegBlob)).coverId
          } catch (error) {
            throw new PublishStepError("cover", error)
          }
        }
        const created = await api<PublicationResponse[]>(`/clips/${targetId}/publish`, {
          method: "POST",
          body: JSON.stringify({ ...payload, ...(coverId ? { coverId } : {}) }),
        })
        return { targetId, created, pinnedComment }
      }

      const targetId = remoteClipId ?? await syncClip()
      try {
        return await uploadAndPublish(targetId)
      } catch (error) {
        if (!desktop || !remoteClipId || publishApiError(error)?.status !== 404) throw error
        await client.cancelQueries({ queryKey: publicationsKey(targetId) })
        setSyncedLink(emptyRemoteLink)
        await clearDesktopClipRemoteLink(client, clip.id)
        return uploadAndPublish(await syncClip())
      }
    },
    onSuccess: async ({ targetId, created, pinnedComment }) => {
      const key = publicationsKey(targetId)
      await client.cancelQueries({ queryKey: key })
      setSubmitError("")
      setSubmittedIds(created.map((item) => item.id))
      setSubmittedPinnedComment(pinnedComment)
      client.setQueryData<PublicationResponse[]>(key, (previous = []) => [
        ...created,
        ...previous.filter((item) => !created.some((next) => next.id === item.id)),
      ])
      void client.invalidateQueries({ queryKey: key })
      invalidatePublicationLists(client)
      setView("progress")
      toast.success(publishTiming === "schedule" ? t.publishScheduledToast : t.publishStarted)
    },
    onError: (error) => {
      const typed = publishApiError(error)
      const step = error instanceof PublishStepError ? error.step : null
      if (step === "sync" && (typed?.code === "clip_too_large" || typed?.status === 413)) setSubmitError(t.publishClipTooLarge)
      else if (desktop && typed?.status === 401) setSubmitError(publishSetupMessage("session"))
      else if (desktop && (typed?.status === 0 || typed?.status === 403) && typed.serverMessage) setSubmitError(typed.serverMessage)
      else if (step === "sync") {
        const detail = typed?.serverMessage?.trim() || (typed?.status
          ? t.publishSyncHttpError.replace("{status}", String(typed.status))
          : typed?.message?.trim())
        setSubmitError(detail || t.publishSyncFailed)
      }
      else if (step === "cover") setSubmitError(t.publishCoverUploadFailed)
      else if (typed?.status === 400 && typed?.serverMessage === "workspace_required") setSubmitError(t.publishWorkspaceRequiredBody)
      else if (typed?.status === 400 && typed?.serverMessage === "social_account_workspace_mismatch") setSubmitError(t.publishWorkspaceAccountMismatch)
      else setSubmitError(typed?.status === 409 ? t.publishConflict : typed?.status === 400 ? t.publishInvalid : t.publishFailedGeneric)
    },
  })

  const regenerate = useCaptionRegeneration(clip.id, (result: CaptionJobResult) => {
    const base = formatSocialCaption(result.caption, result.hashtags)
    setYoutubeTitle((result.platformCaptions?.youtube?.title?.trim() || youtubeTitle || clip.title || "").slice(0, TITLE_MAX))
    setPlatformCopy({
      youtube: composeVariantCaption(result.platformCaptions?.youtube, base),
      tiktok: composeVariantCaption(result.platformCaptions?.tiktok, base),
      instagram: composeVariantCaption(result.platformCaptions?.instagram, base),
    })
    setPlatformExtras(result.platformCaptions ?? {})
    toast.success(t.captionRegeneratedAll, {
      action: {
        label: t.captionUndo,
        onClick: () => {
          setYoutubeTitle(youtubeTitle)
          setPlatformCopy(platformCopy)
          setPlatformExtras(platformExtras)
        },
      },
    })
  })

  const lastWorkspaceScopeRef = useRef<string | null>(null)
  const prefilledScopeRef = useRef<string | null>(null)
  useEffect(() => {
    const scopeKey = `${clip.id}:${targetWorkspaceId ?? ""}`
    if (lastWorkspaceScopeRef.current !== scopeKey) {
      lastWorkspaceScopeRef.current = scopeKey
      prefilledScopeRef.current = null
      setYoutubeCategoryOverride("")
      setAccountError("")
    }
    const usableIds = new Set(usable.map((account) => account.id))
    const shouldPrefill = Boolean(targetWorkspaceId && prefilledScopeRef.current !== scopeKey && usable.length > 0)
    if (shouldPrefill) {
      prefilledScopeRef.current = scopeKey
      setActivePlatformTab(usable[0].platform)
    }
    setSelectedIds((prev) => {
      const kept = prev.filter((id) => usableIds.has(id))
      if (kept.length > 0) return kept.length === prev.length ? prev : kept
      if (shouldPrefill) return [usable[0].id]
      return prev.length === 0 ? prev : []
    })
  }, [clip.id, targetWorkspaceId, usable])

  useEffect(() => {
    setPrivacyLevel("")
    setAllowComment(false)
    setAllowDuet(false)
    setAllowStitch(false)
    setBrandOrganic(false)
    setBrandContent(false)
    setDisclose(false)
  }, [tiktokAccount?.id])

  if (accounts.isPending || workspacesPending) {
    return (
      <div role="status" aria-label={t.loading} className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-6">
        <Skeleton className="h-14 w-full rounded-lg" />
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-28 w-full" />
      </div>
    )
  }

  if (accounts.isError || workspacesError) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-6">
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>{t.socialLoadError}</span>
            <Button
              variant="outline"
              className="min-h-11 sm:min-h-9"
              onClick={() => {
                void accounts.refetch()
                void refetchWorkspaces()
              }}
            >
              {t.retry}
            </Button>
          </AlertDescription>
        </Alert>
      </div>
    )
  }

  const history = (publications.data ?? []).filter((item) => !submittedIds.includes(item.id))
  const current = (publications.data ?? []).filter((item) => submittedIds.includes(item.id))

  if (!allAccounts.length) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-8 pb-[max(1.5rem,env(safe-area-inset-bottom))] text-center sm:px-6">
        <span className="mx-auto grid size-12 place-items-center rounded-xl border border-border bg-background">
          <Send aria-hidden="true" className="size-5 text-muted-foreground" />
        </span>
        <p className="mt-4 font-medium">{t.publishNoAccounts}</p>
        <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">{t.publishNoAccountsBody}</p>
        <Button asChild className="mt-5 min-h-11 px-4 sm:h-10 sm:min-h-10">
          <Link to="/settings" hash="accounts" onClick={onClose}>
            {t.publishGoToSettings}
          </Link>
        </Button>
        {remoteClipId && history.length > 0 && (
          <div className="mt-8 text-left">
            <PublicationList title={t.publishHistory} items={history} clipId={remoteClipId} youtubePinnedComment={clip.platformCaptions?.youtube?.pinnedComment} />
          </div>
        )}
      </div>
    )
  }

  if (!targetWorkspaceId) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-8 pb-[max(1.5rem,env(safe-area-inset-bottom))] text-center sm:px-6">
        <span className="mx-auto grid size-12 place-items-center rounded-xl border border-border bg-background">
          <Folder aria-hidden="true" className="size-5 text-muted-foreground" />
        </span>
        <p className="mt-4 font-medium">{t.publishWorkspaceRequiredTitle}</p>
        <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">{t.publishWorkspaceRequiredBody}</p>
        {workspaces.length === 0 ? (
          <Button asChild className="mt-5 min-h-11 px-4 sm:h-10 sm:min-h-10">
            <Link to="/settings" hash="workspaces" onClick={onClose}>
              {t.publishCreateWorkspaceCta}
            </Link>
          </Button>
        ) : (
          <Button type="button" variant="outline" className="mt-5 min-h-11 px-4 sm:h-10 sm:min-h-10" onClick={onClose}>
            {t.publishDone}
          </Button>
        )}
        {remoteClipId && history.length > 0 && (
          <div className="mt-8 text-left">
            <PublicationList title={t.publishHistory} items={history} clipId={remoteClipId} youtubePinnedComment={clip.platformCaptions?.youtube?.pinnedComment} />
          </div>
        )}
      </div>
    )
  }

  if (!available.length) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-8 pb-[max(1.5rem,env(safe-area-inset-bottom))] text-center sm:px-6">
        <span className="mx-auto grid size-12 place-items-center rounded-xl border border-border bg-background">
          <Send aria-hidden="true" className="size-5 text-muted-foreground" />
        </span>
        <div className="mt-4 flex justify-center">
          <WorkspaceBadge workspaceId={targetWorkspaceId} />
        </div>
        <p className="mt-3 font-medium">
          {t.publishWorkspaceNoAccountsTitle.replace("{workspace}", targetWorkspace?.name ?? t.workspaces.uncategorized)}
        </p>
        <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">{t.publishWorkspaceNoAccountsBody}</p>
        <Button asChild className="mt-5 min-h-11 px-4 sm:h-10 sm:min-h-10">
          <Link to="/settings" hash="accounts" onClick={onClose}>
            {t.publishAssignAccountsCta}
          </Link>
        </Button>
        {remoteClipId && history.length > 0 && (
          <div className="mt-8 text-left">
            <PublicationList title={t.publishHistory} items={history} clipId={remoteClipId} youtubePinnedComment={clip.platformCaptions?.youtube?.pinnedComment} />
          </div>
        )}
      </div>
    )
  }

  if (view === "progress") {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain px-4 py-5 sm:px-6">
          {remoteClipId && <PublicationList title={t.publishProgress} items={current} clipId={remoteClipId} youtubePinnedComment={submittedPinnedComment} live />}
          {(!remoteClipId || publications.isError) && <p role="alert" className="text-sm text-destructive">{t.publishLoadError}</p>}
          {remoteClipId && history.length > 0 && <PublicationList title={t.publishHistory} items={history} clipId={remoteClipId} youtubePinnedComment={clip.platformCaptions?.youtube?.pinnedComment} />}
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border bg-card px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-3">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 flex-1 px-4 sm:h-10 sm:min-h-10 sm:flex-none"
            onClick={() => {
              setView("form")
              setSubmittedIds([])
            }}
          >
            {t.publishAnother}
          </Button>
          <Button type="button" className="min-h-11 flex-1 px-4 sm:h-10 sm:min-h-10 sm:flex-none" onClick={onClose}>
            {t.publishDone}
          </Button>
        </div>
      </div>
    )
  }

  const submitBlocked =
    !selectedIds.length ||
    youtubeHasError ||
    instagramHasError ||
    scheduleInvalid ||
    (selectedTikTok.length > 0 &&
      (tiktokCaptionTooLong ||
        (mode === "direct" &&
          (!privacyLevel ||
            brandedCantPrivate ||
            disclosureInvalid ||
            creatorQuery.isPending ||
            creatorQuery.isError ||
            !creatorQuery.data?.privacyLevelOptions.includes(privacyLevel) ||
            durationTooLong))))

  function handleToggleAccount(account: SocialAccount) {
    const checked = selectedIds.includes(account.id)
    setAccountError("")
    if (checked) {
      setSelectedIds((prev) => prev.filter((id) => id !== account.id))
      return
    }
    setSelectedIds((prev) => [
      ...(account.platform === "tiktok" ? prev.filter((id) => available.find((item) => item.id === id)?.platform !== "tiktok") : prev),
      account.id,
    ])
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (publish.isPending || regenerate.isPending) return
    if (!selectedIds.length) {
      setAccountError(t.publishChooseAccount)
      return
    }
    if (selectedYouTube.length > 0) setYoutubeTitleTouched(true)
    if (submitBlocked) {
      const firstErrorPlatform = selectedPlatforms.find((p) => platformHasError[p])
      if (firstErrorPlatform) setActivePlatformTab(firstErrorPlatform)
      return
    }
    setSubmitError("")
    publish.mutate()
  }

  const currentCaptionValue = platformCopy[currentPlatform]
  const currentExtras = platformExtras[currentPlatform]
  const currentPinnedComment = currentExtras?.pinnedComment?.trim()
  const tiktokPinnedComment = platformExtras.tiktok?.pinnedComment?.trim()
  const editingLocked = regenerate.isPending || publish.isPending
  function editPlatformExtra(field: "ctaLine" | "pinnedComment", value: string) {
    setPlatformExtras((previous) => ({
      ...previous,
      [currentPlatform]: { caption: "", hashtags: [], ...previous[currentPlatform], [field]: value },
    }))
  }
  const currentCaptionMax = currentPlatform === "youtube" ? CAPTION_MAX : currentPlatform === "tiktok" ? TIKTOK_CAPTION_MAX : INSTAGRAM_CAPTION_MAX
  const currentCaptionInvalid =
    currentPlatform === "youtube"
      ? youtubeCaptionTooLong
      : currentPlatform === "tiktok"
        ? tiktokCaptionTooLong
        : instagramCaptionTooLong || tooManyInstagramHashtags

  const schedulePresets = [
    { key: "3h", label: "+3h", date: () => defaultScheduleDate(3) },
    { key: "6h", label: "+6h", date: () => defaultScheduleDate(6) },
    { key: "12h", label: "+12h", date: () => defaultScheduleDate(12) },
    { key: "tmrw19", label: t.schedulePresetTomorrow19, date: () => tomorrowAt19() },
  ]

  const submitLabel =
    publishTiming === "schedule"
      ? t.schedulePublishSubmit
      : selectedTikTok.length && !selectedYouTube.length && !selectedInstagram.length && mode === "inbox"
        ? t.publishSubmitInbox
        : t.publishSubmit
  const pendingLabel = syncProgress === null
    ? t.publishSubmitting
    : t.publishSyncingClip.replace("{percent}", String(syncProgress))

  return (
    <form noValidate onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6 sm:py-5">
        <FieldGroup className="gap-5">
          {/* Account selector */}
          <fieldset className="space-y-2">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <legend className="text-sm font-medium">{t.publishTo}</legend>
              <WorkspaceBadge workspaceId={targetWorkspaceId} />
            </div>
            <div className="grid gap-2">
              {available.map((account) => {
                const checked = selectedIds.includes(account.id)
                const disabled = account.needsReconnect
                return (
                  <button
                    key={account.id}
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    disabled={disabled}
                    onClick={() => handleToggleAccount(account)}
                    className={cn(
                      "flex min-h-14 w-full items-center gap-3 rounded-lg border border-border bg-background px-3 py-2 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-background",
                      checked && "border-primary/40 bg-primary/[.04]",
                    )}
                  >
                    <AccountAvatar account={account} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{account.displayName}</span>
                      <span className={cn("block text-xs text-muted-foreground", disabled && "text-amber-700 dark:text-amber-400")}>
                        {disabled ? t.publishNeedsReconnect : t.socialPlatforms[account.platform]}
                      </span>
                    </span>
                    <span
                      aria-hidden="true"
                      className={cn(
                        "grid size-5 shrink-0 place-items-center rounded-[5px] border border-input transition-colors",
                        checked && "border-primary bg-primary text-primary-foreground",
                      )}
                    >
                      {checked && <Check className="size-3.5" strokeWidth={3} />}
                    </span>
                  </button>
                )
              })}
            </div>
            {accountError && <p className="text-sm text-destructive">{accountError}</p>}
          </fieldset>

          {/* Per-platform copy editor */}
          {selectedPlatforms.length > 0 && (
            <section className="space-y-4 rounded-xl border border-border bg-muted/15 p-3.5 sm:p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">{selectedPlatforms.length > 1 ? t.platformCopyLabel : t.publishCaptionLabelTikTok}</span>
                  {selectedPlatforms.length === 1 && (
                    <Badge variant="secondary" className="gap-1.5 px-2 py-0.5 text-xs font-medium">
                      <PlatformIcon platform={selectedPlatforms[0]} className="size-3.5" />
                      {t.socialPlatforms[selectedPlatforms[0]]}
                    </Badge>
                  )}
                </div>

              </div>
              <CaptionRegenerationControls clip={clip} regenerate={regenerate} disabled={publish.isPending} />

              {selectedPlatforms.length > 1 && (
                <ToggleGroup
                  type="single"
                  value={currentPlatform}
                  onValueChange={(value) => {
                    if (value) setActivePlatformTab(value as SocialPlatform)
                  }}
                  aria-label={t.platformCopyTabsLabel}
                  spacing={1}
                  className={cn(
                    "grid w-full rounded-lg border border-border bg-secondary/50 p-1 sm:flex",
                    selectedPlatforms.length === 3 ? "grid-cols-3" : "grid-cols-2",
                  )}
                >
                  {selectedPlatforms.map((platform) => (
                    <ToggleGroupItem
                      key={platform}
                      value={platform}
                      size="sm"
                      className="relative min-h-10 min-w-0 flex-1 gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs sm:h-8 sm:min-h-8 sm:px-3"
                    >
                      <PlatformIcon platform={platform} className="size-3.5 shrink-0" />
                      <span className="truncate">{t.socialPlatforms[platform]}</span>
                      {platformHasError[platform] && (
                        <span
                          aria-label={t.platformTabHasError}
                          title={t.platformTabHasError}
                          className="size-1.5 shrink-0 rounded-full bg-destructive"
                        />
                      )}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              )}

              {/* YouTube title field */}
              {currentPlatform === "youtube" && (
                <Field data-invalid={(youtubeTitleTouched && youtubeTitleEmpty) || youtubeTitleTooLong}>
                  <div className="flex items-center gap-2">
                    <FieldLabel htmlFor="publish-title">{t.publishTitleLabel}</FieldLabel>
                    <Counter id="publish-title-count" value={youtubeTitle.length} max={TITLE_MAX} />
                  </div>
                  <Input
                    id="publish-title"
                    name="title"
                    className="h-10 bg-background"
                    value={youtubeTitle}
                    readOnly={editingLocked}
                    onChange={(event) => setYoutubeTitle(event.target.value)}
                    onBlur={() => setYoutubeTitleTouched(true)}
                    aria-invalid={(youtubeTitleTouched && youtubeTitleEmpty) || youtubeTitleTooLong}
                    aria-required="true"
                    aria-describedby="publish-title-count"
                  />
                  {youtubeTitleTouched && youtubeTitleEmpty && <FieldDescription className="text-destructive">{t.publishTitleRequired}</FieldDescription>}
                  {youtubeTitleTooLong && <FieldDescription className="text-destructive">{t.publishTitleTooLong}</FieldDescription>}
                </Field>
              )}

              {/* Active platform caption/description textarea */}
              <Field data-invalid={currentCaptionInvalid}>
                <div className="flex items-center gap-2">
                  <FieldLabel htmlFor={`publish-caption-${currentPlatform}`}>
                    {currentPlatform === "youtube" ? t.publishCaptionLabel : t.publishCaptionLabelTikTok}
                  </FieldLabel>
                  {currentPlatform === "instagram" && (
                    <>
                      <span
                        id="publish-hashtag-count"
                        aria-live={tooManyInstagramHashtags ? "polite" : "off"}
                        className={cn(
                          "ml-auto font-mono text-[11px] tabular-nums text-muted-foreground",
                          tooManyInstagramHashtags && "font-semibold text-destructive",
                          !tooManyInstagramHashtags && instagramHashtagCount >= Math.floor(INSTAGRAM_HASHTAG_MAX * 0.9) && "text-amber-700 dark:text-amber-400",
                        )}
                      >
                        {instagramHashtagCount.toLocaleString(locale)}/{INSTAGRAM_HASHTAG_MAX.toLocaleString(locale)} #
                      </span>
                      <span aria-hidden="true" className="text-xs text-border">
                        ·
                      </span>
                    </>
                  )}
                  <Counter
                    id={`publish-caption-count-${currentPlatform}`}
                    value={composedCopy[currentPlatform].length}
                    max={currentCaptionMax}
                    className={currentPlatform === "instagram" ? "ml-0" : undefined}
                  />
                </div>
                <textarea
                  id={`publish-caption-${currentPlatform}`}
                  name={`caption-${currentPlatform}`}
                  rows={5}
                  value={currentCaptionValue}
                  onChange={(event) => {
                    const nextVal = event.target.value
                    setPlatformCopy((prev) => ({ ...prev, [currentPlatform]: nextVal }))
                  }}
                  aria-invalid={currentCaptionInvalid}
                  aria-busy={regenerate.isPending}
                  aria-describedby={
                    currentPlatform === "instagram"
                      ? `publish-caption-count-${currentPlatform} publish-hashtag-count`
                      : `publish-caption-count-${currentPlatform}`
                  }
                  readOnly={editingLocked}
                  className="field-sizing-content max-h-64 min-h-28 w-full resize-y rounded-lg border border-input bg-background px-3 py-2.5 text-sm leading-6 outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 read-only:opacity-60"
                />
                {currentPlatform === "youtube" && youtubeCaptionTooLong && (
                  <FieldDescription className="text-destructive">{t.publishCaptionTooLong}</FieldDescription>
                )}
                {currentPlatform === "tiktok" && tiktokCaptionTooLong && (
                  <FieldDescription className="text-destructive">{t.publishCaptionTikTokLimit}</FieldDescription>
                )}
                {currentPlatform === "instagram" && instagramCaptionTooLong && (
                  <FieldDescription className="text-destructive">{t.publishCaptionInstagramLimit}</FieldDescription>
                )}
                {currentPlatform === "instagram" && tooManyInstagramHashtags && (
                  <FieldDescription className="text-destructive">{t.publishHashtagsInstagramLimit}</FieldDescription>
                )}
              </Field>
              <Field>
                <FieldLabel htmlFor="publish-cta-line">{t.captionCtaLine}</FieldLabel>
                <Input id="publish-cta-line" value={currentExtras?.ctaLine ?? ""} maxLength={CTA_LINE_MAX}
                  readOnly={editingLocked} onChange={(event) => editPlatformExtra("ctaLine", event.target.value)} className={CAPTION_FIELD_CLASS} />
              </Field>
              <Field>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <FieldLabel htmlFor="publish-pinned-comment">{t.captionPinnedComment}</FieldLabel>
                  <Counter id="publish-pinned-comment-count" value={(currentExtras?.pinnedComment ?? "").length} max={PINNED_COMMENT_MAX} />
                </div>
                <Input id="publish-pinned-comment" value={currentExtras?.pinnedComment ?? ""} maxLength={PINNED_COMMENT_MAX}
                  aria-describedby="publish-pinned-comment-count" readOnly={editingLocked}
                  onChange={(event) => editPlatformExtra("pinnedComment", event.target.value)} className={CAPTION_FIELD_CLASS} />
                <FieldDescription>{t.captionPinnedManual}</FieldDescription>
              </Field>
              <div className="flex flex-wrap gap-2">
                {currentPlatform === "tiktok" && mode === "direct" && (
                  <Button type="button" variant="outline" className={CAPTION_COPY_CLASS} disabled={!composedCopy.tiktok}
                    onClick={() => void copyCaptionText(composedCopy.tiktok, t.tiktokCaptionCopied, t.captionCopyFailed)}>{t.captionCopyWithHashtags}</Button>
                )}
                {currentPinnedComment && (
                  <Button type="button" variant="outline" className={CAPTION_COPY_CLASS}
                    onClick={() => void copyCaptionText(currentPinnedComment, t.captionPinnedCopied, t.captionCopyFailed)}>{t.captionCopyPinned}</Button>
                )}
              </div>
              {currentPlatform === "youtube" && Boolean(currentExtras?.tags?.length) && (
                <Field>
                  <p className="text-sm font-medium">{t.captionYoutubeTags}</p>
                  <p className="text-sm break-words text-foreground">{currentExtras?.tags?.join(", ")}</p>
                  <Button type="button" variant="outline" className={cn(CAPTION_COPY_CLASS, "w-fit")}
                    onClick={() => void copyCaptionText(currentExtras?.tags?.join(", ") ?? "", t.captionYoutubeTagsCopied, t.captionCopyFailed)}>{t.captionCopyYoutubeTags}</Button>
                </Field>
              )}
            </section>
          )}

          {/* Shared cover frame picker */}
          {selectedPlatforms.length > 0 && (
            <PublishCoverPicker
              ref={coverPickerRef}
              clipId={clip.id}
              fallbackDurationSec={duration}
              defaultCoverMs={defaultCoverMs}
              value={coverTimestampMs}
              onChange={(nextMs) => {
                coverTouchedRef.current = true
                setCoverTimestampMs(nextMs)
              }}
              hasCoverSupportingTarget={hasCoverSupportingTarget}
              hasYouTube={selectedYouTube.length > 0}
              hasTikTokInbox={hasTikTokInbox}
            />
          )}

          {/* TikTok settings */}
          {selectedTikTok.length > 0 && (
            <section className="space-y-4 rounded-xl border border-border bg-muted/20 p-3 sm:p-4">
              <h3 className="flex items-center gap-2 text-sm font-semibold">
                <TikTokMark className="size-4" />
                {t.socialPlatforms.tiktok}
              </h3>
              <Field>
                <FieldLabel>{t.tiktokModeLabel}</FieldLabel>
                <div className="grid gap-2 sm:grid-cols-2">
                  {(["direct", "inbox"] as const).map((option) => (
                    <button
                      key={option}
                      type="button"
                      aria-pressed={mode === option}
                      onClick={() => setMode(option)}
                      className={cn(
                        "rounded-lg border p-3 text-left transition-colors",
                        mode === option ? "border-primary/50 bg-primary/[.05]" : "border-border bg-background hover:bg-muted/50",
                      )}
                    >
                      <span className="block text-sm font-medium">{option === "direct" ? t.tiktokModeDirect : t.tiktokModeInbox}</span>
                      <span className="mt-1 block text-xs leading-5 text-muted-foreground">
                        {option === "direct" ? t.tiktokModeDirectHint : t.tiktokModeInboxHint}
                      </span>
                    </button>
                  ))}
                </div>
              </Field>
              {mode === "inbox" ? (
                <div className="space-y-3 rounded-lg bg-background p-3">
                  <p className="text-sm leading-5 text-muted-foreground">{t.tiktokInboxNote}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="outline" className={CAPTION_COPY_CLASS} disabled={!composedCopy.tiktok}
                      onClick={() => void copyCaptionText(composedCopy.tiktok, t.tiktokCaptionCopied, t.captionCopyFailed)}>{t.captionCopyWithHashtags}</Button>
                    {tiktokPinnedComment && currentPlatform !== "tiktok" && (
                      <Button type="button" variant="outline" className={CAPTION_COPY_CLASS}
                        onClick={() => void copyCaptionText(tiktokPinnedComment, t.captionPinnedCopied, t.captionCopyFailed)}>{t.captionCopyPinned}</Button>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  <p className="rounded-lg bg-amber-500/10 px-3 py-2.5 text-xs leading-5 text-amber-900 dark:text-amber-200">{t.tiktokUnauditedNote}</p>
                  {creatorQuery.isPending ? (
                    <p className="flex items-center gap-2 text-sm text-muted-foreground">
                      <LoaderCircle className="size-4 animate-spin" />
                      {t.tiktokCreatorLoading}
                    </p>
                  ) : creatorQuery.isError ? (
                    <Alert variant="destructive">
                      <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                        <span>{t.tiktokCreatorError}</span>
                        <Button type="button" variant="outline" className="min-h-9 sm:min-h-0" onClick={() => void creatorQuery.refetch()}>
                          {t.retry}
                        </Button>
                      </AlertDescription>
                    </Alert>
                  ) : (
                    creatorQuery.data && (
                      <>
                        <div className="flex items-center gap-3 rounded-lg border border-border bg-background p-3">
                          {creatorQuery.data.avatarUrl ? (
                            <img src={creatorQuery.data.avatarUrl} alt="" className="size-10 rounded-full object-cover" />
                          ) : (
                            <AccountAvatar account={tiktokAccount!} />
                          )}
                          <div>
                            <p className="text-sm font-medium">{creatorQuery.data.nickname}</p>
                            <p className="text-xs text-muted-foreground">@{creatorQuery.data.username}</p>
                          </div>
                        </div>
                        <Field className="relative">
                          <FieldLabel htmlFor="tiktok-privacy">{t.tiktokPrivacyLabel}</FieldLabel>
                          <Select value={privacyLevel} onValueChange={setPrivacyLevel}>
                            <SelectTrigger id="tiktok-privacy" className="h-10 w-full">
                              <SelectValue placeholder={t.tiktokPrivacyPlaceholder} />
                            </SelectTrigger>
                            <SelectContent position="popper">
                              {creatorQuery.data.privacyLevelOptions
                                .filter((option) => TIKTOK_PRIVACY.includes(option))
                                .map((option) => (
                                  <SelectItem key={option} value={option} disabled={brandContent && option === "SELF_ONLY"}>
                                    {t.tiktokPrivacy[option as keyof typeof t.tiktokPrivacy]}
                                    {brandContent && option === "SELF_ONLY" ? ` — ${t.tiktokBrandedNotPrivate}` : ""}
                                  </SelectItem>
                                ))}
                            </SelectContent>
                          </Select>
                          {brandContent && privacyLevel === "SELF_ONLY" && (
                            <FieldDescription className="text-destructive">{t.tiktokBrandedNotPrivate}</FieldDescription>
                          )}
                        </Field>
                        <fieldset className="space-y-2">
                          <legend className="mb-2 text-sm font-medium">{t.tiktokInteractions}</legend>
                          {(
                            [
                              ["comment", allowComment, setAllowComment, creatorQuery.data.commentDisabled, t.tiktokAllowComments],
                              ["duet", allowDuet, setAllowDuet, creatorQuery.data.duetDisabled, t.tiktokAllowDuet],
                              ["stitch", allowStitch, setAllowStitch, creatorQuery.data.stitchDisabled, t.tiktokAllowStitch],
                            ] as const
                          ).map(([key, enabled, setter, disabled, label]) => (
                            <div key={key} className="relative flex items-center justify-between gap-3">
                              <label htmlFor={`tiktok-${key}`} className={cn("text-sm", disabled && "text-muted-foreground")}>
                                {label}
                                {disabled && <span className="ml-2 text-xs">{t.tiktokInteractionOff}</span>}
                              </label>
                              <Switch id={`tiktok-${key}`} checked={enabled} disabled={disabled} onCheckedChange={setter} />
                            </div>
                          ))}
                        </fieldset>
                        <div className="space-y-3 rounded-lg border border-border bg-background p-3">
                          <div className="relative flex items-center justify-between gap-3">
                            <div>
                              <p className="text-sm font-medium">{t.tiktokDisclose}</p>
                              <p className="text-xs text-muted-foreground">{t.tiktokDiscloseHint}</p>
                            </div>
                            <Switch
                              checked={disclose}
                              onCheckedChange={(checked) => {
                                setDisclose(checked)
                                if (!checked) {
                                  setBrandOrganic(false)
                                  setBrandContent(false)
                                }
                              }}
                            />
                          </div>
                          {disclose && (
                            <div className="space-y-3 border-t border-border pt-3">
                              <label className="flex items-start gap-2 text-sm">
                                <input
                                  type="checkbox"
                                  checked={brandOrganic}
                                  onChange={(event) => setBrandOrganic(event.target.checked)}
                                  className="mt-1 accent-primary"
                                />
                                <span>
                                  {t.tiktokYourBrand}
                                  <span className="block text-xs text-muted-foreground">{t.tiktokYourBrandHint}</span>
                                </span>
                              </label>
                              <label className="flex items-start gap-2 text-sm">
                                <input
                                  type="checkbox"
                                  checked={brandContent}
                                  onChange={(event) => setBrandContent(event.target.checked)}
                                  className="mt-1 accent-primary"
                                />
                                <span>
                                  {t.tiktokBranded}
                                  <span className="block text-xs text-muted-foreground">{t.tiktokBrandedHint}</span>
                                </span>
                              </label>
                              {disclosureInvalid && <p className="text-xs text-destructive">{t.tiktokDiscloseRequired}</p>}
                            </div>
                          )}
                        </div>
                        <p className="text-xs leading-5 text-muted-foreground">
                          {t.tiktokDeclarePrefix}{" "}
                          <a
                            className="underline underline-offset-2"
                            href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en"
                            target="_blank"
                            rel="noreferrer"
                          >
                            {t.tiktokMusicUsage}
                          </a>
                          {brandContent && (
                            <>
                              {" "}
                              {t.tiktokAnd}{" "}
                              <a
                                className="underline underline-offset-2"
                                href="https://www.tiktok.com/legal/page/global/bc-policy/en"
                                target="_blank"
                                rel="noreferrer"
                              >
                                {t.tiktokBrandedPolicy}
                              </a>
                            </>
                          )}
                          .
                        </p>
                        <p className="text-xs leading-5 text-muted-foreground">{t.tiktokProcessingNote}</p>
                        {durationTooLong && creatorQuery.data && (
                          <p role="alert" className="text-sm text-destructive">
                            {t.tiktokTooLong
                              .replace("{duration}", formatDuration(duration!))
                              .replace("{max}", formatDuration(creatorQuery.data.maxVideoPostDurationSec))}
                          </p>
                        )}
                      </>
                    )
                  )}
                </>
              )}
            </section>
          )}

          {/* Instagram note */}
          {selectedInstagram.length > 0 && (
            <section className="space-y-2 rounded-xl border border-border bg-muted/20 p-3 sm:p-4">
              <h3 className="flex items-center gap-2 text-sm font-semibold">
                <InstagramMark className="size-4" />
                {t.socialPlatforms.instagram}
              </h3>
              <p className="rounded-lg bg-muted/60 px-3 py-2.5 text-xs leading-5 text-muted-foreground">{t.instagramPublicNote}</p>
              <p className="text-xs leading-5 text-muted-foreground">
                {t.instagramCaptionHint.replace("{chars}", INSTAGRAM_CAPTION_MAX.toLocaleString(locale)).replace("{tags}", String(INSTAGRAM_HASHTAG_MAX))}
              </p>
            </section>
          )}

          {/* YouTube visibility & madeForKids */}
          {selectedYouTube.length > 0 && (
            <>
              <div className="grid gap-5 sm:grid-cols-2 sm:gap-4">
                <Field className="relative">
                  <FieldLabel htmlFor="publish-privacy">{t.publishPrivacy}</FieldLabel>
                  <Select value={privacy} onValueChange={(value) => setPrivacy(value as Privacy)}>
                    <SelectTrigger id="publish-privacy" className="h-10 w-full" aria-describedby="publish-privacy-hint">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      {PRIVACY.map((option) => (
                        <SelectItem key={option} value={option}>
                          {t.privacyOptions[option]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FieldDescription id="publish-privacy-hint" className="text-xs">
                    {t.privacyHints[privacy]}
                  </FieldDescription>
                </Field>
                <Field className="relative">
                  <div className="relative flex min-h-5 items-center justify-between gap-3">
                    <FieldLabel htmlFor="publish-kids">{t.publishMadeForKids}</FieldLabel>
                    <Switch id="publish-kids" checked={madeForKids} onCheckedChange={setMadeForKids} aria-describedby="publish-kids-hint" />
                  </div>
                  <FieldDescription id="publish-kids-hint" className="text-xs">
                    {t.publishMadeForKidsHint}
                  </FieldDescription>
                </Field>
                <Field className="relative sm:col-span-2">
                  <FieldLabel htmlFor="publish-youtube-category">{t.youtubeCategoryLabel}</FieldLabel>
                  <Select
                    value={youtubeCategoryOverride || DEFAULT_YOUTUBE_CATEGORY_VALUE}
                    onValueChange={(value) =>
                      setYoutubeCategoryOverride(
                        value === DEFAULT_YOUTUBE_CATEGORY_VALUE
                          ? ""
                          : isYoutubeCategoryId(value)
                            ? value
                            : "",
                      )
                    }
                  >
                    <SelectTrigger
                      id="publish-youtube-category"
                      data-testid="publish-youtube-category"
                      className="min-h-11 w-full bg-background sm:min-h-10"
                      aria-describedby="publish-youtube-category-hint"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      <SelectItem value={DEFAULT_YOUTUBE_CATEGORY_VALUE}>
                        {workspaceYoutubeCategoryId
                          ? t.youtubeCategoryPublishDefault.replace(
                              "{category}",
                              t.youtubeCategories[
                                YOUTUBE_CATEGORIES.find((item) => item.id === workspaceYoutubeCategoryId)?.key ?? "peopleBlogs"
                              ],
                            )
                          : t.youtubeCategoryWorkspaceDefault}
                      </SelectItem>
                      {YOUTUBE_CATEGORIES.map((category) => (
                        <SelectItem key={category.id} value={category.id}>
                          {t.youtubeCategories[category.key]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FieldDescription id="publish-youtube-category-hint" className="text-xs">
                    {t.youtubeCategoryHint}
                  </FieldDescription>
                </Field>
              </div>
              <p className="flex items-start gap-2 rounded-lg bg-muted/60 px-3 py-2.5 text-xs leading-5 text-muted-foreground">
                <YouTubeMark className="mt-0.5 size-4 shrink-0" />
                {t.publishShortsNote}
              </p>
            </>
          )}

          {/* Publish timing / Schedule controls */}
          <section className="space-y-3 rounded-xl border border-border bg-muted/20 p-3.5 sm:p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-medium">
                <Clock aria-hidden="true" className="size-4 text-muted-foreground" />
                <span>{t.publishTiming}</span>
              </div>
              <ToggleGroup
                type="single"
                value={publishTiming}
                onValueChange={(value) => {
                  if (!value) return
                  const next = value as "now" | "schedule"
                  setPublishTiming(next)
                  if (next === "schedule") {
                    const currentDate = scheduledLocal ? new Date(scheduledLocal) : null
                    if (!currentDate || Number.isNaN(currentDate.getTime()) || currentDate.getTime() <= Date.now() + 60_000) {
                      setScheduledLocal(toDatetimeLocalValue(defaultScheduleDate(3)))
                    }
                  }
                }}
                aria-label={t.publishTiming}
                spacing={1}
                className="rounded-lg border border-border bg-secondary/50 p-0.5"
              >
                <ToggleGroupItem
                  value="now"
                  size="sm"
                  className="min-h-9 rounded-md px-3 text-xs font-medium data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs sm:h-7 sm:min-h-0 sm:px-2.5"
                >
                  {t.publishTimingNow}
                </ToggleGroupItem>
                <ToggleGroupItem
                  value="schedule"
                  size="sm"
                  className="min-h-9 gap-1 rounded-md px-3 text-xs font-medium data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs sm:h-7 sm:min-h-0 sm:px-2.5"
                >
                  <CalendarClock aria-hidden="true" className="size-3.5" />
                  {t.publishTimingSchedule}
                </ToggleGroupItem>
              </ToggleGroup>
            </div>

            {publishTiming === "schedule" && (
              <div className="space-y-2.5 border-t border-border/70 pt-3">
                <Field data-invalid={scheduleInvalid}>
                  <FieldLabel htmlFor="publish-schedule-at" className="text-xs text-muted-foreground">
                    {t.scheduleDateTimeLabel}
                  </FieldLabel>
                  <Input
                    id="publish-schedule-at"
                    type="datetime-local"
                    min={minLocal}
                    max={maxLocal}
                    value={scheduledLocal}
                    onChange={(event) => setScheduledLocal(event.target.value)}
                    aria-invalid={scheduleInvalid}
                    className="h-10 bg-background font-mono text-sm tabular-nums"
                  />
                </Field>
                <div className="flex flex-wrap items-center gap-1.5">
                  {schedulePresets.map((preset) => (
                    <Button
                      key={preset.key}
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-9 rounded-full bg-background px-3 text-xs font-normal sm:h-7 sm:min-h-0 sm:px-2.5"
                      onClick={() => setScheduledLocal(toDatetimeLocalValue(preset.date()))}
                    >
                      {preset.label}
                    </Button>
                  ))}
                </div>
                {scheduleInPast || scheduleInvalidDate ? (
                  <p role="alert" className="text-xs text-destructive">
                    {t.scheduleMustBeFuture}
                  </p>
                ) : scheduleTooFar ? (
                  <p role="alert" className="text-xs text-destructive">
                    {t.scheduleTooFar}
                  </p>
                ) : (
                  parsedScheduleDate && (
                    <p className="flex items-center gap-1.5 text-xs text-sky-700 dark:text-sky-300">
                      <CalendarClock aria-hidden="true" className="size-3.5 shrink-0" />
                      <span>{t.scheduleWillPublishAt.replace("{time}", formatScheduledDateTime(parsedScheduleDate, locale))}</span>
                    </p>
                  )
                )}
              </div>
            )}
          </section>

          {submitError && (
            <Alert ref={submitErrorRef} variant="destructive" className="*:data-[slot=alert-description]:text-destructive">
              <CircleAlert aria-hidden="true" />
              <AlertDescription className="wrap-anywhere">{submitError}</AlertDescription>
            </Alert>
          )}

          {remoteClipId && publications.isLoading && <p role="status" className="text-sm text-muted-foreground">{t.loading}</p>}
          {remoteClipId && publications.isError && <p role="alert" className="text-sm text-destructive">{t.publishLoadError}</p>}
          {remoteClipId && history.length > 0 && <PublicationList title={t.publishHistory} items={history} clipId={remoteClipId} youtubePinnedComment={clip.platformCaptions?.youtube?.pinnedComment} />}
        </FieldGroup>
      </div>

      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-card px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-3">
        <span role="status" className="sr-only">{publish.isPending ? pendingLabel : ""}</span>
        <Button type="button" variant="ghost" className="min-h-11 px-4 sm:h-10 sm:min-h-10" onClick={onClose}>
          {t.cancelAction}
        </Button>
        <Button
          type="submit"
          className="min-h-11 min-w-0 flex-1 whitespace-normal px-4 disabled:aria-busy:opacity-100 sm:h-10 sm:min-h-10 sm:flex-none sm:min-w-36"
          disabled={publish.isPending || regenerate.isPending || submitBlocked}
          aria-busy={publish.isPending}
        >
          {publish.isPending ? (
            <>
              <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
              {pendingLabel}
            </>
          ) : (
            <>
              {publishTiming === "schedule" && <CalendarClock aria-hidden="true" className="size-4" />}
              {submitLabel}
              {selectedIds.length > 1 && <span className="tabular-nums opacity-70">· {selectedIds.length}</span>}
            </>
          )}
        </Button>
      </div>
    </form>
  )
}

function formatDuration(seconds: number) {
  const mins = Math.floor(seconds / 60)
  const secs = Math.floor(seconds % 60)
  return mins ? `${mins}m ${secs}s` : `${secs}s`
}

export function AccountAvatar({ account }: { account: SocialAccount }) {
  const [failed, setFailed] = useState(false)
  const Mark = account.platform === "tiktok" ? TikTokMark : account.platform === "instagram" ? InstagramMark : YouTubeMark
  return (
    <span className="relative shrink-0">
      {account.avatarUrl && !failed ? (
        <img src={account.avatarUrl} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} className="size-9 rounded-full bg-muted object-cover" />
      ) : (
        <span aria-hidden="true" className="grid size-9 place-items-center rounded-full bg-muted text-xs font-semibold text-muted-foreground">
          {account.displayName.trim()[0]?.toUpperCase() ?? "?"}
        </span>
      )}
      <span className="absolute -bottom-0.5 -right-1 grid size-4 place-items-center rounded-full bg-card">
        <Mark className="size-3.5" />
      </span>
    </span>
  )
}

function PublicationList({ title, items, clipId, live = false, youtubePinnedComment }: {
  title: string; items: PublicationResponse[]; clipId: string; live?: boolean; youtubePinnedComment?: string
}) {
  const t = useT()
  const { language } = useLanguage()
  const client = useQueryClient()
  const summary = summarizeClipViews(items)
  const refreshMetrics = useMutation({
    mutationFn: () => refreshClipPublicationMetrics(clipId),
    onSuccess: (result) => {
      client.setQueryData<PublicationResponse[]>(publicationsKey(clipId), result.publications)
      invalidatePublicationLists(client)
      if (result.refreshed > 0) {
        toast.success(result.refreshed === 1 ? t.statsRefreshedOne : t.statsRefreshed.replace("{count}", String(result.refreshed)))
      } else {
        toast.info(t.statsUpToDate)
      }
    },
    onError: () => toast.error(t.statsRefreshFailed),
  })

  return (
    <section aria-label={title}>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-xs font-medium uppercase tracking-[.08em] text-muted-foreground">{title}</h3>
          {summary.hasPublished && summary.totalViews !== null && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Badge variant="secondary" className="h-5 gap-1 px-1.5 font-mono text-[11px] font-medium tabular-nums">
                  <Eye aria-hidden="true" className="size-3 text-muted-foreground" />
                  {formatCompactCount(summary.totalViews)}
                </Badge>
              </TooltipTrigger>
              <TooltipContent side="top">
                <span>{t.totalViews}:</span>
                <span className="font-mono font-semibold tabular-nums">{formatExactCount(summary.totalViews, language)}</span>
              </TooltipContent>
            </Tooltip>
          )}
        </div>
        {summary.hasPublished && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-9 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground sm:h-7 sm:min-h-0 sm:px-2"
            disabled={refreshMetrics.isPending}
            onClick={() => refreshMetrics.mutate()}
          >
            <RefreshCw aria-hidden="true" className={cn("size-3.5", refreshMetrics.isPending && "animate-spin")} />
            {refreshMetrics.isPending ? t.refreshingStats : t.refreshStats}
          </Button>
        )}
      </div>
      {items.length ? (
        <ul aria-live={live ? "polite" : undefined} className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-background">
          {items.map((item) => (
            <PublicationRow key={item.id} item={item} clipId={clipId} youtubePinnedComment={youtubePinnedComment} />
          ))}
        </ul>
      ) : live ? (
        <div className="space-y-2 rounded-lg border border-border p-3">
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-1 w-full" />
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{t.publishHistoryEmpty}</p>
      )}
    </section>
  )
}

function PublicationRow({ item, clipId, youtubePinnedComment }: { item: PublicationResponse; clipId: string; youtubePinnedComment?: string }) {
  const t = useT()
  const { language } = useLanguage()
  const locale = language === "id" ? "id-ID" : "en-US"
  const client = useQueryClient()

  const retry = useMutation({
    mutationFn: () => api<PublicationResponse>(`/publications/${item.id}/retry`, { method: "POST" }),
    onSuccess: (next) => {
      if (next?.id) {
        client.setQueryData<PublicationResponse[]>(publicationsKey(clipId), (previous = []) =>
          previous.map((row) => (row.id === next.id ? next : row)),
        )
      }
      void client.invalidateQueries({ queryKey: publicationsKey(clipId) })
      invalidatePublicationLists(client)
    },
    onError: () => toast.error(t.retryUploadFailed),
  })

  const cancelScheduled = useMutation({
    mutationFn: () => api<PublicationResponse>(`/publications/${item.id}/cancel`, { method: "POST" }),
    onSuccess: (next) => {
      if (next?.id) {
        client.setQueryData<PublicationResponse[]>(publicationsKey(clipId), (previous = []) =>
          previous.map((row) => (row.id === next.id ? next : row)),
        )
      }
      void client.invalidateQueries({ queryKey: publicationsKey(clipId) })
      invalidatePublicationLists(client)
      toast.success(t.publishScheduleCancelled)
    },
    onError: () => toast.error(t.publishCancelFailed),
  })

  const progress = Math.max(0, Math.min(100, Math.round(item.progress)))
  const when = item.publishedAt ?? item.updatedAt ?? item.createdAt
  const statusText =
    item.platform === "tiktok" && item.mode === "inbox" && item.status === "published"
      ? t.publishSentToInbox
      : item.status === "processing" && item.platform === "tiktok"
        ? t.publishProcessingTikTok
        : item.status === "processing" && item.platform === "instagram"
          ? t.publishProcessingInstagram
          : t.publishStatus[item.status]
  const privacyLabel =
    item.platform === "tiktok"
      ? (t.tiktokPrivacy[item.privacy as keyof typeof t.tiktokPrivacy] ?? item.privacy)
      : item.platform === "instagram"
        ? t.instagramPrivacyLabel
        : (t.privacyOptions[item.privacy as keyof typeof t.privacyOptions] ?? item.privacy)
  const PlatformMarkIcon = item.platform === "tiktok" ? TikTokMark : item.platform === "instagram" ? InstagramMark : YouTubeMark
  const accountLabel = item.accountName?.trim() || t.socialPlatforms[item.platform]
  const hasMetrics = [item.viewCount, item.likeCount, item.commentCount, item.shareCount, item.saveCount].some(isObservedCount)
  const errorHint = item.metricsError ? metricsErrorMessage(item.metricsError, t) : null
  const formattedSchedule = item.scheduledAt ? formatScheduledDateTime(item.scheduledAt, locale) : ""
  const canRetry = (item.status === "failed" || item.status === "cancelled") && item.accountId !== null

  const pinnedComment = item.platform === "youtube" && item.status === "published" ? youtubePinnedComment?.trim() : undefined
  const hasAction = (item.status === "published" && Boolean(item.externalUrl || pinnedComment)) || item.status === "scheduled" || canRetry

  return (
    <li className="px-3 py-3">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2 sm:flex-nowrap sm:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <StatusIcon status={item.status} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="flex min-w-0 items-center gap-1.5 truncate text-sm font-medium">
                <PlatformMarkIcon className="size-3.5 shrink-0" />
                <span className="truncate">{accountLabel}</span>
              </p>
              {item.status === "scheduled" && (
                <Badge
                  variant="outline"
                  className="h-5 gap-1 border-sky-500/35 bg-sky-500/12 px-2 text-[11px] font-medium text-sky-700 dark:border-sky-400/35 dark:bg-sky-400/15 dark:text-sky-300"
                >
                  <Clock aria-hidden="true" className="size-3" />
                  {formattedSchedule ? t.scheduledAtLabel.replace("{time}", formattedSchedule) : t.publishStatus.scheduled}
                </Badge>
              )}
              {item.status === "cancelled" && (
                <Badge variant="secondary" className="h-5 px-2 text-[11px] font-medium text-muted-foreground">
                  {t.publishStatus.cancelled}
                </Badge>
              )}
            </div>
            <p className="mt-0.5 truncate text-xs text-muted-foreground">
              {item.status === "scheduled" ? (
                <>
                  {privacyLabel}
                  {item.scheduledAt && <> · {relativeAge(item.scheduledAt, locale)}</>}
                </>
              ) : item.status === "cancelled" ? (
                <>
                  {privacyLabel} · {relativeAge(when, locale)}
                </>
              ) : (
                <>
                  <span className={cn(item.status === "failed" && "text-destructive", item.status === "published" && "text-foreground")}>
                    {statusText}
                    {item.status === "uploading" && <span className="tabular-nums"> · {progress}%</span>}
                  </span>{" "}
                  · {privacyLabel} · {relativeAge(when, locale)}
                </>
              )}
            </p>
          </div>
        </div>
        {hasAction && (
          <div className="flex w-full flex-wrap items-center gap-2 pl-11 sm:w-auto sm:shrink-0 sm:pl-0">
            {pinnedComment && (
              <Button type="button" variant="outline" className={cn(CAPTION_COPY_CLASS, "text-xs")}
                onClick={() => void copyCaptionText(pinnedComment, t.captionPinnedCopied, t.captionCopyFailed)}>{t.captionCopyPinned}</Button>
            )}
            {item.status === "published" && item.externalUrl && (
              <a
                href={item.externalUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-md border border-border/70 bg-muted/40 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted sm:border-0 sm:bg-transparent sm:text-sm"
              >
                {item.platform === "tiktok" ? t.openOnTikTok : item.platform === "instagram" ? t.openOnInstagram : t.openOnYouTube}
                <ExternalLink aria-hidden="true" className="size-3.5" />
              </a>
            )}
            {item.status === "scheduled" && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-9 shrink-0 px-2.5 text-xs text-muted-foreground hover:text-destructive sm:h-8 sm:min-h-0"
                disabled={cancelScheduled.isPending}
                onClick={() => cancelScheduled.mutate()}
              >
                {cancelScheduled.isPending ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <X aria-hidden="true" className="size-3.5" />}
                {t.cancelSchedule}
              </Button>
            )}
            {canRetry && (
              <Button
                type="button"
                variant="outline"
                className="min-h-9 shrink-0 px-3 sm:h-9"
                disabled={retry.isPending}
                onClick={() => retry.mutate()}
              >
                {retry.isPending ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : <RotateCcw aria-hidden="true" className="size-3.5" />}
                {t.retryUpload}
              </Button>
            )}
          </div>
        )}
      </div>

      {item.status === "published" && hasMetrics && (
        <div className="mt-2 ml-11 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <PublicationCounts publication={item} />
          {item.metricsUpdatedAt && (
            <>
              <Separator orientation="vertical" className="hidden h-3 sm:block" />
              <span className="text-[11px] text-muted-foreground/80">{t.statsUpdatedAgo.replace("{age}", relativeAge(item.metricsUpdatedAt, locale))}</span>
            </>
          )}
          {item.metricsError === "account_disconnected" && errorHint && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={errorHint}
                  className="hidden size-5 text-muted-foreground/80 hover:text-foreground sm:inline-flex"
                >
                  <Info aria-hidden="true" className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top" align="end">
                {errorHint}
              </TooltipContent>
            </Tooltip>
          )}
        </div>
      )}
      {item.status === "published" && item.metricsError === "account_disconnected" && hasMetrics && errorHint && (
        <p className="mt-1.5 ml-11 flex items-start gap-1.5 text-xs leading-5 text-muted-foreground sm:hidden">
          <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/80" />
          <span>{errorHint}</span>
        </p>
      )}
      {item.status === "published" && !hasMetrics && errorHint && (
        <Tooltip>
          <TooltipTrigger asChild>
            <p className="mt-2 ml-11 flex items-start gap-1.5 text-xs leading-5 text-muted-foreground sm:items-center">
              <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/80 sm:mt-0" />
              <span className="whitespace-normal sm:truncate">{errorHint}</span>
            </p>
          </TooltipTrigger>
          <TooltipContent side="top" align="start">
            {errorHint}
          </TooltipContent>
        </Tooltip>
      )}
      {item.status === "uploading" && <Progress value={progress} aria-label={`${t.publishStatus.uploading} ${progress}%`} className="mt-2.5 h-1.5" />}
      {(item.status === "queued" || item.status === "processing") && (
        <div aria-hidden="true" className="publish-indeterminate mt-2.5 h-1.5 overflow-hidden rounded-full bg-muted">
          <span className="block h-full w-1/3 rounded-full bg-primary/60" />
        </div>
      )}
      {item.coverError && (
        <p className="mt-2 ml-11 flex items-start gap-1.5 rounded-md bg-amber-500/10 px-2.5 py-1.5 text-xs leading-5 text-amber-900 dark:text-amber-200">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <span>
            <span className="font-medium">{t.publishCoverWarningPrefix}</span> {item.coverError}
          </span>
        </p>
      )}
      {item.status === "failed" && item.error && (
        <p className="mt-2 rounded-md bg-destructive/5 px-2.5 py-2 text-xs leading-5 text-destructive">{item.error}</p>
      )}
    </li>
  )
}

function StatusIcon({ status }: { status: PublicationStatus }) {
  if (status === "published") {
    return (
      <span className="grid size-8 shrink-0 place-items-center rounded-full bg-accent/15 text-accent">
        <Check aria-hidden="true" className="size-4" strokeWidth={2.5} />
      </span>
    )
  }
  if (status === "scheduled") {
    return (
      <span className="grid size-8 shrink-0 place-items-center rounded-full bg-sky-500/12 text-sky-600 dark:bg-sky-400/15 dark:text-sky-400">
        <Clock aria-hidden="true" className="size-4" />
      </span>
    )
  }
  if (status === "cancelled") {
    return (
      <span className="grid size-8 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground">
        <Ban aria-hidden="true" className="size-4" />
      </span>
    )
  }
  if (status === "failed") {
    return (
      <span className="grid size-8 shrink-0 place-items-center rounded-full bg-destructive/10 text-destructive">
        <TriangleAlert aria-hidden="true" className="size-4" />
      </span>
    )
  }
  return (
    <span className="grid size-8 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground">
      <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
    </span>
  )
}
