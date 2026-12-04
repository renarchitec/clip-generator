import { useForm } from "@tanstack/react-form"
import { useIsMutating, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  Download,
  FolderOpen,
  Globe,
  Image,
  KeyRound,
  LoaderCircle,
  Mic,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  TriangleAlert,
} from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { ImageGenModelFields, getImageGenStatus } from "@/components/image-gen-settings"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { publicationSummariesKey } from "@/lib/api"
import {
  desktopPlatform,
  desktopToolDownloadKey,
  desktopTools,
  desktopToolsQuery,
  desktopUpdateInstallKey,
  desktopUpdateQuery,
  cachePublishApiBase,
  cachedPublishApiBase,
  clearPublishSession,
  getDesktopAppVersion,
  getDesktopSettings,
  getPublishSession,
  hasDesktopToolDownload,
  installDesktopUpdate,
  normalizePublishApiBase,
  openDesktopFolder,
  saveDesktopSettings,
  setPublishSession,
  testDesktopLlm,
  trackDesktopToolDownload,
  type DesktopLlmTestResult,
  type DesktopToolDownloadInput,
  type DesktopSettingsPatch,
  type DesktopSettingsView,
  type DesktopVideoEncoder,
} from "@/lib/desktop"
import { useRuntime } from "@/lib/use-runtime"
import { useT } from "@/lib/i18n"

const desktopSettingsKey = ["desktop", "settings"] as const
const defaultSttBaseUrl = "https://api.groq.com/openai/v1"
const defaultSttModel = "whisper-large-v3-turbo"

type FormValues = {
  nineRouterUrl: string
  nineRouterApiKey: string
  nineRouterModel: string
  geminiApiKey: string
  geminiModel: string
  openaiApiKey: string
  openaiModel: string
  imageGenModel: string
  sttBaseUrl: string
  sttApiKey: string
  sttModel: string
  videoEncoder: DesktopVideoEncoder
}

function CookiesCard({ saved, onSave, busy }: { saved: boolean; onSave: (patch: DesktopSettingsPatch) => void; busy: boolean }) {
  const t = useT()
  const [text, setText] = useState("")
  return (
    <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <KeyRound aria-hidden="true" className="size-4 text-accent" />
          <h4 className="text-sm font-semibold">{t.desktop.cookiesHeading}</h4>
        </div>
        <Badge variant="outline" className="font-normal">{saved ? t.desktop.cookiesSaved : t.desktop.cookiesNone}</Badge>
      </div>
      <p className="mb-4 text-sm text-muted-foreground">{t.desktop.cookiesIntro}</p>
      <textarea
        aria-label={t.desktop.cookiesHeading}
        spellCheck={false}
        autoComplete="off"
        rows={5}
        placeholder={t.desktop.cookiesPlaceholder}
        value={text}
        onChange={(event) => setText(event.target.value)}
        className="w-full rounded-lg border border-input bg-transparent p-3 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          type="button"
          className="min-h-10"
          disabled={busy || !text.trim()}
          onClick={() => {
            onSave({ ytdlpCookies: text })
            setText("")
          }}
        >
          {t.desktop.cookiesSave}
        </Button>
        {saved && (
          <Button type="button" variant="outline" className="min-h-10" disabled={busy} onClick={() => onSave({ clearYtdlpCookies: true })}>
            <Trash2 aria-hidden="true" className="size-3.5" />
            {t.desktop.cookiesClear}
          </Button>
        )}
      </div>
    </div>
  )
}

