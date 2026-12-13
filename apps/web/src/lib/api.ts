import {
  CLIP_BULK_MAX, JOB_BULK_MAX,
  CLIP_IMPORT_CHUNK_BYTES, CLIP_IMPORT_MAX_BYTES,
  CLIP_MERGE_HOOK_TEXT_MAX, CLIP_MERGE_MAX, CLIP_MERGE_MIN, CLIP_MERGE_TITLE_MAX,
  DEFAULT_MERGE_INTRO_HOOK_MODE, MERGE_INTRO_HOOK_MODES,
  type BulkDeleteClipsResponse, type BulkDeleteJobsResponse, type BulkMoveClipsWorkspaceResponse,
  type Clip as SharedClip,
  type ClipCandidateEngagement, type ClipGoal, type ClipSelectionInput,
  type FreeCrop, type FreeCropLayer, type LayeredFreeCrop, type LegacyFreeCrop,
  type ClipImportChunkResponse, type ClipImportInitResponse, type ClipImportResponse, type ClipRemoteLink,
  type ClipPublicationSummary, type HookPresentationSettings, type JobListPreviewClip, type PublicationResponse,
  type ImageGenSettings, type ImageGenSettingsPatch,
  type MergeClipsRequest, type MergeClipsStartResponse, type MergeClipsStatusResponse, type MergeIntroHookMode,
  type MicroPromptConfig, type PlatformCaptions, type SocialAccountResponse, type SplitPart,
  type CreateWorkspacePayload, type UpdateWorkspacePayload, type WorkspaceEngagementSettings, type WorkspaceResponse,
} from "@clipper/shared"
export {
  CLIP_BULK_MAX, JOB_BULK_MAX,
  CLIP_MERGE_HOOK_TEXT_MAX, CLIP_MERGE_MAX, CLIP_MERGE_MIN, CLIP_MERGE_TITLE_MAX,
  DEFAULT_MERGE_INTRO_HOOK_MODE, MERGE_INTRO_HOOK_MODES,
  type BulkDeleteClipsResponse, type BulkDeleteJobsResponse, type BulkMoveClipsWorkspaceResponse,
  type CreateWorkspacePayload, type UpdateWorkspacePayload,
  type MergeClipsRequest, type MergeClipsStartResponse, type MergeClipsStatusResponse, type MergeIntroHookMode,
  type SharedClip, type SplitPart, type FreeCrop, type FreeCropLayer, type LayeredFreeCrop, type LegacyFreeCrop,
}
import { apiUrl, cachedPublishApiBase, isDesktopBuild, normalizePublishApiBase, publishApiUrl, publishAuthHeaders, publishSetupMessage } from "@/lib/desktop"
import {
  MEDIA_UPLOAD_MAX_BYTES,
  type MediaAssetResponse,
  type MediaCutSegment,
  type PrimaryMediaSource,
  type SplitScreenConfig,
  type SplitScreenSegment,
  type ThreePanelImages,
  type WebImageOrientation,
  type WebImageSearchResponse,
  type WebImageSearchSource,
} from "./split-screen"
import type { ClipActiveRenderSummary } from "./clip-editor"
export type SourceSettings = { hookTemplate?: import("./hook-template").HookTemplate; primarySource?: PrimaryMediaSource | null; splitScreen?: SplitScreenConfig | null }
import type { CaptionStyle } from "@/lib/caption-style"
import type { SourceChannelInfo, SourceWatermarkConfig } from "@/lib/source-watermark"
import type { JobWatermarkValue, WatermarkChromaKey, WatermarkDefaultValue } from "@/lib/watermark"

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled"
export type Reframe = "center_crop" | "face_tracking" | "blurred_fill" | "black_bars" | "free_crop"
export type AspectRatio = "9:16" | "1:1" | "16:9"
export type MaxSourceSec = number | null
export type CaptionLanguage = "auto" | "id" | "en"
export const CAPTION_LANGUAGES: CaptionLanguage[] = ["auto", "id", "en"]
export const isCaptionLanguage = (value: unknown): value is CaptionLanguage => value === "auto" || value === "id" || value === "en"
export type TranscriptSource = "youtube" | "auto" | "live_chat_stt"
export const TRANSCRIPT_SOURCES: readonly TranscriptSource[] = ["youtube", "auto", "live_chat_stt"]
export const DEFAULT_TRANSCRIPT_SOURCE: TranscriptSource = "youtube"
export const isTranscriptSource = (value: unknown): value is TranscriptSource => value === "youtube" || value === "auto" || value === "live_chat_stt"
export type LlmStatus = {
  workerOnline: boolean
  configured: boolean
  model: string | null
  sttConfigured?: boolean
  sttModel?: string | null
  lastCall: null | { ok: boolean; at: string; error?: string }
  updatedAt: string | null
}
export const CUSTOM_HASHTAGS_MAX = 15
export const CUSTOM_HASHTAG_MAX_LENGTH = 50

