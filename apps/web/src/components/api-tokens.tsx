import { useForm } from "@tanstack/react-form"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Copy, KeyRound, LoaderCircle, Plus, Trash2, TriangleAlert } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { ResponsiveDialog, ResponsiveDialogContent, ResponsiveDialogDescription, ResponsiveDialogFooter, ResponsiveDialogHeader, ResponsiveDialogTitle } from "@/components/ui/responsive-dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { api } from "@/lib/api"
import { useWorkspaceUser } from "@/lib/demo-context"
import { apiUrl } from "@/lib/desktop"
import { formatScheduledDateTime, relativeAge } from "@/lib/format"
import { useLanguage, useT } from "@/lib/i18n"

/** Mirrors ApiTokenResponse in packages/shared; web does not depend on that package. */
export type ApiToken = { id: string; name: string; prefix: string; lastUsedAt: string | null; expiresAt: string | null; createdAt: string }
type CreatedApiToken = ApiToken & { token: string }
type Expiry = "30" | "90" | "365" | "never"

const apiTokensKey = ["api-tokens"] as const
const NAME_MAX = 60
const MAX_ACTIVE = 20
const EXPIRY_OPTIONS: readonly Expiry[] = ["30", "90", "365", "never"]

function mcpEndpoint() {
  const url = apiUrl("/mcp")
  return /^https?:/i.test(url) ? url : `${window.location.origin}${url}`
}

async function copyText(text: string, ok: string, failed: string) {
  try {
    if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable")
    await navigator.clipboard.writeText(text)
    toast.success(ok)
  } catch {
    toast.error(failed)
  }
}

/** Personal API tokens and the MCP endpoint. Lives on /settings. */
export function ApiTokens() {
  const t = useT()
  const { isDemo } = useWorkspaceUser()
  return <div className="space-y-6">
    {isDemo ? <Alert><AlertDescription>{t.apiTokens.demoLocked}</AlertDescription></Alert> : <TokenList />}
    <McpEndpoint />
  </div>
}

function TokenList() {
  const t = useT()
  const locale = useLanguage().language === "id" ? "id-ID" : "en-US"
  const client = useQueryClient()
  const [createOpen, setCreateOpen] = useState(false)
  const [created, setCreated] = useState<CreatedApiToken | null>(null)
  const tokens = useQuery({ queryKey: apiTokensKey, queryFn: () => api<ApiToken[]>("/api-tokens") })
  const revoke = useMutation({
    mutationFn: (id: string) => api<void>(`/api-tokens/${id}`, { method: "DELETE" }),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: apiTokensKey }); toast.success(t.apiTokens.revoked) },
    onError: () => toast.error(t.apiTokens.revokeError),
  })
  const list = tokens.data ?? []
  // Matches the server limit, which ignores expired tokens.
  const activeCount = list.filter((token) => token.expiresAt === null || Date.parse(token.expiresAt) > Date.now()).length

  return <div className="space-y-3">
    {tokens.isPending ? <div className="space-y-2">{Array.from({ length: 2 }).map((_, index) => <Skeleton key={index} className="h-16 w-full rounded-lg"/>)}</div>
      : tokens.isError ? <Alert variant="destructive"><AlertDescription className="flex flex-wrap items-center justify-between gap-2"><span>{t.apiTokens.loadError}</span><Button size="sm" variant="outline" onClick={() => void tokens.refetch()}>{t.retry}</Button></AlertDescription></Alert>
        : list.length === 0 ? <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border bg-secondary/20 px-3 py-6 text-center"><span aria-hidden="true" className="grid size-9 place-items-center rounded-lg border border-border bg-card text-muted-foreground"><KeyRound className="size-4"/></span><p className="text-xs text-muted-foreground">{t.apiTokens.empty}</p></div>
          : <ul className="space-y-2">{list.map((token) => {
            const expired = token.expiresAt !== null && Date.parse(token.expiresAt) <= Date.now()
            return <li key={token.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card p-3">
              <div className="min-w-0 flex-1 basis-full sm:basis-72">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <p className="min-w-0 text-sm font-medium wrap-anywhere sm:truncate" title={token.name}>{token.name}</p>
                  <code className="shrink-0 rounded bg-secondary px-1.5 py-0.5 font-mono text-xs text-muted-foreground" aria-label={`${t.apiTokens.colToken}: ${token.prefix}`}>{token.prefix}…</code>
                  {expired && <Badge variant="destructive" className="shrink-0">{t.apiTokens.expired}</Badge>}
                </div>
                <dl className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  <div className="flex gap-1"><dt>{t.apiTokens.colCreated}</dt><dd className="tabular-nums text-foreground/80">{formatScheduledDateTime(token.createdAt, locale)}</dd></div>
                  <div className="flex gap-1"><dt>{t.apiTokens.colLastUsed}</dt><dd className="tabular-nums text-foreground/80" title={token.lastUsedAt ? formatScheduledDateTime(token.lastUsedAt, locale) : undefined}>{token.lastUsedAt ? relativeAge(token.lastUsedAt, locale) : t.apiTokens.neverUsed}</dd></div>
                  <div className="flex gap-1"><dt>{t.apiTokens.colExpires}</dt><dd className="tabular-nums text-foreground/80">{token.expiresAt ? formatScheduledDateTime(token.expiresAt, locale) : t.apiTokens.noExpiry}</dd></div>
                </dl>
              </div>
              <AlertDialog>
                <AlertDialogTrigger asChild><Button type="button" variant="ghost" size="sm" aria-label={t.apiTokens.revokeLabel.replace("{name}", token.name)} className="ml-auto min-h-10 text-muted-foreground hover:text-destructive sm:min-h-8"><Trash2 aria-hidden="true" className="mr-1.5 size-3.5"/>{t.apiTokens.revoke}</Button></AlertDialogTrigger>
                <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{t.apiTokens.revokeTitle.replace("{name}", token.name)}</AlertDialogTitle><AlertDialogDescription>{t.apiTokens.revokeDescription}</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>{t.cancelAction}</AlertDialogCancel><AlertDialogAction className="bg-destructive text-white hover:bg-destructive/90" disabled={revoke.isPending} onClick={() => revoke.mutate(token.id)}>{revoke.isPending && <LoaderCircle aria-hidden="true" className="mr-1.5 size-3.5 animate-spin motion-reduce:animate-none"/>}{t.apiTokens.revokeConfirm}</AlertDialogAction></AlertDialogFooter></AlertDialogContent>
              </AlertDialog>
            </li>
          })}</ul>}
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" disabled={!tokens.isSuccess || activeCount >= MAX_ACTIVE} onClick={() => setCreateOpen(true)}><Plus aria-hidden="true" className="mr-1.5 size-3.5"/>{t.apiTokens.create}</Button>
      {tokens.isSuccess && <span className="text-xs tabular-nums text-muted-foreground">{activeCount}/{MAX_ACTIVE}</span>}
    </div>
    <CreateTokenDialog open={createOpen} onOpenChange={setCreateOpen} onCreated={(token) => { setCreateOpen(false); setCreated(token); void client.invalidateQueries({ queryKey: apiTokensKey }) }}/>
    <CreatedTokenDialog token={created} onClose={() => setCreated(null)}/>
  </div>
}

function CreateTokenDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (open: boolean) => void; onCreated: (token: CreatedApiToken) => void }) {
  const t = useT()
  const [error, setError] = useState("")
  const create = useMutation({
    mutationFn: (body: { name: string; expiresInDays?: number }) => api<CreatedApiToken>("/api-tokens", { method: "POST", body: JSON.stringify(body) }),
  })
  const form = useForm({
    defaultValues: { name: "", expiry: "90" as Expiry },
    onSubmit: async ({ value }) => {
      setError("")
      try {
        const token = await create.mutateAsync({ name: value.name.trim(), ...(value.expiry === "never" ? {} : { expiresInDays: Number(value.expiry) }) })
        form.reset()
        onCreated(token)
      } catch (cause) {
        setError(cause instanceof Error && cause.message ? cause.message : t.apiTokens.createError)
      }
    },
  })
  const expiryLabel: Record<Expiry, string> = { "30": t.apiTokens.expiry30, "90": t.apiTokens.expiry90, "365": t.apiTokens.expiry365, never: t.apiTokens.expiryNever }

  return <ResponsiveDialog open={open} onOpenChange={(next) => { if (!next) { form.reset(); setError("") } onOpenChange(next) }}>
    <ResponsiveDialogContent desktopClassName="sm:max-w-md">
      <ResponsiveDialogHeader>
        <ResponsiveDialogTitle>{t.apiTokens.createTitle}</ResponsiveDialogTitle>
        <ResponsiveDialogDescription>{t.apiTokens.createDescription}</ResponsiveDialogDescription>
      </ResponsiveDialogHeader>
      <form noValidate className="contents" onSubmit={(event) => { event.preventDefault(); void form.handleSubmit() }}>
        <FieldGroup className="px-4 sm:px-0">
          <form.Field name="name" validators={{ onChange: ({ value }) => !value.trim() ? t.apiTokens.nameRequired : value.trim().length > NAME_MAX ? t.apiTokens.nameTooLong : undefined }}>
            {(field) => <Field data-invalid={field.state.meta.isTouched && !field.state.meta.isValid}>
              <FieldLabel htmlFor="api-token-name">{t.apiTokens.nameLabel}</FieldLabel>
              <Input id="api-token-name" name="name" autoComplete="off" placeholder={t.apiTokens.namePlaceholder} value={field.state.value} onChange={(event) => field.handleChange(event.target.value)} onBlur={field.handleBlur} aria-invalid={field.state.meta.isTouched && !field.state.meta.isValid} aria-required="true"/>
              {field.state.meta.isTouched && field.state.meta.errors.length > 0 && <FieldDescription className="text-destructive">{field.state.meta.errors[0]}</FieldDescription>}
            </Field>}
          </form.Field>
          <form.Field name="expiry">
            {(field) => <Field>
              <FieldLabel htmlFor="api-token-expiry">{t.apiTokens.expiryLabel}</FieldLabel>
              <Select value={field.state.value} onValueChange={(value) => field.handleChange(value as Expiry)}>
                <SelectTrigger id="api-token-expiry" className="h-9 w-full bg-background"><SelectValue/></SelectTrigger>
                <SelectContent position="popper">{EXPIRY_OPTIONS.map((option) => <SelectItem key={option} value={option}>{expiryLabel[option]}</SelectItem>)}</SelectContent>
              </Select>
            </Field>}
          </form.Field>
          {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        </FieldGroup>
        <ResponsiveDialogFooter className="mt-2">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t.apiTokens.cancel}</Button>
          <form.Subscribe selector={(state) => [state.canSubmit, state.isSubmitting] as const}>
            {([canSubmit, isSubmitting]) => <Button type="submit" disabled={!canSubmit || isSubmitting}>{isSubmitting && <LoaderCircle aria-hidden="true" className="mr-1.5 size-3.5 animate-spin motion-reduce:animate-none"/>}{isSubmitting ? t.apiTokens.creating : t.apiTokens.create}</Button>}
          </form.Subscribe>
        </ResponsiveDialogFooter>
      </form>
    </ResponsiveDialogContent>
  </ResponsiveDialog>
}

