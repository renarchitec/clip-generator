import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { CheckSquare, ImageIcon, LoaderCircle, Sparkles, Trash2, Upload, X } from "lucide-react"
import { useId, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent } from "react"
import { toast } from "sonner"
import { PasteImageButton } from "@/components/paste-image-button"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Progress } from "@/components/ui/progress"
import { ResponsiveDialog, ResponsiveDialogContent, ResponsiveDialogDescription, ResponsiveDialogHeader, ResponsiveDialogTitle } from "@/components/ui/responsive-dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { api, deleteMedia, listMedia, mediaFileUrl, uploadMedia } from "@/lib/api"
import {
  clipboardImageErrorMessage,
  extractClipboardImagesFromDataTransfer,
  MEDIA_IMAGE_MAX_BYTES,
  prepareClipboardImages,
  readClipboardImages,
} from "@/lib/clipboard-image"
import { useT } from "@/lib/i18n"
import { planImageUpload, runPool } from "@/lib/media-bulk"
import { MEDIA_MAX_PER_USER, type MediaAssetResponse } from "@/lib/split-screen"

// Same key as panel-image-input and media-source-picker, so every picker refreshes together.
const mediaKey = ["media"] as const
const IMAGE_ACCEPT = "image/jpeg,image/png,image/webp"
const IMAGE_TYPES = IMAGE_ACCEPT.split(",")
const IMAGE_MAX_BYTES = MEDIA_IMAGE_MAX_BYTES
const UPLOAD_CONCURRENCY = 2
const DELETE_CONCURRENCY = 3
const ASPECT_RATIOS = ["16:9", "4:3", "1:1"] as const
type AspectRatio = (typeof ASPECT_RATIOS)[number]
type Failure = { name: string; reason: string }

const isImage = (asset: MediaAssetResponse) => (asset.mediaType ? asset.mediaType === "image" : asset.mimeType.startsWith("image/"))
const fill = (template: string, values: Record<string, string | number>) => template.replace(/\{(\w+)\}/g, (match, key: string) => (key in values ? String(values[key]) : match))
const gridClass = "grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6"

