import { useForm } from "@tanstack/react-form"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useEffect, useState } from "react"
import { toast } from "sonner"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { api, type ApiError } from "@/lib/api"
import { useT } from "@/lib/i18n"

type Platform = "youtube" | "instagram" | "tiktok"

type ProviderCredentials = {
  clientId?: string
  clientKey?: string
  configId?: string
  secretConfigured: boolean
  secretHint: string | null
  saved: boolean
  redirectUri: string
}

type CredentialView = Record<Platform, ProviderCredentials>

const credentialsKey = ["social", "app-credentials"] as const

async function loadCredentials() {
  return api<CredentialView>("/social/app-credentials")
}

async function saveCredentials(body: unknown) {
  return api<CredentialView>("/social/app-credentials", { method: "PUT", body: JSON.stringify(body) })
}

export function DeveloperApps() {
  const t = useT()
  const client = useQueryClient()
  const credentials = useQuery<CredentialView, ApiError>({ queryKey: credentialsKey, queryFn: loadCredentials })

  if (credentials.isPending) {
    return <section aria-labelledby="developer-apps-heading" aria-busy="true">
      <h3 id="developer-apps-heading" className="font-display text-lg font-medium tracking-[-.02em]">{t.developerApps.heading}</h3>
      <Skeleton className="mt-4 h-40 w-full" />
    </section>
  }
  if (credentials.isError || !credentials.data) {
    return <section aria-labelledby="developer-apps-heading">
      <h3 id="developer-apps-heading" className="font-display text-lg font-medium tracking-[-.02em]">{t.developerApps.heading}</h3>
      <Alert variant="destructive" className="mt-4">
        <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
          <span>{credentials.error.status === 0 || credentials.error.status === 401 ? credentials.error.serverMessage ?? t.developerApps.loadError : t.developerApps.loadError}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void credentials.refetch()}>{t.developerApps.retry}</Button>
        </AlertDescription>
      </Alert>
    </section>
  }

  return <section aria-labelledby="developer-apps-heading">
    <h3 id="developer-apps-heading" className="font-display text-lg font-medium tracking-[-.02em]">{t.developerApps.heading}</h3>
    <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{t.developerApps.intro}</p>
    <div className="mt-4 space-y-4">
      <ProviderCard platform="youtube" data={credentials.data.youtube} onSaved={(next) => client.setQueryData(credentialsKey, next)} />
      <ProviderCard platform="instagram" data={credentials.data.instagram} onSaved={(next) => client.setQueryData(credentialsKey, next)} />
      <ProviderCard platform="tiktok" data={credentials.data.tiktok} onSaved={(next) => client.setQueryData(credentialsKey, next)} />
    </div>
  </section>
}