export function parseCustomHashtags(raw: unknown): string[] {
  const items = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : []
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    for (const part of item.split(/[\s,#]+/)) {
      const tag = part.replace(/[^\p{L}\p{N}_]/gu, "").slice(0, CUSTOM_HASHTAG_MAX_LENGTH)
      if (!tag) continue
      const key = tag.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      result.push(tag)
      if (result.length >= CUSTOM_HASHTAGS_MAX) return result
    }
  }
  return result
}

export function formatCustomHashtagsInput(tags: string[] | null | undefined): string {
  const parsed = parseCustomHashtags(tags)
  return parsed.map((tag) => `#${tag}`).join(" ")
}

export type JobRangePayload = ClipCandidateEngagement & { start: number; end: number; title?: string; reason?: string; hookText?: string; viralScore?: number; microPrompt?: MicroPromptConfig; primarySegments?: MediaCutSegment[]; splitTimeline?: SplitScreenSegment[]; panelImages?: ThreePanelImages; splitParts?: SplitPart[] | null }
export type JobInput = SourceSettings & ClipSelectionInput & { url: string; liveStreamId?: string; mode: "auto" | "manual"; reframe: Reframe; freeCrop?: FreeCrop | null; captions: boolean; hookBanner: boolean; hookMotion: import("./hook-motion").HookMotionPair; normalizeAudio: boolean; twoSpeakers: boolean; facecam: boolean; aspectRatio: AspectRatio; captionLanguage: CaptionLanguage; transcriptSource: TranscriptSource; captionStyle?: CaptionStyle | null; customHashtags?: string[]; maxSourceSec?: number | null; clipCount?: number; targetDurationSec: number; description?: string; ranges?: JobRangePayload[]; watermark?: WatermarkDefaultValue; sourceWatermark?: SourceWatermarkConfig | null; outro: { outroId: string } | null }
export type PreviewInput = Pick<JobInput, keyof SourceSettings | keyof ClipSelectionInput | "url" | "description" | "clipCount" | "maxSourceSec" | "targetDurationSec" | "transcriptSource">
export type JobPreviewCandidate = ClipCandidateEngagement & { splitTimeline?: SplitScreenSegment[]; start: number; end: number; title: string; reason: string; viralScore?: number | null; hookText?: string | null }
export type JobPreview = SourceSettings & { id: string; url: string; clipGoal?: ClipGoal; transcriptSource?: TranscriptSource; status: "queued" | "running" | "done" | "failed"; error: string | null; brollSummaries?: Record<string,string> | null; candidates: JobPreviewCandidate[] | null; cues: { start: number; end: number; text: string }[] | null }
export type Job = SourceSettings & WorkspaceEngagementSettings & { id: string; url: string; workspaceId?: string | null; clipGoal?: ClipGoal; liveStreamId?: string | null; runSeq?: number; mode: string; reframe: Reframe; freeCrop?: FreeCrop | null; captions: boolean; hookBanner?: boolean; hookMotion?: import("./hook-motion").HookMotionPair; normalizeAudio?: boolean; twoSpeakers: boolean; facecam: boolean; aspectRatio: AspectRatio; maxSourceSec: MaxSourceSec; clipCount: number; targetDurationSec: number; description: string | null; captionLanguage?: CaptionLanguage; transcriptSource?: TranscriptSource; captionStyle?: CaptionStyle | null; customHashtags?: string[]; watermark?: JobWatermarkValue; sourceWatermark?: SourceWatermarkConfig | null; status: JobStatus; stage: "download" | "transcribe" | "select" | "render" | "save" | null; progress: number; message: string | null; error: string | null; createdAt: string; startedAt: string | null; finishedAt: string | null; clipsCount: number; previewClip?: JobListPreviewClip | null }
export type PublishMode = "direct" | "inbox"
export type PublicationStatus = "scheduled" | "queued" | "uploading" | "processing" | "published" | "failed" | "cancelled"
export const UPLOADING_PUBLICATION_STATUSES: readonly PublicationStatus[] = ["queued", "uploading", "processing"]
export const ACTIVE_PUBLICATION_STATUSES: readonly PublicationStatus[] = ["scheduled", "queued", "uploading", "processing"]
export const isUploadingPublication = (status: PublicationStatus) => UPLOADING_PUBLICATION_STATUSES.includes(status)
export const isScheduledPublication = (status: PublicationStatus) => status === "scheduled"
export const isActivePublication = (status: PublicationStatus) => ACTIVE_PUBLICATION_STATUSES.includes(status)

export type { PlatformCaptions, PlatformCaptionVariant } from "@clipper/shared"

export type TikTokCreatorInfo = { nickname: string; username: string; avatarUrl: string | null; privacyLevelOptions: string[]; commentDisabled: boolean; duetDisabled: boolean; stitchDisabled: boolean; maxVideoPostDurationSec: number }
export type TiktokPublishOptions = {
  privacyLevel: string
  disableComment: boolean
  disableDuet: boolean
  disableStitch: boolean
  brandContent: boolean
  brandOrganic: boolean
}
export type { ClipPublicationSummary }
export type Publication = PublicationResponse
export interface ClipCoverUploadResponse {
  coverId: string
}
export interface BatchSchedulePublishRequest {
  clipIds?: string[]
  accountIds: string[]
  workspaceId?: string | null
  startAt?: string
  intervalHours: number
  privacy?: "public" | "unlisted" | "private"
  madeForKids?: boolean
  youtubeCategoryId?: string
  tiktokMode?: PublishMode
  tiktok?: TiktokPublishOptions
}
export interface BatchSchedulePublishResponse {
  scheduled: Publication[]
  skipped: { clipId: string; accountId: string; reason: string }[]
}
export interface BulkRefreshMetricsResponse {
  refreshed: number
  skipped: number
  nextAllowedAt: string | null
}
export type Clip = Partial<ClipRemoteLink> & ClipCandidateEngagement & HookPresentationSettings & { id: string; workspaceId?: string | null; title: string; startSec: number; endSec: number; downloadedAt: string | null; deletedAt: string | null; editorRevision?: number; activeRender?: ClipActiveRenderSummary | null; caption?: string | null; hashtags?: string[]; platformCaptions?: PlatformCaptions | null; viralScore?: number | null; hookText?: string | null; hookBanner?: boolean; hookMotion?: import("./hook-motion").HookMotionPair; publications?: ClipPublicationSummary[] }
export type RecentClip = Partial<ClipRemoteLink> & ClipCandidateEngagement & HookPresentationSettings & { id: string; workspaceId?: string | null; title: string; startSec: number; endSec: number; createdAt: string; editorRevision?: number; activeRender?: ClipActiveRenderSummary | null; caption?: string | null; hashtags?: string[]; platformCaptions?: PlatformCaptions | null; viralScore?: number | null; hookText?: string | null; hookBanner?: boolean; hookMotion?: import("./hook-motion").HookMotionPair; publications?: ClipPublicationSummary[]; job: { id: string; url: string; aspectRatio: AspectRatio; workspaceId?: string | null } }

export function clipStreamUrl(clipId: string, editorRevision?: number): string {
  const revision = typeof editorRevision === "number" && editorRevision > 0 ? `?v=${editorRevision}` : ""
  return apiUrl(`/clips/${encodeURIComponent(clipId)}/stream${revision}`)
}

export function resolveClipWorkspaceId(clip: { workspaceId?: string | null; job?: { workspaceId?: string | null } }): string | null {
  return clip.workspaceId !== undefined ? clip.workspaceId : (clip.job?.workspaceId ?? null)
}
export interface PaginatedClipsResponse {
  items: RecentClip[]
  total: number
  page: number
  limit: number
  totalPages: number
}
export type JobSnapshot = SourceSettings & WorkspaceEngagementSettings & { id: string; url: string; workspaceId?: string | null; clipGoal?: ClipGoal; liveStreamId?: string | null; runSeq?: number; mode: string; reframe: Reframe; freeCrop?: FreeCrop | null; captions: boolean; hookBanner?: boolean; hookMotion?: import("./hook-motion").HookMotionPair; normalizeAudio?: boolean; twoSpeakers: boolean; facecam: boolean; aspectRatio: AspectRatio; maxSourceSec: MaxSourceSec; clipCount?: number; targetDurationSec?: number; ranges?: { start: number; end: number; title?: string; reason?: string; hookText?: string; primarySegments?: MediaCutSegment[]; splitTimeline?: SplitScreenSegment[]; panelImages?: ThreePanelImages; splitParts?: SplitPart[] | null }[] | null; description: string | null; captionLanguage?: CaptionLanguage; transcriptSource?: TranscriptSource; captionStyle?: CaptionStyle | null; customHashtags?: string[]; watermark?: JobWatermarkValue; sourceWatermark?: SourceWatermarkConfig | null; outro?: JobOutro | null; status: JobStatus; stage: Job["stage"]; progress: number; message: string | null; error: string | null; pendingClipsCount?: number; clips: Clip[] }
export type UserRole = "admin" | "member" | "demo"
export type DemoContentType = "gaming" | "podcast" | "sport" | "comedy" | "education" | "other"
export const DEMO_CONTENT_TYPES: readonly DemoContentType[] = ["gaming", "podcast", "sport", "comedy", "education", "other"]
export type LockedDemoFeature = "publish" | "social" | "live_chat_stt" | "batch_schedule"
export type FeedbackCategory = "general" | "clip_quality" | "speed" | "feature_request" | "bug"
export const FEEDBACK_CATEGORIES: readonly FeedbackCategory[] = ["general", "clip_quality", "speed", "feature_request", "bug"]
export type FeedbackSource = "menu" | "post_generate" | "job_details"
export const FEEDBACK_SOURCES: readonly FeedbackSource[] = ["menu", "post_generate", "job_details"]
export const FEEDBACK_COMMENT_MAX = 1000
export interface CreateFeedbackRequest {
  rating: number
  category?: FeedbackCategory
  comment?: string
  jobId?: string
  source?: FeedbackSource
  pagePath?: string
}
export interface FeedbackItemResponse {
  id: string
  rating: number
  category: FeedbackCategory
  comment: string | null
  jobId: string | null
  source: FeedbackSource
  pagePath: string | null
  createdAt: string
}
export interface MyFeedbackResponse {
  items: FeedbackItemResponse[]
}
export interface AdminFeedbackRow extends FeedbackItemResponse {
  user: {
    id: string
    email: string
    name: string | null
    role: UserRole
    avatarUrl: string | null
  }
}
export interface AdminFeedbackResponse {
  items: AdminFeedbackRow[]
  total: number
  page: number
  limit: number
  summary: {
    total: number
    averageRating: number | null
    distribution: Record<1 | 2 | 3 | 4 | 5, number>
  }
}
export type User = { id: string; email: string; name: string | null; role?: UserRole; authProvider?: string; avatarUrl?: string | null }
export interface DemoQuotaSummary {
  clipsUsed: number
  clipsLimit: number
  jobsUsed: number
  jobsLimit: number
  activeJobs: number
  maxActiveJobs: number
  previewsUsed: number
  previewsLimit: number
  maxSourceSec: number
  maxTargetDurationSec: number
  maxWatermarks: number
  maxOutros: number
  allowedTranscriptSources: readonly TranscriptSource[]
  lockedFeatures: readonly ("publish" | "social" | "live_chat_stt")[]
}
export interface MeResponse {
  user: User
  demoQuota: DemoQuotaSummary | null
}
export interface AuthConfigResponse {
  registrationOpen: boolean
  googleAuthEnabled: boolean
  defaultRole: "demo" | "member"
}
export interface AdminOverviewResponse {
  kpis: {
    totalUsers: number
    demoUsers: number
    memberUsers: number
    adminUsers: number
    signupsToday: number
    signupsLast7d: number
    googleSignups: number
    emailSignups: number
    activeDemoUsers7d: number
    totalPreviews: number
    totalJobs: number
    totalClips: number
    totalDownloads: number
    totalFeedback: number
    averageRating: number | null
  }
  dailyDemoCap: { used: number; limit: number }
  funnel: {
    registered: number
    previewed: number
    generatedJob: number
    downloadedClip: number
    clickedLockedFeature: number
  }
  sources: { source: string; count: number }[]
  contentTypes: { contentType: string; count: number }[]
  lockedFeatures: { feature: string; count: number }[]
}
export interface AdminUserRow {
  id: string
  email: string
  name: string | null
  role: UserRole
  authProvider: string
  avatarUrl: string | null
  signupSource: string | null
  utmSource: string | null
  utmCampaign: string | null
  contentType: string | null
  lastSeenAt: string | null
  createdAt: string
  usage: {
    jobs: number
    clips: number
    previews: number
    downloads: number
    lockedClicks: number
  }
}
export interface AdminUsersResponse {
  items: AdminUserRow[]
  total: number
  page: number
  limit: number
}

export type JobOutro = { outroId: string; filePath: string | null; durationSec: number }
export type JobWatermark = { watermarkId: string; x: number; y: number; scale: number; opacity: number; filePath: string | null; mimeType?: string; chromaKey?: WatermarkChromaKey | null }

export type ApiError = Error & { status: number; serverMessage?: string; body?: unknown; code?: string }

function requestTarget(path: string): { url: string; headers: Record<string, string> } {
  const remote = publishApiUrl(path)
  if (remote === "") {
    const message = publishSetupMessage("url")
    const error = new Error(message) as ApiError
    error.status = 0
    error.serverMessage = message
    throw error
  }
  if (remote) {
    const headers = publishAuthHeaders()
    if (!headers.authorization) {
      const message = publishSetupMessage("session")
      const error = new Error(message) as ApiError
      error.status = 401
      error.serverMessage = message
      throw error
    }
    return { url: remote, headers }
  }
  return { url: apiUrl(path), headers: {} }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const target = requestTarget(path)
  const response = await fetch(target.url, { ...init, headers: { "content-type": "application/json", ...target.headers, ...init?.headers } })
  return readApiResponse<T>(response)
}

async function readApiResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let serverMessage: string | undefined
    let body: unknown
    try {
      const payload = (await response.json()) as { message?: string | string[] }
      body = payload
      if (typeof payload?.message === "string" && payload.message.trim()) {
        serverMessage = payload.message.trim()
      } else if (Array.isArray(payload?.message) && payload.message.length > 0) {
        serverMessage = payload.message.join(". ")
      }
    } catch {
      // Non-JSON error body
    }
    const error = new Error(serverMessage || response.statusText || "Request failed") as ApiError
    error.status = response.status
    error.serverMessage = serverMessage
    error.body = body
    throw error
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

export function linkedRemoteClipId(clip: Partial<ClipRemoteLink>): string | null {
  const base = cachedPublishApiBase()
  return isDesktopBuild() && base && base === normalizePublishApiBase(clip.remoteApiBaseUrl ?? "")
    ? clip.remoteClipId || null
    : null
}

export function saveClipRemoteLink(localClipId: string, link: ClipRemoteLink) {
  return api<ClipRemoteLink & { id: string }>(`/clips/${encodeURIComponent(localClipId)}/remote-link`, {
    method: "PATCH",
    body: JSON.stringify(link),
  })
}

export async function importDesktopClipToRemote(
  clip: Pick<RecentClip, "id" | "title" | "caption" | "hashtags" | "platformCaptions"> & { job?: { aspectRatio?: AspectRatio } },
  { onProgress }: { onProgress?: (percent: number) => void } = {},
): Promise<ClipImportResponse> {
  const target = requestTarget("/clips/import/init")
  const remoteApiBaseUrl = cachedPublishApiBase()
  const local = await fetch(apiUrl(`/clips/${encodeURIComponent(clip.id)}/stream`))
  if (!local.ok) await readApiResponse(local)
  const tooLarge = () => Object.assign(new Error("The video exceeds 250 MiB."), { status: 413, code: "clip_too_large" })
  if (Number(local.headers.get("content-length")) > CLIP_IMPORT_MAX_BYTES) {
    void local.body?.cancel().catch(() => undefined)
    throw tooLarge()
  }
  const blob = await local.blob()
  if (blob.size > CLIP_IMPORT_MAX_BYTES) throw tooLarge()
  if (blob.size === 0) throw new Error("The local clip is empty.")

  const chunkCount = Math.ceil(blob.size / CLIP_IMPORT_CHUNK_BYTES)
  const response = await fetch(target.url, {
    method: "POST",
    headers: { ...target.headers, "content-type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({
      totalSize: blob.size,
      chunkCount,
      title: clip.title,
      aspectRatio: clip.job?.aspectRatio ?? "9:16",
      caption: clip.caption,
      hashtags: clip.hashtags,
      platformCaptions: clip.platformCaptions,
    }),
  })
  const { uploadId, chunkSize } = await readApiResponse<ClipImportInitResponse>(response)
  if (chunkSize !== CLIP_IMPORT_CHUNK_BYTES || !uploadId) throw new Error("The web API returned an invalid upload session.")
  const sessionUrl = `${target.url.slice(0, -"/init".length)}/${encodeURIComponent(uploadId)}`
  for (let index = 0; index < chunkCount; index++) {
    const body = new FormData()
    body.append("file", blob.slice(index * chunkSize, (index + 1) * chunkSize), "chunk.part")
    await uploadDesktopClipChunk(`${sessionUrl}/chunks/${index}`, target.headers, body)
    onProgress?.(Math.round(((index + 1) / chunkCount) * 95))
  }
  const complete = await fetch(`${sessionUrl}/complete`, {
    method: "POST", headers: target.headers, credentials: "same-origin",
  })
  const imported = await readApiResponse<ClipImportResponse>(complete)
  onProgress?.(100)
  await saveClipRemoteLink(clip.id, { remoteClipId: imported.clipId, remoteApiBaseUrl }).catch(() => undefined)
  return imported
}

