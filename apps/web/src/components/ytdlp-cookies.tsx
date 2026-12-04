import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { KeyRound, Trash2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { api } from "@/lib/api"
import { useT } from "@/lib/i18n"

const key = ["ytdlp-cookies"] as const

export function YtdlpCookies() {
  const t = useT()
  const client = useQueryClient()
  const [text, setText] = useState("")
  const status = useQuery({ queryKey: key, queryFn: () => api<{ saved: boolean }>("/ytdlp-cookies") })
  const save = useMutation({
    mutationFn: () => api<{ saved: boolean }>("/ytdlp-cookies", { method: "PUT", body: JSON.stringify({ cookies: text }) }),
    onSuccess: (next) => {
      client.setQueryData(key, next)
      setText("")
      toast.success(t.desktop.savedToast)
    },
    onError: (error) => toast.error(error instanceof Error && error.message ? error.message : t.desktop.saveFailedToast),
  })
  const clear = useMutation({
    mutationFn: () => api<void>("/ytdlp-cookies", { method: "DELETE" }),
    onSuccess: () => client.setQueryData(key, { saved: false }),
    onError: () => toast.error(t.desktop.saveFailedToast),
  })
  const saved = status.data?.saved === true
  const busy = save.isPending || clear.isPending
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <KeyRound aria-hidden="true" className="size-4 text-accent" />
          <h4 className="text-sm font-semibold">{t.desktop.cookiesHeading}</h4>
        </div>
        <Badge variant="outline" className="font-normal">{saved ? t.desktop.cookiesSaved : t.desktop.cookiesNone}</Badge>
      </div>
      <p className="text-sm text-muted-foreground">{t.desktop.cookiesIntroWeb}</p>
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
      <div className="flex flex-wrap gap-2">
        <Button type="button" className="min-h-10" disabled={busy || !text.trim()} onClick={() => save.mutate()}>
          {t.desktop.cookiesSave}
        </Button>
        {saved && (
          <Button type="button" variant="outline" className="min-h-10" disabled={busy} onClick={() => clear.mutate()}>
            <Trash2 aria-hidden="true" className="size-3.5" />
            {t.desktop.cookiesClear}
          </Button>
        )}
      </div>
    </div>
  )
}
