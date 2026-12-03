import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useState, type FormEvent } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { api, type ApiError } from "@/lib/api"
import { useT } from "@/lib/i18n"

const meKey = ["auth", "me"] as const

/** Set or change the account password. Google sign-ups have none until they set one here. */
export function AccountPassword() {
  const t = useT().accountPassword
  const client = useQueryClient()
  const me = useQuery({ queryKey: meKey, queryFn: () => api<{ hasPassword: boolean }>("/auth/me") })
  const [current, setCurrent] = useState("")
  const [next, setNext] = useState("")
  const [confirm, setConfirm] = useState("")
  const [busy, setBusy] = useState(false)
  if (!me.data) return null
  const hasPassword = me.data.hasPassword

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (next.length < 8) return void toast.error(t.tooShort)
    if (next !== confirm) return void toast.error(t.mismatch)
    setBusy(true)
    try {
      await api("/auth/password", { method: "POST", body: JSON.stringify({ ...(hasPassword ? { currentPassword: current } : {}), newPassword: next }) })
      setCurrent(""); setNext(""); setConfirm("")
      await client.invalidateQueries({ queryKey: meKey })
      toast.success(t.saved)
    } catch (error) {
      toast.error((error as ApiError).serverMessage || t.failed)
    } finally {
      setBusy(false)
    }
  }

  return <section aria-labelledby="account-password-heading">
    <h3 id="account-password-heading" className="font-display text-lg font-medium tracking-[-.02em]">{t.heading}</h3>
    <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{hasPassword ? t.introChange : t.introSet}</p>
    <form onSubmit={(event) => void submit(event)} className="mt-4 grid max-w-md gap-4 rounded-xl border border-border bg-card p-4 sm:p-5">
      {hasPassword && <Field>
        <FieldLabel htmlFor="pw-current">{t.current}</FieldLabel>
        <Input id="pw-current" type="password" autoComplete="current-password" className="h-10" value={current} onChange={(e) => setCurrent(e.target.value)} />
      </Field>}
      <Field>
        <FieldLabel htmlFor="pw-new">{t.next}</FieldLabel>
        <Input id="pw-new" type="password" autoComplete="new-password" className="h-10" value={next} onChange={(e) => setNext(e.target.value)} />
      </Field>
      <Field>
        <FieldLabel htmlFor="pw-confirm">{t.confirm}</FieldLabel>
        <Input id="pw-confirm" type="password" autoComplete="new-password" className="h-10" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
      </Field>
      <Button type="submit" className="min-h-10 w-fit" disabled={busy}>{busy ? t.saving : t.save}</Button>
    </form>
  </section>
}