function PublishApiCard({ savedUrl, onSaved }: { savedUrl: string; onSaved: (next: DesktopSettingsView) => void }) {
  const t = useT()
  const client = useQueryClient()
  const [accountEmail, setAccountEmail] = useState<string | null>(null)
  const [busy, setBusy] = useState<"save" | "in" | "out" | null>(null)
  const form = useForm({
    defaultValues: { url: savedUrl, email: "", password: "" },
    onSubmit: async ({ value }) => {
      setBusy("save")
      try {
        const next = await persistPublishUrl(value.url, savedUrl)
        onSaved(next)
        toast.success(t.desktop.savedToast)
      } catch {
        toast.error(t.desktop.saveFailedToast)
      } finally {
        setBusy(null)
      }
    },
  })

  useEffect(() => {
    form.setFieldValue("url", savedUrl)
  }, [savedUrl, form])

  useEffect(() => {
    const base = normalizePublishApiBase(savedUrl)
    const token = getPublishSession()
    if (!base || !token) {
      setAccountEmail(null)
      return
    }
    const controller = new AbortController()
    void fetch(`${base}/api/auth/me`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: controller.signal,
    }).then(async (response) => {
      if (controller.signal.aborted || getPublishSession() !== token) return
      if (!response.ok) {
        clearPublishSession()
        client.removeQueries({ queryKey: publicationSummariesKey })
        setAccountEmail(null)
        return
      }
      const body = await response.json() as { user?: { email?: string } }
      setAccountEmail(body.user?.email ?? null)
    }).catch(() => undefined)
    return () => controller.abort()
  }, [client, savedUrl])

  async function signIn() {
    setBusy("in")
    try {
      const next = await persistPublishUrl(form.getFieldValue("url"), savedUrl)
      const base = normalizePublishApiBase(next.publishApiBaseUrl || "")
      if (!base) throw new Error(t.desktop.publishSignInFailed)
      onSaved(next)
      const response = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "x-dartclip-desktop": "1" },
        body: JSON.stringify({ email: form.getFieldValue("email").trim(), password: form.getFieldValue("password") }),
      })
      const body = await response.json().catch(() => null) as { sessionToken?: string; message?: string | string[]; user?: { email?: string } } | null
      if (!response.ok || !body?.sessionToken) {
        const message = Array.isArray(body?.message) ? body.message.join(". ") : body?.message
        throw new Error(message || t.desktop.publishSignInFailed)
      }
      client.removeQueries({ queryKey: publicationSummariesKey })
      setPublishSession(body.sessionToken)
      void client.invalidateQueries({ queryKey: publicationSummariesKey })
      // Developer apps and connected accounts load with this same session; refresh them now.
      void client.invalidateQueries({ queryKey: ["social"] })
      const signedIn = body.user?.email ?? form.getFieldValue("email").trim()
      setAccountEmail(signedIn)
      form.setFieldValue("password", "")
      toast.success(t.desktop.publishSignedIn(signedIn))
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : t.desktop.publishSignInFailed)
    } finally {
      setBusy(null)
    }
  }

  async function signOut() {
    setBusy("out")
    const base = cachedPublishApiBase()
    const token = getPublishSession()
    clearPublishSession()
    setAccountEmail(null)
    client.removeQueries({ queryKey: ["social"] })
    client.removeQueries({ queryKey: publicationSummariesKey })
    if (base && token) {
      await fetch(`${base}/api/auth/logout`, { method: "POST", headers: { authorization: `Bearer ${token}` } }).catch(() => undefined)
    }
    setBusy(null)
  }

  return (
    <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
      <div className="mb-4 flex items-center gap-2">
        <Globe aria-hidden="true" className="size-4 text-accent" />
        <h4 className="text-sm font-semibold">{t.desktop.publishHeading}</h4>
      </div>
      <p className="mb-4 text-sm text-muted-foreground">{t.desktop.publishIntro}</p>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          void form.handleSubmit()
        }}
        className="space-y-4"
      >
        <form.Field name="url">
          {(field) => (
            <Field>
              <FieldLabel htmlFor="desktop-publish-api">{t.desktop.publishApiUrl}</FieldLabel>
              <Input
                id="desktop-publish-api"
                type="url"
                inputMode="url"
                autoComplete="url"
                spellCheck={false}
                className="h-10 font-mono text-xs"
                placeholder="https://clipper.rencraft.site"
                value={field.state.value}
                onChange={(event) => field.handleChange(event.target.value)}
                onBlur={field.handleBlur}
              />
              <FieldDescription>{t.desktop.publishApiHint}</FieldDescription>
            </Field>
          )}
        </form.Field>
        <Button type="submit" disabled={busy !== null} className="min-h-10">
          {busy === "save" ? t.desktop.publishSaving : t.desktop.publishSave}
        </Button>
        {accountEmail ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm">{t.desktop.publishSignedIn(accountEmail)}</p>
            <Button type="button" variant="outline" className="min-h-10" disabled={busy !== null} onClick={() => void signOut()}>
              {t.desktop.publishSignOut}
            </Button>
          </div>
        ) : (
          <FieldGroup className="gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <form.Field name="email">
                {(field) => (
                  <Field>
                    <FieldLabel htmlFor="desktop-publish-email">{t.email}</FieldLabel>
                    <Input
                      id="desktop-publish-email"
                      type="email"
                      autoComplete="username"
                      className="h-10"
                      value={field.state.value}
                      onChange={(event) => field.handleChange(event.target.value)}
                      onBlur={field.handleBlur}
                    />
                  </Field>
                )}
              </form.Field>
              <form.Field name="password">
                {(field) => (
                  <Field>
                    <FieldLabel htmlFor="desktop-publish-password">{t.password}</FieldLabel>
                    <Input
                      id="desktop-publish-password"
                      type="password"
                      autoComplete="current-password"
                      className="h-10"
                      value={field.state.value}
                      onChange={(event) => field.handleChange(event.target.value)}
                      onBlur={field.handleBlur}
                    />
                  </Field>
                )}
              </form.Field>
            </div>
            <Button type="button" variant="outline" className="min-h-10 w-full sm:w-auto" disabled={busy !== null} onClick={() => void signIn()}>
              {busy === "in" ? t.desktop.publishSigningIn : t.desktop.publishSignIn}
            </Button>
          </FieldGroup>
        )}
      </form>
    </div>
  )
}