async function uploadDesktopClipChunk(url: string, headers: Record<string, string>, body: FormData) {
  const backoffMs = [500, 1500]
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { method: "POST", body, headers, credentials: "same-origin" })
      return await readApiResponse<ClipImportChunkResponse>(response)
    } catch (error) {
      const status = (error as Partial<ApiError> | null)?.status
      const retryable = error instanceof TypeError || status === 408 || status === 429 || (status !== undefined && status >= 500)
      if (!retryable || attempt >= backoffMs.length) throw error
      await new Promise((resolve) => setTimeout(resolve, backoffMs[attempt]))
    }
  }
}

export function trackUserEvent(
  event: "locked_feature_clicked" | "desktop_cta_clicked",
  opts?: { feature?: LockedDemoFeature; source?: string },
): void {
  if (isDesktopBuild()) return
  if (typeof window !== "undefined") {
    const umami = (window as Window & { umami?: { track?: (name: string, data?: Record<string, unknown>) => void } }).umami
    try {
      umami?.track?.(event, opts)
    } catch {
      // Ignore analytics errors
    }
  }
  void fetch(apiUrl("/events"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event, ...opts }),
    credentials: "same-origin",
    keepalive: true,
  }).catch(() => undefined)
}

export async function uploadClipCover(clipId: string, blob: Blob): Promise<ClipCoverUploadResponse> {
  // The shared api() helper forces JSON content-type; FormData must set its own boundary.
  const body = new FormData()
  body.append("file", blob, "cover.jpg")
  const target = requestTarget(`/clips/${encodeURIComponent(clipId)}/cover`)
  const response = await fetch(target.url, {
    method: "POST",
    body,
    headers: target.headers,
    credentials: "same-origin",
  })
  return readApiResponse<ClipCoverUploadResponse>(response)
}