function ProviderCard({ platform, data, onSaved }: { platform: Platform; data: ProviderCredentials; onSaved: (next: CredentialView) => void }) {
  const t = useT()
  const client = useQueryClient()
  const [copied, setCopied] = useState(false)
  const name = t.socialPlatforms[platform]
  const publicId = platform === "tiktok" ? data.clientKey ?? "" : data.clientId ?? ""

  const save = useMutation({
    mutationFn: saveCredentials,
    onSuccess: async (next) => {
      onSaved(next)
      await client.invalidateQueries({ queryKey: ["social", "providers"] })
      toast.success(t.developerApps.saved)
    },
    onError: (error: ApiError) => toast.error(error.serverMessage || t.developerApps.saveFailed),
  })
  const clear = useMutation({
    mutationFn: () => saveCredentials({ [platform]: { clear: true } }),
    onSuccess: async (next) => {
      onSaved(next)
      await client.invalidateQueries({ queryKey: ["social", "providers"] })
      toast.success(t.developerApps.cleared)
    },
    onError: (error: ApiError) => toast.error(error.serverMessage || t.developerApps.saveFailed),
  })

  const form = useForm({
    defaultValues: { publicId, configId: data.configId ?? "", clientSecret: "" },
    onSubmit: async ({ value }) => {
      if (!data.secretConfigured && !value.clientSecret.trim()) {
        toast.error(t.developerApps.missingSecret)
        return
      }
      const secret = value.clientSecret.trim()
      const fields = platform === "tiktok"
        ? { clientKey: value.publicId.trim(), ...(secret ? { clientSecret: secret } : {}) }
        : platform === "instagram"
          ? { clientId: value.publicId.trim(), configId: value.configId.trim(), ...(secret ? { clientSecret: secret } : {}) }
          : { clientId: value.publicId.trim(), ...(secret ? { clientSecret: secret } : {}) }
      await save.mutateAsync({ [platform]: fields })
    },
  })

  useEffect(() => {
    form.setFieldValue("publicId", platform === "tiktok" ? data.clientKey ?? "" : data.clientId ?? "")
    form.setFieldValue("configId", data.configId ?? "")
    form.setFieldValue("clientSecret", "")
  }, [data.clientId, data.clientKey, data.configId, data.secretConfigured, form, platform])

  return <form
    className="rounded-xl border border-border bg-card p-4 sm:p-5"
    onSubmit={(event) => {
      event.preventDefault()
      void form.handleSubmit()
    }}
  >
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
      <h4 className="text-sm font-medium">{name}</h4>
      {data.saved && <span className="text-xs text-muted-foreground">{t.developerApps.savedSecret}</span>}
    </div>
    <div className="grid gap-4 sm:grid-cols-2">
      <div className="sm:col-span-2">
        <Field>
          <FieldLabel htmlFor={`${platform}-redirect`}>{t.developerApps.redirectLabel}</FieldLabel>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input id={`${platform}-redirect`} readOnly value={data.redirectUri} className="h-10 font-mono text-xs" onFocus={(event) => event.currentTarget.select()} />
            <Button
              type="button"
              variant="outline"
              className="min-h-10 shrink-0"
              onClick={() => {
                void navigator.clipboard.writeText(data.redirectUri).then(() => {
                  setCopied(true)
                  window.setTimeout(() => setCopied(false), 2000)
                }).catch(() => toast.error(t.developerApps.copyFailed))
              }}
            >{copied ? t.developerApps.copied : t.developerApps.copy}</Button>
          </div>
          <FieldDescription>
            {platform === "instagram" && data.redirectUri.includes("://localhost")
              ? t.developerApps.instagramRedirectHint
              : t.developerApps.redirectHint}
          </FieldDescription>
        </Field>
      </div>
      <form.Field name="publicId">
        {(field) => (
          <Field>
            <FieldLabel htmlFor={`${platform}-id`}>{platform === "tiktok" ? t.developerApps.clientKey : t.developerApps.clientId}</FieldLabel>
            <Input id={`${platform}-id`} autoComplete="off" spellCheck={false} className="h-10 font-mono text-xs" value={field.state.value} onChange={(event) => field.handleChange(event.target.value)} />
          </Field>
        )}
      </form.Field>
      {platform === "instagram" && <form.Field name="configId">
        {(field) => (
          <Field>
            <FieldLabel htmlFor="instagram-config">{t.developerApps.configId}</FieldLabel>
            <Input id="instagram-config" autoComplete="off" spellCheck={false} className="h-10 font-mono text-xs" value={field.state.value} onChange={(event) => field.handleChange(event.target.value)} />
          </Field>
        )}
      </form.Field>}
      <form.Field name="clientSecret">
        {(field) => (
          <Field className={platform === "instagram" ? "sm:col-span-2" : undefined}>
            <FieldLabel htmlFor={`${platform}-secret`}>{t.developerApps.clientSecret}</FieldLabel>
            <Input
              id={`${platform}-secret`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              className="h-10 font-mono text-xs"
              placeholder={data.secretConfigured ? t.developerApps.secretReplace : t.developerApps.secretPlaceholder}
              value={field.state.value}
              onChange={(event) => field.handleChange(event.target.value)}
            />
            {data.secretHint && <FieldDescription>{data.secretHint}</FieldDescription>}
          </Field>
        )}
      </form.Field>
    </div>
    <div className="mt-4 flex flex-wrap gap-2">
      <Button type="submit" className="min-h-10" disabled={save.isPending || clear.isPending}>{save.isPending ? t.developerApps.saving : t.developerApps.save}</Button>
      <Button type="button" variant="outline" className="min-h-10" disabled={save.isPending || clear.isPending || (!data.saved && !publicId && !data.secretConfigured)} onClick={() => clear.mutate()}>{t.developerApps.clear}</Button>
    </div>
  </form>
}