function CreatedTokenDialog({ token, onClose }: { token: CreatedApiToken | null; onClose: () => void }) {
  const t = useT()
  // Closing only through the explicit button keeps the raw token from vanishing on a stray outside click.
  return <ResponsiveDialog open={token !== null} onOpenChange={(next) => { if (!next) onClose() }}>
    <ResponsiveDialogContent desktopClassName="sm:max-w-lg" onInteractOutside={(event) => event.preventDefault()} onEscapeKeyDown={(event) => event.preventDefault()}>
      <ResponsiveDialogHeader>
        <ResponsiveDialogTitle>{t.apiTokens.createdTitle}</ResponsiveDialogTitle>
        <ResponsiveDialogDescription>{token?.name}</ResponsiveDialogDescription>
      </ResponsiveDialogHeader>
      {token && <div className="space-y-3 px-4 sm:px-0">
        <div className="flex items-stretch gap-2">
          <Input readOnly value={token.token} aria-label={t.apiTokens.colToken} onFocus={(event) => event.currentTarget.select()} className="h-10 min-w-0 flex-1 font-mono text-xs"/>
          <Button type="button" variant="outline" className="h-10 shrink-0" onClick={() => void copyText(token.token, t.apiTokens.copied, t.apiTokens.copyFailed)}><Copy aria-hidden="true" className="mr-1.5 size-3.5"/>{t.apiTokens.copy}</Button>
        </div>
        <Alert><TriangleAlert aria-hidden="true"/><AlertDescription>{t.apiTokens.createdWarning}</AlertDescription></Alert>
      </div>}
      <ResponsiveDialogFooter className="mt-2">
        <Button type="button" onClick={onClose}>{t.apiTokens.done}</Button>
      </ResponsiveDialogFooter>
    </ResponsiveDialogContent>
  </ResponsiveDialog>
}

function McpEndpoint() {
  const t = useT()
  const url = mcpEndpoint()
  const config = JSON.stringify({ mcpServers: { dartclip: { type: "http", url, headers: { Authorization: "Bearer dc_…" } } } }, null, 2)
  return <div className="space-y-3 border-t border-border pt-5">
    <div>
      <h4 className="text-sm font-medium">{t.apiTokens.mcpHeading}</h4>
      <p className="mt-1 max-w-2xl text-xs text-muted-foreground">{t.apiTokens.mcpIntro}</p>
    </div>
    <div className="flex items-stretch gap-2">
      <Input readOnly value={url} aria-label={t.apiTokens.mcpHeading} onFocus={(event) => event.currentTarget.select()} className="h-9 min-w-0 flex-1 font-mono text-xs"/>
      <Button type="button" variant="outline" size="icon" className="size-9 shrink-0" aria-label={t.apiTokens.mcpCopy} onClick={() => void copyText(url, t.apiTokens.mcpCopied, t.apiTokens.copyFailed)}><Copy aria-hidden="true" className="size-3.5"/></Button>
    </div>
    <figure className="space-y-1.5">
      <figcaption className="text-xs text-muted-foreground">{t.apiTokens.mcpConfigLabel}</figcaption>
      <pre className="overflow-x-auto rounded-md border border-border bg-secondary/40 p-3 font-mono text-xs leading-relaxed"><code>{config}</code></pre>
    </figure>
  </div>
}