export const publicationSummariesKey = ["publications", "summaries"] as const

export function fetchPublicationSummaries(clipIds: string[], signal?: AbortSignal): Promise<Record<string, ClipPublicationSummary[]>> {
  return api("/publications/summaries", {
    method: "POST",
    body: JSON.stringify({ clipIds }),
    signal,
  })
}

export function refreshBulkPublicationMetrics(clipIds?: string[]) {
  return api<BulkRefreshMetricsResponse>("/publications/refresh-metrics", {
    method: "POST",
    body: JSON.stringify(clipIds ? { clipIds } : {}),
  })
}

export function submitFeedback(payload: CreateFeedbackRequest) {
  return api<FeedbackItemResponse>("/feedback", {
    method: "POST",
    body: JSON.stringify(payload),
  })
}

export function listMyFeedback() {
  return api<MyFeedbackResponse>("/feedback/me")
}

export function safeRedirectTarget(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return undefined
  return value
}

export type PreviewResponse = JobPreview
export const fetchSourceInfo = (url: string, live = false, signal?: AbortSignal) =>
  api<SourceChannelInfo>(`/jobs/source-info?url=${encodeURIComponent(url)}${live ? "&live=1" : ""}`, { signal })
export const listMedia = () => api<MediaAssetResponse[]>("/media")
export const workspacesKey = ["workspaces"] as const

