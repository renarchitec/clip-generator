export type DesktopVideoEncoder = "h264_videotoolbox" | "libx264"

export type DesktopSettingsView = {
  nineRouterUrl: string
  nineRouterModel: string
  hasNineRouterApiKey: boolean
  nineRouterApiKeyHint: string | null
  geminiModel: string
  hasGeminiApiKey: boolean
  geminiApiKeyHint: string | null
  openaiModel: string
  imageGenModel: string | null
  hasOpenaiApiKey: boolean
  openaiApiKeyHint: string | null
  sttBaseUrl: string
  sttModel: string
  hasSttApiKey: boolean
  sttApiKeyHint: string | null
  videoEncoder: DesktopVideoEncoder
  publishApiBaseUrl: string
  hasYtdlpCookies: boolean
  encryptionAvailable: boolean
  clipsDir: string
}

export type DesktopSettingsPatch = {
  nineRouterUrl?: string
  nineRouterApiKey?: string
  clearNineRouterApiKey?: boolean
  nineRouterModel?: string
  geminiApiKey?: string
  clearGeminiApiKey?: boolean
  geminiModel?: string
  openaiApiKey?: string
  clearOpenaiApiKey?: boolean
  openaiModel?: string
  imageGenModel?: string
  sttBaseUrl?: string
  sttModel?: string
  sttApiKey?: string
  clearSttApiKey?: boolean
  videoEncoder?: DesktopVideoEncoder
  publishApiBaseUrl?: string
  ytdlpCookies?: string
  clearYtdlpCookies?: boolean
}

export type DesktopLlmTestResult = {
  ok: boolean
  configured: boolean
  provider?: string | null
  model?: string | null
  baseUrl?: string | null
  error?: string | null
}

export type DesktopRuntime = {
  mode: string
  isDesktop: boolean
  publishEnabled: boolean
  clipsDir?: string
  dataDir?: string
  platform?: string
}

export type DesktopTool = "ffmpeg" | "yt-dlp"
export type DesktopToolSource = "managed" | "system" | "env"
export type DesktopToolState = {
  detected: boolean
  source?: DesktopToolSource | null
  version?: string | null
  downloading?: boolean
  progress?: number | null
  error?: string | null
}
export type DesktopToolsStatus = Record<DesktopTool, DesktopToolState>

export const desktopTools = ["ffmpeg", "yt-dlp"] as const satisfies readonly DesktopTool[]
export const desktopToolDownloadKey = ["desktop", "tools", "download"] as const
export type DesktopToolDownloadInput = { tool: DesktopTool; force: boolean }

export function hasDesktopToolDownload(status?: DesktopToolsStatus): boolean {
  return desktopTools.some((tool) => status?.[tool]?.downloading === true)
}

export type DesktopUpdateInfo = {
  available: boolean
  currentVersion: string
  version?: string | null
  body?: string | null
  date?: string | null
  error?: string | null
}

export const desktopUpdateInstallKey = ["desktop", "update", "install"] as const

export const desktopUpdateQuery = {
  queryKey: ["desktop", "update"] as const,
  queryFn: checkForDesktopUpdate,
  staleTime: 60 * 60 * 1000,
  retry: false as const,
}

type NativeResult = void | { ok: boolean; error?: string | null }
type DesktopBridge = {
  isDesktop?: boolean
  apiBaseUrl?: string
  clipsDir?: string
  platform?: string
  appVersion?: string
  openExternalUrl?: (url: string) => Promise<NativeResult>
  revealPath?: (path: string) => Promise<NativeResult>
  openFolder?: (path: string) => Promise<NativeResult>
  openClipsFolder?: () => Promise<NativeResult>
  revealInFinder?: (path: string) => Promise<NativeResult>
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: { invoke?: <T>(command: string, args?: Record<string, unknown>) => Promise<T> }
    __DARTCLIP_DESKTOP__?: DesktopBridge
    dartclipDesktop?: DesktopBridge
  }
}

const bridge = () => typeof window === "undefined" ? undefined : window.__DARTCLIP_DESKTOP__ ?? window.dartclipDesktop

export function getDesktopAppVersion(): string | null {
  return bridge()?.appVersion ?? null
}

export function isDesktopBuild(): boolean {
  return import.meta.env?.VITE_DESKTOP === "1" || (typeof window !== "undefined" && Boolean(bridge() || window.__TAURI_INTERNALS__))
}

