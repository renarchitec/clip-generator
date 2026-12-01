import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ImageIcon, LoaderCircle, Sparkles, Trash2, Upload } from "lucide-react"
import { useId, useRef, useState, type ChangeEvent } from "react"
import { toast } from "sonner"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ResponsiveDialog, ResponsiveDialogContent, ResponsiveDialogDescription, ResponsiveDialogHeader, ResponsiveDialogTitle } from "@/components/ui/responsive-dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { api, deleteMedia, listMedia, mediaFileUrl, uploadMedia } from "@/lib/api"
import { useT } from "@/lib/i18n"
import { MEDIA_MAX_PER_USER, type MediaAssetResponse } from "@/lib/split-screen"

// Same key as panel-image-input and media-source-picker, so every picker refreshes together.
const mediaKey = ["media"] as const
const IMAGE_ACCEPT = "image/jpeg,image/png,image/webp"
const IMAGE_TYPES = IMAGE_ACCEPT.split(",")
const IMAGE_MAX_BYTES = 15 * 1024 * 1024
const ASPECT_RATIOS = ["16:9", "4:3", "1:1"] as const
type AspectRatio = (typeof ASPECT_RATIOS)[number]

const isImage = (asset: MediaAssetResponse) => (asset.mediaType ? asset.mediaType === "image" : asset.mimeType.startsWith("image/"))