export const fetchWorkspaces = () => api<WorkspaceResponse[]>("/workspaces")

export const createWorkspace = (payload: CreateWorkspacePayload) =>
  api<WorkspaceResponse>("/workspaces", {
    method: "POST",
    body: JSON.stringify(payload),
  })

export const updateWorkspace = (id: string, payload: UpdateWorkspacePayload) =>
  api<WorkspaceResponse>(`/workspaces/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  })

export const deleteWorkspace = (id: string) =>
  api<void>(`/workspaces/${encodeURIComponent(id)}`, {
    method: "DELETE",
  })

export const assignSocialAccountWorkspace = (accountId: string, workspaceId: string | null) =>
  api<SocialAccountResponse>(`/social/accounts/${encodeURIComponent(accountId)}/workspace`, {
    method: "PATCH",
    body: JSON.stringify({ workspaceId }),
  })

export const setJobWorkspace = (jobId: string, workspaceId: string | null) =>
  api<JobSnapshot>(`/jobs/${encodeURIComponent(jobId)}/workspace`, {
    method: "PATCH",
    body: JSON.stringify({ workspaceId }),
  })

export const bulkMoveClipsWorkspace = (clipIds: string[], workspaceId: string | null) =>
  api<BulkMoveClipsWorkspaceResponse>("/clips/bulk-workspace", {
    method: "PATCH",
    body: JSON.stringify({ clipIds, workspaceId }),
  })

export const bulkDeleteClips = (clipIds: string[]) =>
  api<BulkDeleteClipsResponse>("/clips/bulk-delete", {
    method: "POST",
    body: JSON.stringify({ clipIds }),
  })

export const bulkDeleteJobs = (jobIds: string[]) =>
  api<BulkDeleteJobsResponse>("/jobs/bulk-delete", {
    method: "POST",
    body: JSON.stringify({ jobIds }),
  })

export const mergeClips = (body: MergeClipsRequest) =>
  api<MergeClipsStartResponse>("/clips/merge", {
    method: "POST",
    body: JSON.stringify(body),
  })

export const getMergeClipsStatus = (mergeId: string, signal?: AbortSignal) =>
  api<MergeClipsStatusResponse>(`/clips/merge/${encodeURIComponent(mergeId)}`, { signal })
export const deleteMedia = (id:string) => api<void>(`/media/${encodeURIComponent(id)}`, {method:"DELETE"})
export const mediaFileUrl = (id:string) => apiUrl(`/media/${encodeURIComponent(id)}/file`)
export const getImageGenSettings = () => api<ImageGenSettings>("/media/image-settings")
export const updateImageGenSettings = (patch: ImageGenSettingsPatch) =>
  api<ImageGenSettings>("/media/image-settings", { method: "PATCH", body: JSON.stringify(patch) })

export async function searchWebImages(payload: {
  query: string
  orientation?: WebImageOrientation
  source?: WebImageSearchSource
  limit?: number
}): Promise<WebImageSearchResponse> {
  const path = "/media/search-images"
  const request = { method: "POST", body: JSON.stringify(payload) }
  if (isDesktopBuild() && payload.source !== "wikimedia") {
    const base = cachedPublishApiBase()
    const headers = publishAuthHeaders()
    if (base && headers.authorization) {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 22_000)
      try {
        const response = await fetch(`${base}/api${path}`, {
          ...request,
          headers: { "content-type": "application/json", ...headers },
          credentials: "omit",
          redirect: "error",
          signal: controller.signal,
        })
        const result = await readApiResponse<WebImageSearchResponse>(response)
        if (Array.isArray(result.results) && result.results.length > 0) return result
      } catch {
        // A linked Web API can be unavailable while Wikimedia is reachable.
      } finally {
        clearTimeout(timeout)
      }
    }
  }
  return api<WebImageSearchResponse>(path, request)
}
export const importWebImage = (payload: {
  url: string
  fallbackUrl?: string
  name?: string
}) =>
  api<MediaAssetResponse>("/media/import-image", {
    method: "POST",
    body: JSON.stringify(payload),
  })
export async function uploadMedia(file:File,onProgress?:(pct:number)=>void):Promise<MediaAssetResponse> {
  if(file.size>MEDIA_UPLOAD_MAX_BYTES) throw new Error("100 MB")
  const body=new FormData(); body.append("file",file)
  return new Promise((resolve,reject)=>{
    const xhr=new XMLHttpRequest(); xhr.open("POST", apiUrl("/media")); xhr.responseType="json"
    xhr.upload.onprogress=e=>{if(e.lengthComputable) onProgress?.(Math.round(e.loaded/e.total*100))}
    xhr.onerror=()=>reject(new Error("Upload failed")); xhr.onload=()=>xhr.status>=200&&xhr.status<300&&xhr.response?.id?resolve(xhr.response):reject(new Error(xhr.response?.error || xhr.statusText)); xhr.send(body)
  })
}