async function persistPublishUrl(url: string, previousUrl: string): Promise<DesktopSettingsView> {
  const previous = normalizePublishApiBase(previousUrl)
  const next = await saveDesktopSettings({ publishApiBaseUrl: url.trim() })
  const saved = normalizePublishApiBase(next.publishApiBaseUrl || "")
  if (previous && previous !== saved) clearPublishSession()
  cachePublishApiBase(saved)
  return next
}

export function DesktopSettings() {
  const t = useT()
  const runtime = useRuntime()
  const isMac = /mac|darwin/i.test(runtime.platform ?? desktopPlatform())
  const client = useQueryClient()
  const [testResult, setTestResult] = useState<DesktopLlmTestResult | null>(null)
  const [clearFlags, setClearFlags] = useState({
    nineRouter: false,
    gemini: false,
    openai: false,
    stt: false,
  })

  const settingsQuery = useQuery({
    queryKey: desktopSettingsKey,
    queryFn: getDesktopSettings,
    refetchOnMount: false,
  })

  const saveMutation = useMutation({
    mutationFn: saveDesktopSettings,
    onSuccess: (next) => {
      client.setQueryData<DesktopSettingsView>(desktopSettingsKey, next)
      cachePublishApiBase(next.publishApiBaseUrl || "")
      void client.invalidateQueries({ queryKey: ["system", "runtime"] })
      setClearFlags({ nineRouter: false, gemini: false, openai: false, stt: false })
      setTestResult(null)
      void client.invalidateQueries({ queryKey: ["system", "llm-status"] })
      toast.success(t.desktop.savedToast)
    },
    onError: () => {
      toast.error(t.desktop.saveFailedToast)
    },
  })

  const testMutation = useMutation({
    mutationFn: testDesktopLlm,
    onSuccess: (result) => {
      setTestResult(result)
      void client.invalidateQueries({ queryKey: ["system", "llm-status"] })
    },
    onError: () => {
      setTestResult({
        ok: false,
        configured: false,
        error: t.desktop.testFailed,
      })
    },
  })

  const form = useForm({
    defaultValues: {
      nineRouterUrl: "",
      nineRouterApiKey: "",
      nineRouterModel: "",
      geminiApiKey: "",
      geminiModel: "gemini-2.5-flash",
      openaiApiKey: "",
      openaiModel: "gpt-4o-mini",
      imageGenModel: "",
      sttBaseUrl: defaultSttBaseUrl,
      sttApiKey: "",
      sttModel: defaultSttModel,
      videoEncoder: "libx264" as DesktopVideoEncoder,
    } as FormValues,
    onSubmit: async ({ value }) => {
      const patch: DesktopSettingsPatch = {
        nineRouterUrl: value.nineRouterUrl.trim(),
        nineRouterModel: value.nineRouterModel.trim(),
        geminiModel: value.geminiModel.trim(),
        openaiModel: value.openaiModel.trim(),
        imageGenModel: value.imageGenModel.trim(),
        sttBaseUrl: value.sttBaseUrl.trim(),
        sttModel: value.sttModel.trim(),
        videoEncoder: value.videoEncoder,
      }
      if (value.nineRouterApiKey.trim()) {
        patch.nineRouterApiKey = value.nineRouterApiKey.trim()
      } else if (clearFlags.nineRouter) {
        patch.clearNineRouterApiKey = true
      }
      if (value.geminiApiKey.trim()) {
        patch.geminiApiKey = value.geminiApiKey.trim()
      } else if (clearFlags.gemini) {
        patch.clearGeminiApiKey = true
      }
      if (value.openaiApiKey.trim()) {
        patch.openaiApiKey = value.openaiApiKey.trim()
      } else if (clearFlags.openai) {
        patch.clearOpenaiApiKey = true
      }
      if (value.sttApiKey.trim()) {
        patch.sttApiKey = value.sttApiKey.trim()
      } else if (clearFlags.stt) {
        patch.clearSttApiKey = true
      }
      try {
        await saveMutation.mutateAsync(patch)
      } catch {
        return // onError shows the failure; keep the unsaved form.
      }
      form.setFieldValue("nineRouterApiKey", "")
      form.setFieldValue("geminiApiKey", "")
      form.setFieldValue("openaiApiKey", "")
      form.setFieldValue("sttApiKey", "")
    },
  })

  useEffect(() => {
    const data = settingsQuery.data
    if (!data) return
    form.setFieldValue("nineRouterUrl", data.nineRouterUrl || "")
    form.setFieldValue("nineRouterModel", data.nineRouterModel || "")
    form.setFieldValue("geminiModel", data.geminiModel || "gemini-2.5-flash")
    form.setFieldValue("openaiModel", data.openaiModel || "gpt-4o-mini")
    form.setFieldValue("imageGenModel", data.imageGenModel || "")
    form.setFieldValue("sttBaseUrl", data.sttBaseUrl || defaultSttBaseUrl)
    form.setFieldValue("sttModel", data.sttModel || defaultSttModel)
    form.setFieldValue("sttApiKey", "")
    form.setFieldValue("videoEncoder", data.videoEncoder || "libx264")
    cachePublishApiBase(data.publishApiBaseUrl || "")
  }, [settingsQuery.data, form])

  const saved = settingsQuery.data
  const folderPath = runtime.dataDir ?? "~/DartClip"

  return (
    <section aria-labelledby="desktop-ai-heading" className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 id="desktop-ai-heading" className="font-display text-lg font-medium tracking-[-.02em]">
            {t.desktop.aiHeading}
          </h3>
          <p className="mt-1 text-sm text-muted-foreground">{t.desktop.aiIntro}</p>
        </div>
        {saved && (
          <Badge variant="secondary" className="gap-1.5 font-normal">
            <ShieldCheck aria-hidden="true" className="size-3.5 text-accent" />
            {saved.encryptionAvailable ? t.desktop.keychainEncrypted : t.desktop.localFileStorage}
          </Badge>
        )}
      </div>

      {settingsQuery.isPending ? (
        <div className="space-y-4 rounded-xl border border-border bg-card p-5">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-2/3" />
        </div>
      ) : settingsQuery.isError ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>{t.desktop.loadError}</span>
            <Button variant="outline" size="sm" onClick={() => void settingsQuery.refetch()}>
              {t.retry}
            </Button>
          </AlertDescription>
        </Alert>
      ) : (
        <div className="space-y-6">
        <PublishApiCard
          savedUrl={saved?.publishApiBaseUrl ?? ""}
          onSaved={(next) => {
            client.setQueryData<DesktopSettingsView>(desktopSettingsKey, next)
            void client.invalidateQueries({ queryKey: ["system", "runtime"] })
            void client.invalidateQueries({ queryKey: ["social"] })
          }}
        />
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            void form.handleSubmit()
          }}
          className="space-y-6"
        >
          {/* Primary provider: 9router / OpenAI-compatible */}
          <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sparkles aria-hidden="true" className="size-4 text-accent" />
                <h4 className="text-sm font-semibold">{t.desktop.primaryProvider}</h4>
              </div>
              <Badge variant="outline" className="font-mono text-[11px] font-normal">
                {t.desktop.primaryBadge}
              </Badge>
            </div>

            <FieldGroup className="gap-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <form.Field name="nineRouterUrl">
                  {(field) => (
                    <Field>
                      <FieldLabel htmlFor="desktop-9router-url">{t.desktop.baseUrl}</FieldLabel>
                      <Input
                        id="desktop-9router-url"
                        type="url"
                        
                        className="h-10 font-mono text-xs"
                        value={field.state.value}
                        onChange={(e) => field.handleChange(e.target.value)}
                      />
                    </Field>
                  )}
                </form.Field>
                <form.Field name="nineRouterModel">
                  {(field) => (
                    <Field>
                      <FieldLabel htmlFor="desktop-9router-model">{t.desktop.model}</FieldLabel>
                      <Input
                        id="desktop-9router-model"
                        
                        className="h-10 font-mono text-xs"
                        value={field.state.value}
                        onChange={(e) => field.handleChange(e.target.value)}
                      />
                    </Field>
                  )}
                </form.Field>
              </div>

              <form.Field name="nineRouterApiKey">
                {(field) => {
                  const hasSaved = Boolean(saved?.hasNineRouterApiKey && !clearFlags.nineRouter)
                  return (
                    <Field>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <FieldLabel htmlFor="desktop-9router-key">{t.desktop.apiKey}</FieldLabel>
                        {hasSaved && (
                          <div className="flex items-center gap-2">
                            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
                              <KeyRound aria-hidden="true" className="size-3 text-accent" />
                              {saved?.nineRouterApiKeyHint ?? t.desktop.keySaved}
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                setClearFlags((prev) => ({ ...prev, nineRouter: true }))
                                field.handleChange("")
                              }}
                              className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-destructive"
                            >
                              <Trash2 aria-hidden="true" className="size-3" />
                              {t.desktop.clearKey}
                            </button>
                          </div>
                        )}
                      </div>
                      <Input
                        id="desktop-9router-key"
                        type="password"
                        autoComplete="off"
                        placeholder={hasSaved ? t.desktop.keyReplacePlaceholder : t.desktop.keyPlaceholder}
                        className="h-10 font-mono text-xs"
                        value={field.state.value}
                        onChange={(e) => {
                          if (clearFlags.nineRouter) {
                            setClearFlags((prev) => ({ ...prev, nineRouter: false }))
                          }
                          field.handleChange(e.target.value)
                        }}
                      />
                      <FieldDescription className="text-xs">{t.desktop.primaryHint}</FieldDescription>
                    </Field>
                  )
                }}
              </form.Field>
            </FieldGroup>
          </div>

          {/* Fallback providers: Gemini + OpenAI */}
          <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
            <div className="mb-4">
              <h4 className="text-sm font-semibold">{t.desktop.fallbackHeading}</h4>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">{t.desktop.fallbackIntro}</p>
            </div>

            <div className="space-y-5">
              {/* Gemini */}
              <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_200px]">
                <form.Field name="geminiApiKey">
                  {(field) => {
                    const hasSaved = Boolean(saved?.hasGeminiApiKey && !clearFlags.gemini)
                    return (
                      <Field>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <FieldLabel htmlFor="desktop-gemini-key">{t.desktop.geminiKey}</FieldLabel>
                          {hasSaved && (
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-[11px] text-muted-foreground">
                                {saved?.geminiApiKeyHint ?? t.desktop.keySaved}
                              </span>
                              <button
                                type="button"
                                onClick={() => {
                                  setClearFlags((prev) => ({ ...prev, gemini: true }))
                                  field.handleChange("")
                                }}
                                className="text-xs text-muted-foreground transition-colors hover:text-destructive"
                              >
                                {t.desktop.clearKey}
                              </button>
                            </div>
                          )}
                        </div>
                        <Input
                          id="desktop-gemini-key"
                          type="password"
                          autoComplete="off"
                          placeholder={hasSaved ? t.desktop.keyReplacePlaceholder : "AIza…"}
                          className="h-10 font-mono text-xs"
                          value={field.state.value}
                          onChange={(e) => {
                            if (clearFlags.gemini) setClearFlags((prev) => ({ ...prev, gemini: false }))
                            field.handleChange(e.target.value)
                          }}
                        />
                      </Field>
                    )
                  }}
                </form.Field>

                <form.Field name="geminiModel">
                  {(field) => (
                    <Field>
                      <FieldLabel htmlFor="desktop-gemini-model">{t.desktop.geminiModel}</FieldLabel>
                      <Input
                        id="desktop-gemini-model"
                        placeholder="gemini-2.5-flash"
                        className="h-10 font-mono text-xs"
                        value={field.state.value}
                        onChange={(e) => field.handleChange(e.target.value)}
                      />
                    </Field>
                  )}
                </form.Field>
              </div>

              {/* OpenAI */}
              <div className="grid gap-4 border-t border-border pt-5 sm:grid-cols-[minmax(0,1fr)_200px]">
                <form.Field name="openaiApiKey">
                  {(field) => {
                    const hasSaved = Boolean(saved?.hasOpenaiApiKey && !clearFlags.openai)
                    return (
                      <Field>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <FieldLabel htmlFor="desktop-openai-key">{t.desktop.openaiKey}</FieldLabel>
                          {hasSaved && (
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-[11px] text-muted-foreground">
                                {saved?.openaiApiKeyHint ?? t.desktop.keySaved}
                              </span>
                              <button
                                type="button"
                                onClick={() => {
                                  setClearFlags((prev) => ({ ...prev, openai: true }))
                                  field.handleChange("")
                                }}
                                className="text-xs text-muted-foreground transition-colors hover:text-destructive"
                              >
                                {t.desktop.clearKey}
                              </button>
                            </div>
                          )}
                        </div>
                        <Input
                          id="desktop-openai-key"
                          type="password"
                          autoComplete="off"
                          placeholder={hasSaved ? t.desktop.keyReplacePlaceholder : "sk-…"}
                          className="h-10 font-mono text-xs"
                          value={field.state.value}
                          onChange={(e) => {
                            if (clearFlags.openai) setClearFlags((prev) => ({ ...prev, openai: false }))
                            field.handleChange(e.target.value)
                          }}
                        />
                      </Field>
                    )
                  }}
                </form.Field>

                <form.Field name="openaiModel">
                  {(field) => (
                    <Field>
                      <FieldLabel htmlFor="desktop-openai-model">{t.desktop.openaiModel}</FieldLabel>
                      <Input
                        id="desktop-openai-model"
                        placeholder="gpt-4o-mini"
                        className="h-10 font-mono text-xs"
                        value={field.state.value}
                        onChange={(e) => field.handleChange(e.target.value)}
                      />
                    </Field>
                  )}
                </form.Field>
              </div>
            </div>
          </div>

          <form.Field name="imageGenModel">
            {(field) => {
              const status = getImageGenStatus(field.state.value, saved?.imageGenModel, t.imageGenSettings)
              return (
                <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Image aria-hidden="true" className="size-4 text-accent" />
                      <h4 className="text-sm font-semibold">{t.imageGenSettings.heading}</h4>
                    </div>
                    <Badge variant={status.variant} className="font-normal">
                      {status.label}
                    </Badge>
                  </div>
                  <p className="mb-4 text-xs leading-5 text-muted-foreground">{t.imageGenSettings.introDesktop}</p>
                  <ImageGenModelFields
                    inputId="desktop-image-gen-model"
                    value={field.state.value}
                    disabled={saveMutation.isPending}
                    hint={t.imageGenSettings.hintDesktop}
                    showInlineReset
                    onBlur={field.handleBlur}
                    onChange={(next) => field.handleChange(next)}
                    onReset={() => field.handleChange("")}
                  />
                  {status.isDirty && (
                    <p className="mt-3 text-xs text-muted-foreground">{t.imageGenSettings.desktopSaveHint}</p>
                  )}
                </div>
              )
            }}
          </form.Field>

          <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
            <div className="mb-4">
              <div className="flex items-center gap-2">
                <Mic aria-hidden="true" className="size-4 text-accent" />
                <h4 className="text-sm font-semibold">{t.desktop.sttHeading}</h4>
              </div>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">{t.desktop.sttDescription}</p>
            </div>

            <FieldGroup className="gap-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <form.Field name="sttBaseUrl">
                  {(field) => (
                    <Field>
                      <FieldLabel htmlFor="desktop-stt-url">{t.desktop.sttBaseUrl}</FieldLabel>
                      <Input
                        id="desktop-stt-url"
                        type="url"
                        placeholder={defaultSttBaseUrl}
                        className="h-10 font-mono text-xs"
                        value={field.state.value}
                        onChange={(e) => field.handleChange(e.target.value)}
                      />
                    </Field>
                  )}
                </form.Field>

                <form.Field name="sttModel">
                  {(field) => (
                    <Field>
                      <FieldLabel htmlFor="desktop-stt-model">{t.desktop.sttModel}</FieldLabel>
                      <Input
                        id="desktop-stt-model"
                        placeholder={defaultSttModel}
                        className="h-10 font-mono text-xs"
                        value={field.state.value}
                        onChange={(e) => field.handleChange(e.target.value)}
                      />
                    </Field>
                  )}
                </form.Field>
              </div>

              <form.Field name="sttApiKey">
                {(field) => {
                  const hasSaved = Boolean(saved?.hasSttApiKey && !clearFlags.stt)
                  const savedHint = hasSaved ? saved?.sttApiKeyHint : null
                  return (
                    <Field>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <FieldLabel htmlFor="desktop-stt-key">{t.desktop.sttApiKey}</FieldLabel>
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="outline" className="gap-1 font-mono text-[11px] font-normal">
                            {hasSaved ? (
                              <>
                                <KeyRound aria-hidden="true" className="size-3 text-accent" />
                                {t.desktop.keySaved}{savedHint ? ` (${savedHint})` : ""}
                              </>
                            ) : t.desktop.sttFallbackBadge}
                          </Badge>
                          {hasSaved && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-destructive"
                              onClick={() => {
                                setClearFlags((prev) => ({ ...prev, stt: true }))
                                field.handleChange("")
                              }}
                            >
                              <Trash2 aria-hidden="true" className="size-3" />
                              {t.desktop.clearKey}
                            </Button>
                          )}
                        </div>
                      </div>
                      <Input
                        id="desktop-stt-key"
                        type="password"
                        autoComplete="off"
                        placeholder={savedHint ?? "gsk_..."}
                        className="h-10 font-mono text-xs"
                        value={field.state.value}
                        onChange={(e) => {
                          if (clearFlags.stt) setClearFlags((prev) => ({ ...prev, stt: false }))
                          field.handleChange(e.target.value)
                        }}
                      />
                      <FieldDescription className="text-xs">{t.desktop.sttFallbackHint}</FieldDescription>
                    </Field>
                  )
                }}
              </form.Field>
            </FieldGroup>
          </div>

          <CookiesCard saved={Boolean(saved?.hasYtdlpCookies)} busy={saveMutation.isPending} onSave={(patch) => saveMutation.mutate(patch)} />

          {/* Local encoding & storage */}
          <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
            <div className="mb-4 flex items-center gap-2">
              <Cpu aria-hidden="true" className="size-4 text-muted-foreground" />
              <h4 className="text-sm font-semibold">{t.desktop.localEngineHeading}</h4>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <form.Field name="videoEncoder">
                {(field) => (
                  <Field>
                    <FieldLabel htmlFor="desktop-video-encoder">{t.desktop.encoderLabel}</FieldLabel>
                    <Select
                      value={field.state.value}
                      onValueChange={(next) => field.handleChange(next as DesktopVideoEncoder)}
                    >
                      <SelectTrigger id="desktop-video-encoder" className="h-10 w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent position="popper">
                        {(isMac || field.state.value === "h264_videotoolbox") && <SelectItem value="h264_videotoolbox" disabled={!isMac}>{t.desktop.encoderVideoToolbox}</SelectItem>}
                        <SelectItem value="libx264">{t.desktop.encoderX264}</SelectItem>
                      </SelectContent>
                    </Select>
                    {isMac && <FieldDescription className="text-xs">{t.desktop.encoderHint}</FieldDescription>}
                  </Field>
                )}
              </form.Field>

              <Field>
                <FieldLabel>{t.desktop.storageFolder}</FieldLabel>
                <div className="flex min-h-10 items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-1.5">
                  <span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={folderPath}>
                    {folderPath}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-8 shrink-0 gap-1.5 px-2 text-xs"
                    onClick={() => void openDesktopFolder(folderPath).catch(() => toast.error(t.desktop.openFolderFailed))}
                  >
                    <FolderOpen aria-hidden="true" className="size-3.5" />
                    {t.desktop.openFolder}
                  </Button>
                </div>
                <FieldDescription className="text-xs">{t.desktop.storageHint}</FieldDescription>
              </Field>
            </div>
          </div>

          {testResult && (
            <Alert variant={testResult.ok ? "default" : "destructive"}>
              <AlertDescription className="flex items-start gap-2.5 text-sm">
                {testResult.ok ? (
                  <CheckCircle2 aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-accent" />
                ) : (
                  <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                )}
                <div className="min-w-0">
                  {testResult.ok ? (
                    <p>
                      {t.desktop.testPassed
                        .replace("{provider}", testResult.provider || "LLM")
                        .replace("{model}", testResult.model || "default")}
                    </p>
                  ) : (
                    <p className="break-words">{testResult.error || t.desktop.testFailed}</p>
                  )}
                </div>
              </AlertDescription>
            </Alert>
          )}

          <p id="desktop-test-settings-hint" className="text-xs text-muted-foreground">{t.desktop.testSavedSettings}</p>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 px-4"
              disabled={testMutation.isPending || saveMutation.isPending}
              aria-describedby="desktop-test-settings-hint"
              onClick={() => testMutation.mutate()}
            >
              {testMutation.isPending && <LoaderCircle aria-hidden="true" className="mr-2 size-4 animate-spin" />}
              {testMutation.isPending ? t.desktop.testingLlm : t.desktop.testLlm}
            </Button>
            <Button type="submit" className="min-h-11 min-w-36 px-5" disabled={saveMutation.isPending}>
              {saveMutation.isPending && <LoaderCircle aria-hidden="true" className="mr-2 size-4 animate-spin" />}
              {t.desktop.saveSettings}
            </Button>
          </div>
        </form>
        </div>
      )}
      <DesktopTools />
      <DesktopUpdates />
    </section>
  )
}