const PUBLISH_BASE_KEY = "dartclip.publishApiBase"
const PUBLISH_SESSION_KEY = "dartclip.publishSession"
const publishSessionListeners = new Set<() => void>()
let publishSessionRevision = 0

function storageGet(key: string): string {
  try { return localStorage.getItem(key) ?? "" } catch { return "" }
}

function storageSet(key: string, value: string) {
  try {
    if (value) localStorage.setItem(key, value)
    else localStorage.removeItem(key)
  } catch { /* Storage can be disabled. */ }
}

export function normalizePublishApiBase(url: string): string {
  let base = url.trim().replace(/\/+$/, "")
  while (base.endsWith("/api") && !base.endsWith("://api")) {
    base = base.slice(0, -4).replace(/\/+$/, "")
  }
  return base
}

export function cachePublishApiBase(url: string) {
  storageSet(PUBLISH_BASE_KEY, normalizePublishApiBase(url))
}

export function cachedPublishApiBase(): string {
  return storageGet(PUBLISH_BASE_KEY)
}

export function setPublishSession(token: string) {
  const next = token.trim()
  if (getPublishSession() === next) return
  storageSet(PUBLISH_SESSION_KEY, next)
  publishSessionRevision++
  publishSessionListeners.forEach((listener) => listener())
}

export function getPublishSession(): string {
  return storageGet(PUBLISH_SESSION_KEY)
}

export function getPublishSessionRevision(): number {
  return publishSessionRevision
}

export function subscribePublishSession(listener: () => void) {
  publishSessionListeners.add(listener)
  return () => { publishSessionListeners.delete(listener) }
}

export function clearPublishSession() {
  setPublishSession("")
}

export function publishAuthHeaders(): Record<string, string> {
  const token = getPublishSession()
  return token ? { authorization: `Bearer ${token}` } : {}
}

export function publishSetupMessage(kind: "url" | "session"): string {
  const indonesian = storageGet("clipper_language") === "id"
  if (kind === "url") {
    return indonesian
      ? "Isi alamat API web di Pengaturan desktop."
      : "Add the web API address in Desktop settings."
  }
  return indonesian
    ? "Masuk ke API web di Pengaturan desktop."
    : "Sign in to the web API in Desktop settings."
}

function isRemotePublishPath(path: string): boolean {
  const normalized = path.startsWith("/api/") ? path.slice(4) : path.startsWith("/") ? path : `/${path}`
  return /^\/(?:social(?:\/|$)|publications(?:\/|$)|clips\/import(?:\/|$)|clips\/[^/]+\/(?:publish|cover|publications)(?:\/|$)|jobs\/[^/]+\/schedule-publish$)/.test(normalized)
}

/** Full remote URL for a publish path, "" when the address is missing, null when the path stays local. */
export function publishApiUrl(path: string): string | null {
  if (!isDesktopBuild() || !isRemotePublishPath(path)) return null
  const base = cachedPublishApiBase()
  if (!base) return ""
  const normalized = path === "/api" || path.startsWith("/api/") ? path : `/api${path.startsWith("/") ? path : `/${path}`}`
  return `${base}${normalized}`
}

export function apiUrl(path: string): string {
  if (!path || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(path)) return path
  const normalized = path === "/api" || path.startsWith("/api/") ? path : `/api${path.startsWith("/") ? path : `/${path}`}`
  if (!isDesktopBuild()) return normalized
  const base = (bridge()?.apiBaseUrl || import.meta.env?.VITE_API_BASE_URL || "").trim().replace(/\/+$/, "").replace(/\/api$/, "")
  return `${base}${normalized}`
}

async function systemRequest<T>(path: string, method = "GET", payload?: unknown): Promise<T> {
  const response = await fetch(apiUrl(`/system/${path}`), {
    method,
    ...(payload === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }),
  })
  if (!response.ok) throw new Error(`Request failed (${response.status})`)
  return response.status === 204 ? undefined as T : response.json() as Promise<T>
}

export const getDesktopRuntime = () => systemRequest<DesktopRuntime>("runtime")
export const getDesktopSettings = () => systemRequest<DesktopSettingsView>("desktop-settings")
export const saveDesktopSettings = (patch: DesktopSettingsPatch) => systemRequest<DesktopSettingsView>("desktop-settings", "PATCH", patch)
export const testDesktopLlm = () => systemRequest<DesktopLlmTestResult>("llm-test", "POST")
export const getDesktopTools = (): Promise<DesktopToolsStatus> => systemRequest<DesktopToolsStatus>("tools")
export const downloadDesktopTool = (tool: DesktopTool, options?: { force?: boolean }) =>
  systemRequest<void>(`tools/${tool}/download${options?.force ? "?force=1" : ""}`, "POST")