/** Image library: every uploaded or AI-generated layout image. Lives on /settings. */
export function MediaLibraryManager() {
  const t = useT()
  const client = useQueryClient()
  const inputRef = useRef<HTMLInputElement>(null)
  const dragDepth = useRef(0)
  const promptId = useId()
  const reportId = useId()
  const [error, setError] = useState("")
  const [generating, setGenerating] = useState(false)
  const [prompt, setPrompt] = useState("")
  const [ratio, setRatio] = useState<AspectRatio>("16:9")
  const [viewing, setViewing] = useState<MediaAssetResponse | null>(null)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [report, setReport] = useState<{ failures: Failure[]; skipped: number; room: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [confirmBulk, setConfirmBulk] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [pasting, setPasting] = useState(false)

  const media = useQuery({ queryKey: mediaKey, queryFn: listMedia })
  const all = media.data ?? []
  const images = all.filter(isImage)
  const full = all.length >= MEDIA_MAX_PER_USER
  const refresh = () => client.invalidateQueries({ queryKey: mediaKey })
  // Drop ids that vanished from the library (deleted elsewhere) so the counter stays honest.
  const selectedIds = images.filter((asset) => selected.has(asset.id)).map((asset) => asset.id)
  const allSelected = images.length > 0 && selectedIds.length === images.length

  const generate = useMutation({
    mutationFn: () => api<MediaAssetResponse>("/media/generate-image", { method: "POST", body: JSON.stringify({ prompt: prompt.trim(), aspectRatio: ratio }) }),
    onSuccess: async () => { await refresh(); setPrompt(""); setGenerating(false); toast.success(t.imageLibraryAdded) },
  })
  const remove = useMutation({
    mutationFn: (id: string) => deleteMedia(id),
    onSuccess: async () => { await refresh(); toast.success(t.imageLibraryDeleted) },
    onError: () => toast.error(t.imageLibraryDeleteFailed),
  })

  const uploadFiles = async (files: File[]) => {
    if (!files.length || progress) return
    setError("")
    setReport(null)
    const plan = planImageUpload(files, { types: IMAGE_TYPES, maxBytes: IMAGE_MAX_BYTES, used: all.length, limit: MEDIA_MAX_PER_USER })
    const failures: Failure[] = plan.rejected.map((file) => ({ name: file.name, reason: file.kind === "type" ? t.imageLibraryBadType : t.imageLibraryTooLarge }))
    // A single bad file keeps the old one-line error instead of a report.
    if (files.length === 1 && failures.length === 1) { setError(failures[0].reason); return }
    if (plan.accepted.length) {
      setProgress({ done: 0, total: plan.accepted.length })
      const results = await runPool(plan.accepted, UPLOAD_CONCURRENCY, (file) => uploadMedia(file), (done) => setProgress({ done, total: plan.accepted.length }))
      for (const result of results) if (!result.ok) failures.push({ name: result.item.name, reason: (result.error instanceof Error && result.error.message) || t.imageLibraryUploadFailed })
      await refresh()
      setProgress(null)
    }
    const added = plan.accepted.length - (failures.length - plan.rejected.length)
    if (added > 0) toast.success(files.length === 1 ? t.imageLibraryAdded : fill(t.imageLibraryUploadDone, { added, total: files.length }))
    else toast.error(t.imageLibraryUploadNone)
    if (failures.length || plan.skipped) setReport({ failures, skipped: plan.skipped, room: plan.room })
  }

  const onFile = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ""
    void uploadFiles(files)
  }
  const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer.types).includes("Files")
  const canDrop = !progress && !selecting
  const dropHandlers = {
    onDragEnter: (event: DragEvent) => { if (!hasFiles(event) || !canDrop) return; event.preventDefault(); dragDepth.current++; setDragging(true) },
    onDragOver: (event: DragEvent) => { if (!hasFiles(event) || !canDrop) return; event.preventDefault(); event.dataTransfer.dropEffect = "copy" },
    onDragLeave: (event: DragEvent) => { if (!hasFiles(event)) return; dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false) },
    onDrop: (event: DragEvent) => {
      if (!hasFiles(event)) return
      event.preventDefault()
      dragDepth.current = 0
      setDragging(false)
      if (canDrop) void uploadFiles(Array.from(event.dataTransfer.files))
    },
  }

  const toggle = (id: string, checked: boolean) => setSelected((current) => {
    const next = new Set(current)
    if (checked) next.add(id)
    else next.delete(id)
    return next
  })
  const exitSelect = () => { setSelecting(false); setSelected(new Set()) }
  const deleteSelected = async () => {
    const ids = selectedIds
    if (!ids.length) return
    setDeleting(true)
    const results = await runPool(ids, DELETE_CONCURRENCY, (id) => deleteMedia(id))
    const failed = results.filter((result) => !result.ok).map((result) => result.item)
    await refresh()
    setDeleting(false)
    setConfirmBulk(false)
    if (!failed.length) {
      toast.success(fill(t.imageLibraryBulkDeleted, { count: ids.length }))
      exitSelect()
    } else {
      setSelected(new Set(failed))
      toast.error(fill(t.imageLibraryBulkDeletePartial, { deleted: ids.length - failed.length, total: ids.length }))
    }
  }

  const uploading = progress !== null
  const busy = uploading || generate.isPending || pasting
  const pasteMessages = {
    unsupported: t.pasteImageUnsupported,
    denied: t.pasteImageDenied,
    empty: t.pasteImageEmpty,
    failed: t.pasteImageFailed,
  }

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (selecting) return
    const raw = extractClipboardImagesFromDataTransfer(event.clipboardData, {
      multiple: true,
      target: event.target,
    })
    if (raw.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    if (busy) return
    if (full) {
      setError(t.imageLibraryLimitReached)
      toast.error(t.imageLibraryLimitReached)
      return
    }
    setPasting(true)
    setError("")
    void prepareClipboardImages(raw)
      .then((files) => {
        if (!files.length) {
          setError(t.pasteImageFailed)
          return
        }
        void uploadFiles(files)
      })
      .catch(() => {
        setError(t.pasteImageFailed)
      })
      .finally(() => setPasting(false))
  }

  const handlePasteClick = async () => {
    if (busy || full || selecting) return
    setPasting(true)
    setError("")
    let files: File[] | null = null
    try {
      const result = await readClipboardImages({ multiple: true })
      if (!result.ok) {
        setError(clipboardImageErrorMessage(result.error, pasteMessages))
        return
      }
      files = result.files
    } finally {
      setPasting(false)
    }
    if (files?.length) await uploadFiles(files)
  }

  return <div tabIndex={-1} className="relative space-y-3 outline-none" {...dropHandlers} onPaste={handlePaste}>
    {dragging && <div aria-hidden="true" className="pointer-events-none absolute -inset-2 z-10 grid place-items-center rounded-lg border-2 border-dashed border-primary bg-background/85 sm:-inset-3">
      <p className="flex items-center gap-2 text-sm font-medium"><Upload className="size-4"/>{t.imageLibraryDropHint}</p>
    </div>}

    {images.length > 0 && <div className="flex min-h-9 flex-wrap items-center gap-2">
      {selecting ? <>
        <Button type="button" variant="ghost" size="sm" onClick={() => setSelected(allSelected ? new Set() : new Set(images.map((asset) => asset.id)))} disabled={deleting}>{allSelected ? t.imageLibrarySelectClear : t.imageLibrarySelectAll}</Button>
        <span aria-live="polite" className="text-xs tabular-nums text-muted-foreground">{fill(t.imageLibrarySelectedCount, { count: selectedIds.length })}</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <AlertDialog open={confirmBulk} onOpenChange={(open) => { if (!deleting) setConfirmBulk(open) }}>
            <AlertDialogTrigger asChild><Button type="button" variant="destructive" size="sm" disabled={!selectedIds.length || deleting}><Trash2 aria-hidden="true" className="mr-1.5 size-3.5"/>{t.imageLibraryDeleteSelected}</Button></AlertDialogTrigger>
            <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{fill(t.imageLibraryBulkDeleteTitle, { count: selectedIds.length })}</AlertDialogTitle><AlertDialogDescription>{t.imageLibraryBulkDeleteBody}</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel disabled={deleting}>{t.cancelAction}</AlertDialogCancel><AlertDialogAction className="bg-destructive text-white hover:bg-destructive/90" disabled={deleting} onClick={(event) => { event.preventDefault(); void deleteSelected() }}>{deleting && <LoaderCircle aria-hidden="true" className="mr-1.5 size-3.5 animate-spin motion-reduce:animate-none"/>}{t.imageLibraryDelete}</AlertDialogAction></AlertDialogFooter></AlertDialogContent>
          </AlertDialog>
          <Button type="button" variant="outline" size="sm" onClick={exitSelect} disabled={deleting}><X aria-hidden="true" className="mr-1.5 size-3.5"/>{t.imageLibrarySelectDone}</Button>
        </div>
      </> : <Button type="button" variant="ghost" size="sm" className="ml-auto" disabled={uploading} onClick={() => setSelecting(true)}><CheckSquare aria-hidden="true" className="mr-1.5 size-3.5"/>{t.imageLibrarySelect}</Button>}
    </div>}

    {media.isPending ? <div className={gridClass}>{Array.from({ length: 5 }).map((_, index) => <Skeleton key={index} className="aspect-[4/3] w-full rounded-lg"/>)}</div>
      : media.isError ? <Alert variant="destructive"><AlertDescription className="flex flex-wrap items-center justify-between gap-2"><span>{t.imageLibraryFailed}</span><Button size="sm" variant="outline" onClick={() => void media.refetch()}>{t.retry}</Button></AlertDescription></Alert>
        : images.length === 0 ? <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border bg-secondary/20 px-3 py-6 text-center"><span aria-hidden="true" className="grid size-9 place-items-center rounded-lg border border-border bg-card text-muted-foreground"><ImageIcon className="size-4"/></span><p className="text-xs text-muted-foreground">{t.imageLibraryEmpty}</p></div>
          : <ul className={gridClass}>{images.map((asset) => {
            const checked = selected.has(asset.id)
            return <li key={asset.id} className={`relative min-w-0 overflow-hidden rounded-lg border bg-card ${selecting && checked ? "border-primary ring-1 ring-primary" : "border-border"}`}>
              {selecting ? <>
                <div aria-hidden="true" onClick={() => toggle(asset.id, !checked)} className="block aspect-[4/3] w-full cursor-pointer bg-secondary/40">
                  <img src={mediaFileUrl(asset.id)} alt="" loading="lazy" width={asset.width || undefined} height={asset.height || undefined} className={`size-full object-cover transition-opacity ${checked ? "opacity-80" : ""}`}/>
                </div>
                <span className="absolute top-2 left-2 grid size-6 place-items-center rounded-md bg-background/90 shadow-xs">
                  <Checkbox checked={checked} disabled={deleting} onCheckedChange={(value) => toggle(asset.id, value === true)} aria-label={fill(t.imageLibrarySelectItem, { name: asset.name })}/>
                </span>
              </> : <button type="button" aria-label={fill(t.imageLibraryView, { name: asset.name })} onClick={() => setViewing(asset)} className="block aspect-[4/3] w-full cursor-zoom-in bg-secondary/40 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
                <img src={mediaFileUrl(asset.id)} alt="" loading="lazy" width={asset.width || undefined} height={asset.height || undefined} className="size-full object-cover"/>
              </button>}
              <div className="flex min-h-[52px] items-center gap-1 p-1.5 pl-2.5 sm:min-h-11">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium" title={asset.name}>{asset.name}</p>
                  <p className="font-mono text-[10px] tabular-nums text-muted-foreground">{asset.width}×{asset.height}</p>
                </div>
                {!selecting && <AlertDialog>
                  <AlertDialogTrigger asChild><Button type="button" variant="ghost" size="icon" aria-label={`${t.imageLibraryDelete} ${asset.name}`} className="size-10 shrink-0 text-muted-foreground hover:text-destructive sm:size-8"><Trash2 className="size-4"/></Button></AlertDialogTrigger>
                  <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{t.imageLibraryDeleteTitle}</AlertDialogTitle><AlertDialogDescription>{fill(t.imageLibraryDeleteBody, { name: asset.name })}</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>{t.cancelAction}</AlertDialogCancel><AlertDialogAction className="bg-destructive text-white hover:bg-destructive/90" disabled={remove.isPending} onClick={(event) => { event.preventDefault(); remove.mutate(asset.id) }}>{remove.isPending && remove.variables === asset.id && <LoaderCircle aria-hidden="true" className="mr-1.5 size-3.5 animate-spin motion-reduce:animate-none"/>}{t.imageLibraryDelete}</AlertDialogAction></AlertDialogFooter></AlertDialogContent>
                </AlertDialog>}
              </div>
            </li>
          })}</ul>}

    <input ref={inputRef} type="file" multiple accept={IMAGE_ACCEPT} className="sr-only" tabIndex={-1} onChange={onFile} aria-label={t.imageLibraryUploadMany}/>
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" className="min-h-11 sm:h-7 sm:min-h-0" disabled={busy || full || selecting} onClick={() => inputRef.current?.click()}>{uploading ? <LoaderCircle aria-hidden="true" className="mr-1.5 size-3.5 animate-spin motion-reduce:animate-none"/> : <Upload aria-hidden="true" className="mr-1.5 size-3.5"/>}{progress ? fill(t.imageLibraryUploadProgress, { done: progress.done, total: progress.total }) : t.imageLibraryUploadMany}</Button>
      <PasteImageButton
        label={t.pasteImage}
        busy={pasting}
        disabled={busy || full || selecting}
        onClick={() => void handlePasteClick()}
        className="size-11 sm:size-7"
        iconClassName="size-3.5"
      />
      <Button type="button" variant={generating ? "secondary" : "outline"} size="sm" className="min-h-11 sm:h-7 sm:min-h-0" aria-expanded={generating} disabled={busy || full || selecting} onClick={() => { generate.reset(); setGenerating(!generating) }}><Sparkles aria-hidden="true" className="mr-1.5 size-3.5"/>{t.imageLibraryGenerate}</Button>
      <span className="ml-auto text-xs tabular-nums text-muted-foreground">{all.length}/{MEDIA_MAX_PER_USER}</span>
    </div>
    {progress && <Progress value={(progress.done / progress.total) * 100} aria-label={fill(t.imageLibraryUploadProgress, { done: progress.done, total: progress.total })}/>}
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

    {full && error !== t.imageLibraryLimitReached && <p className="text-xs text-muted-foreground">{t.imageLibraryLimitReached}</p>}
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    {report && <div role="alert" aria-labelledby={reportId} className="space-y-1.5 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs">
      <div className="flex items-start gap-2">
        <div id={reportId} className="min-w-0 flex-1 space-y-1">
          {report.skipped > 0 && <p>{fill(t.imageLibraryUploadSkipped, { count: report.skipped, room: report.room })}</p>}
          {report.failures.length > 0 && <p className="font-medium text-destructive">{t.imageLibraryUploadFailures}</p>}
        </div>
        <Button type="button" variant="ghost" size="icon" aria-label={t.imageLibraryReportDismiss} className="-m-1.5 size-8 shrink-0" onClick={() => setReport(null)}><X className="size-3.5"/></Button>
      </div>
      {report.failures.length > 0 && <ul className="space-y-0.5">{report.failures.map((failure, index) => <li key={`${failure.name}-${index}`} className="flex min-w-0 gap-1.5"><span className="truncate font-medium" title={failure.name}>{failure.name}</span><span className="shrink-0 text-muted-foreground">·</span><span className="min-w-0 text-muted-foreground">{failure.reason}</span></li>)}</ul>}
    </div>}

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