/** Image library: every uploaded or AI-generated layout image. Lives on /settings. */
export function MediaLibraryManager() {
  const t = useT()
  const client = useQueryClient()
  const inputRef = useRef<HTMLInputElement>(null)
  const promptId = useId()
  const [error, setError] = useState("")
  const [generating, setGenerating] = useState(false)
  const [prompt, setPrompt] = useState("")
  const [ratio, setRatio] = useState<AspectRatio>("16:9")
  const [viewing, setViewing] = useState<MediaAssetResponse | null>(null)

  const media = useQuery({ queryKey: mediaKey, queryFn: listMedia })
  const all = media.data ?? []
  const images = all.filter(isImage)
  const full = all.length >= MEDIA_MAX_PER_USER
  const refresh = () => client.invalidateQueries({ queryKey: mediaKey })

  const upload = useMutation({
    mutationFn: (file: File) => uploadMedia(file),
    onSuccess: async () => { await refresh(); toast.success(t.imageLibraryAdded) },
    onError: (cause) => setError(cause.message || t.imageLibraryUploadFailed),
  })
  const generate = useMutation({
    mutationFn: () => api<MediaAssetResponse>("/media/generate-image", { method: "POST", body: JSON.stringify({ prompt: prompt.trim(), aspectRatio: ratio }) }),
    onSuccess: async () => { await refresh(); setPrompt(""); setGenerating(false); toast.success(t.imageLibraryAdded) },
  })
  const remove = useMutation({
    mutationFn: (id: string) => deleteMedia(id),
    onSuccess: async () => { await refresh(); toast.success(t.imageLibraryDeleted) },
    onError: () => toast.error(t.imageLibraryDeleteFailed),
  })

  const onFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file) return
    setError("")
    if (!IMAGE_TYPES.includes(file.type)) { setError(t.imageLibraryBadType); return }
    if (file.size > IMAGE_MAX_BYTES) { setError(t.imageLibraryTooLarge); return }
    upload.mutate(file)
  }
  const busy = upload.isPending || generate.isPending

  return <div className="space-y-3">
    {media.isPending ? <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">{Array.from({ length: 4 }).map((_, index) => <Skeleton key={index} className="aspect-[4/3] w-full rounded-lg"/>)}</div>
      : media.isError ? <Alert variant="destructive"><AlertDescription className="flex flex-wrap items-center justify-between gap-2"><span>{t.imageLibraryFailed}</span><Button size="sm" variant="outline" onClick={() => void media.refetch()}>{t.retry}</Button></AlertDescription></Alert>
        : images.length === 0 ? <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border bg-secondary/20 px-3 py-6 text-center"><span aria-hidden="true" className="grid size-9 place-items-center rounded-lg border border-border bg-card text-muted-foreground"><ImageIcon className="size-4"/></span><p className="text-xs text-muted-foreground">{t.imageLibraryEmpty}</p></div>
          : <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">{images.map((asset) => <li key={asset.id} className="min-w-0 overflow-hidden rounded-lg border border-border bg-card">
            <button type="button" aria-label={t.imageLibraryView.replace("{name}", asset.name)} onClick={() => setViewing(asset)} className="block aspect-[4/3] w-full cursor-zoom-in bg-secondary/40 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
              <img src={mediaFileUrl(asset.id)} alt="" loading="lazy" width={asset.width || undefined} height={asset.height || undefined} className="size-full object-cover"/>
            </button>
            <div className="flex items-center gap-1 p-1.5 pl-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium" title={asset.name}>{asset.name}</p>
                <p className="font-mono text-[10px] tabular-nums text-muted-foreground">{asset.width}×{asset.height}</p>
              </div>
              <AlertDialog>
                <AlertDialogTrigger asChild><Button type="button" variant="ghost" size="icon" aria-label={`${t.imageLibraryDelete} ${asset.name}`} className="size-10 shrink-0 text-muted-foreground hover:text-destructive sm:size-8"><Trash2 className="size-4"/></Button></AlertDialogTrigger>
                <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{t.imageLibraryDeleteTitle}</AlertDialogTitle><AlertDialogDescription>{t.imageLibraryDeleteBody.replace("{name}", asset.name)}</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>{t.cancelAction}</AlertDialogCancel><AlertDialogAction className="bg-destructive text-white hover:bg-destructive/90" disabled={remove.isPending} onClick={(event) => { event.preventDefault(); remove.mutate(asset.id) }}>{remove.isPending && remove.variables === asset.id && <LoaderCircle aria-hidden="true" className="mr-1.5 size-3.5 animate-spin motion-reduce:animate-none"/>}{t.imageLibraryDelete}</AlertDialogAction></AlertDialogFooter></AlertDialogContent>
              </AlertDialog>
            </div>
          </li>)}</ul>}

    <input ref={inputRef} type="file" accept={IMAGE_ACCEPT} className="sr-only" tabIndex={-1} onChange={onFile} aria-label={t.imageLibraryUpload}/>
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" disabled={busy || full} onClick={() => inputRef.current?.click()}>{upload.isPending ? <LoaderCircle aria-hidden="true" className="mr-1.5 size-3.5 animate-spin motion-reduce:animate-none"/> : <Upload aria-hidden="true" className="mr-1.5 size-3.5"/>}{upload.isPending ? t.imageLibraryUploading : t.imageLibraryUpload}</Button>
      <Button type="button" variant={generating ? "secondary" : "outline"} size="sm" aria-expanded={generating} disabled={busy || full} onClick={() => { generate.reset(); setGenerating(!generating) }}><Sparkles aria-hidden="true" className="mr-1.5 size-3.5"/>{t.imageLibraryGenerate}</Button>
      <span className="ml-auto text-xs tabular-nums text-muted-foreground">{all.length}/{MEDIA_MAX_PER_USER}</span>
    </div>
    <p className="text-xs text-muted-foreground">{t.imageLibraryUploadHint}</p>

    {generating && <div className="space-y-2 rounded-lg border border-border bg-secondary/25 p-3">
      <label htmlFor={promptId} className="block text-xs text-muted-foreground">{t.imageLibraryPrompt}</label>
      <Input id={promptId} value={prompt} maxLength={1000} disabled={generate.isPending} placeholder={t.imageLibraryPromptPlaceholder} onChange={(event) => setPrompt(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && prompt.trim() && !generate.isPending) { event.preventDefault(); generate.mutate() } }} className="h-9 text-sm"/>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ToggleGroup type="single" value={ratio} onValueChange={(value) => { if (value) setRatio(value as AspectRatio) }} aria-label={t.imageLibraryAspect} spacing={1} className="rounded-lg border border-border bg-secondary/50 p-0.5">
          {ASPECT_RATIOS.map((value) => <ToggleGroupItem key={value} value={value} size="sm" disabled={generate.isPending} className="min-h-9 rounded-md px-3 font-mono text-xs data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs sm:h-7 sm:min-h-0 sm:px-2.5">{value}</ToggleGroupItem>)}
        </ToggleGroup>
        <Button type="button" size="sm" disabled={!prompt.trim() || generate.isPending} onClick={() => generate.mutate()}>{generate.isPending && <LoaderCircle aria-hidden="true" className="mr-1.5 size-3.5 animate-spin motion-reduce:animate-none"/>}{generate.isPending ? t.imageLibraryGenerating : t.imageLibraryGenerateAction}</Button>
      </div>
      {generate.isError && <p role="alert" className="text-xs text-destructive">{generate.error.message || t.imageLibraryGenerateFailed}</p>}
    </div>}

    {full && <p className="text-xs text-muted-foreground">{t.imageLibraryLimitReached}</p>}
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}

    <ResponsiveDialog open={viewing !== null} onOpenChange={(open) => { if (!open) setViewing(null) }}>
      <ResponsiveDialogContent desktopClassName="sm:max-w-3xl" mobileClassName="px-4 pb-6">
        {viewing && <>
          <ResponsiveDialogHeader className="min-w-0"><ResponsiveDialogTitle className="truncate">{viewing.name}</ResponsiveDialogTitle><ResponsiveDialogDescription className="font-mono text-xs tabular-nums">{viewing.width}×{viewing.height}</ResponsiveDialogDescription></ResponsiveDialogHeader>
          <img src={mediaFileUrl(viewing.id)} alt={viewing.name} width={viewing.width || undefined} height={viewing.height || undefined} className="mx-auto max-h-[70dvh] w-auto max-w-full rounded-md border border-border object-contain"/>
        </>}
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  </div>
}