function DesktopUpdates() {
  const t = useT()
  const updateQuery = useQuery(desktopUpdateQuery)
  const [checkError, setCheckError] = useState<string | null>(null)
  const install = useMutation({ mutationKey: desktopUpdateInstallKey, mutationFn: installDesktopUpdate })
  const installing = useIsMutating({ mutationKey: desktopUpdateInstallKey }) > 0
  const checking = updateQuery.isFetching
  const update = updateQuery.data
  const currentVersion = update?.currentVersion ?? getDesktopAppVersion() ?? "0.1.0"
  const available = update?.available === true && !update.error && !updateQuery.isError
  const notes = available ? update.body?.trim() : null
  const busy = checking || installing

  async function checkForUpdates() {
    setCheckError(null)
    install.reset()
    const result = await updateQuery.refetch()
    setCheckError(result.error?.message || result.data?.error?.trim() || (result.isError ? t.desktop.updateFailed : null))
  }

  return (
    <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h4 className="text-sm font-semibold">{t.desktop.updatesHeading}</h4>
          <p className="mt-1 text-xs text-muted-foreground">{t.desktop.updatesDescription}</p>
          <p className="mt-2 font-mono text-xs text-muted-foreground">{t.desktop.currentVersion(currentVersion)}</p>
        </div>
        <div role="status">
          {available && update.version ? (
            <Badge variant="secondary"><Download aria-hidden="true" />{t.desktop.updateAvailable(update.version)}</Badge>
          ) : update && !update.available && !update.error && !updateQuery.isError ? (
            <Badge variant="outline"><CheckCircle2 aria-hidden="true" />{t.desktop.upToDate}</Badge>
          ) : null}
        </div>
      </div>
      {notes && (
        <p className="mt-3 whitespace-pre-line break-words text-xs text-muted-foreground">
          {notes.length > 400 ? `${notes.slice(0, 400).trimEnd()}…` : notes}
        </p>
      )}
      {(checkError || install.isError) && (
        <p role="alert" className="mt-3 break-words text-xs text-destructive">
          {install.isError ? `${t.desktop.updateFailed}${install.error.message ? ` ${install.error.message}` : ""}` : checkError}
        </p>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void checkForUpdates()}>
          {checking ? <LoaderCircle aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> : <RefreshCw aria-hidden="true" />}
          {checking ? t.desktop.checkingUpdates : t.desktop.checkForUpdates}
        </Button>
        {available && (
          <Button type="button" size="sm" disabled={busy} onClick={() => install.mutate()}>
            {installing ? <LoaderCircle aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> : <Download aria-hidden="true" />}
            {installing ? t.desktop.installingUpdate : t.desktop.installUpdate}
          </Button>
        )}
      </div>
    </div>
  )
}

function DesktopTools() {
  const t = useT()
  const client = useQueryClient()
  const tools = useQuery(desktopToolsQuery)
  const pending = useMutationState({
    filters: { mutationKey: desktopToolDownloadKey, status: "pending" },
    select: (mutation) => mutation.state.variables as DesktopToolDownloadInput,
  })
  const download = useMutation({
    mutationKey: desktopToolDownloadKey,
    mutationFn: (input: DesktopToolDownloadInput) => trackDesktopToolDownload(input, () =>
      client.invalidateQueries({ queryKey: desktopToolsQuery.queryKey }),
    ),
    onSuccess: (_result, { tool, force }) => {
      if (force) toast.success(`${tool}: ${t.desktop.toolUpdated}`)
    },
    onError: () => toast.error(t.desktop.downloadFailed),
  })
  const isBusy = download.isPending || pending.length > 0 || hasDesktopToolDownload(tools.data)
  const sourceLabels = {
    managed: t.desktop.toolSourceManaged,
    system: t.desktop.toolSourceSystem,
    env: t.desktop.toolSourceEnv,
  }

  return (
    <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
      <h4 className="text-sm font-semibold">{t.desktop.toolsHeading}</h4>
      <p className="mt-1 text-xs text-muted-foreground">{t.desktop.toolsDescription}</p>
      {tools.isPending ? <p role="status" className="mt-3 text-sm text-muted-foreground">{t.loading}</p> : !tools.data ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <p role="status" className="text-sm text-muted-foreground">{t.desktop.toolsUnavailable}</p>
          <Button variant="outline" size="sm" onClick={() => void tools.refetch()}>{t.retry}</Button>
        </div>
      ) : (
        <ul className="mt-2 divide-y divide-border">
          {desktopTools.map((tool) => {
            const info = tools.data?.[tool]
            const detected = info?.detected === true
            const active = pending.find((input) => input.tool === tool)
            const downloading = info?.downloading === true || Boolean(active)
            const caption = [info?.version, info?.source && sourceLabels[info.source]].filter(Boolean).join(" · ")
            return (
              <li key={tool} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm">{tool}</span>
                    {downloading ? (
                      <Badge variant="secondary">
                        <LoaderCircle aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
                        {t.desktop.downloading}{typeof info?.progress === "number" ? ` ${info.progress}%` : ""}
                      </Badge>
                    ) : detected ? (
                      <Badge variant="outline"><CheckCircle2 aria-hidden="true" />{t.desktop.toolDetected}</Badge>
                    ) : (
                      <Badge variant="outline"><AlertCircle aria-hidden="true" />{t.desktop.toolMissing}</Badge>
                    )}
                  </div>
                  {detected && caption && <p className="text-xs text-muted-foreground">{caption}</p>}
                  {!downloading && info?.error && <p className="break-words text-xs text-destructive">{info.error}</p>}
                </div>
                {(!detected || info?.source !== "env") && (
                  <Button size="sm" variant="outline" disabled={isBusy} onClick={() => download.mutate({ tool, force: detected })}>
                    {detected ? <RefreshCw aria-hidden="true" /> : <Download aria-hidden="true" />}
                    {detected ? (active?.force ? t.desktop.toolUpdating : t.desktop.toolUpdate) : t.download}
                    <span className="sr-only"> {tool}</span>
                  </Button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