export const desktopToolsQuery = {
  queryKey: ["desktop", "tools"] as const,
  queryFn: getDesktopTools,
  refetchInterval: (query: { state: { data?: DesktopToolsStatus } }): number | false =>
    hasDesktopToolDownload(query.state.data) ? 1500 : false,
}

export async function trackDesktopToolDownload(
  { tool, force }: DesktopToolDownloadInput,
  refreshStatus: () => Promise<unknown>,
): Promise<void> {
  // The POST waits for installation; check once after it starts to pick up server-side progress.
  const request = downloadDesktopTool(tool, { force })
  const check = setTimeout(() => void refreshStatus(), 400)
  try {
    await request
  } finally {
    clearTimeout(check)
    await refreshStatus()
  }
}

function assertNativeResult(result: NativeResult) {
  if (result?.ok === false) throw new Error(result.error || "Native action failed")
}

function tauriInvoke() {
  const runtime = typeof window === "undefined" ? undefined : window.__TAURI_INTERNALS__
  return runtime?.invoke?.bind(runtime)
}

function invoke<T = NativeResult>(command: string, args?: Record<string, unknown>) {
  const nativeInvoke = tauriInvoke()
  if (!nativeInvoke) throw new Error("Native action unavailable")
  return args === undefined ? nativeInvoke<T>(command) : nativeInvoke<T>(command, args)
}

export async function checkForDesktopUpdate(): Promise<DesktopUpdateInfo> {
  const nativeInvoke = tauriInvoke()
  if (nativeInvoke) return nativeInvoke<DesktopUpdateInfo>("check_for_update")
  return {
    available: false,
    currentVersion: getDesktopAppVersion() ?? "0.1.0",
    version: null,
    body: null,
    date: null,
    error: null,
  }
}

export async function installDesktopUpdate(): Promise<void> {
  assertNativeResult(await invoke<{ ok: boolean; error?: string | null }>("install_update"))
}

export async function startSocialConnect(platform: string, workspaceId?: string | null): Promise<void> {
  const path = `/social/${platform}/connect`
  const remote = publishApiUrl(path)
  if (remote === null) {
    const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""
    window.location.assign(apiUrl(`${path}${query}`))
    return
  }
  if (!remote) throw new Error(publishSetupMessage("url"))
  const headers = publishAuthHeaders()
  if (!headers.authorization) throw new Error(publishSetupMessage("session"))
  const response = await fetch(remote, { headers: { ...headers, accept: "application/json" } })
  const body = await response.json().catch(() => null) as { url?: string; message?: string | string[] } | null
  if (!response.ok || !body?.url) {
    const message = Array.isArray(body?.message) ? body.message.join(". ") : body?.message
    throw new Error(message || "Connect failed")
  }
  await openExternalUrl(body.url)
}

export async function openExternalUrl(url: string) {
  const target = new URL(url)
  if (target.protocol !== "https:" && target.protocol !== "http:") throw new Error("Invalid external URL")
  const native = bridge()
  if (native?.openExternalUrl) assertNativeResult(await native.openExternalUrl(target.href))
  else if (isDesktopBuild()) assertNativeResult(await invoke("open_external_url", { url: target.href }))
  else window.open(target.href, "_blank", "noopener,noreferrer")
}

export async function revealClipInFinder(clipId: string) {
  const { path } = await systemRequest<{ path: string }>(`clips/${encodeURIComponent(clipId)}/local-path`)
  if (!path) throw new Error("Clip path unavailable")
  const native = bridge()
  if (native?.revealPath) assertNativeResult(await native.revealPath(path))
  else if (native?.revealInFinder) assertNativeResult(await native.revealInFinder(path))
  else assertNativeResult(await invoke("reveal_in_finder", { path }))
}

export async function openDesktopFolder(path: string) {
  const native = bridge()
  if (native?.openFolder) assertNativeResult(await native.openFolder(path))
  else if (native?.openClipsFolder) assertNativeResult(await native.openClipsFolder())
  else assertNativeResult(await invoke("open_folder", { path }))
}

export function desktopPlatform(): string {
  return bridge()?.platform ?? (typeof navigator === "undefined" ? "" : navigator.platform)
}
