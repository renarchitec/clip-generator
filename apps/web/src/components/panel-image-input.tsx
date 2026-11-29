import { useId, useRef } from "react"
import { useMutation } from "@tanstack/react-query"
import { ImageIcon, LoaderCircle, Upload } from "lucide-react"
import { uploadMedia } from "@/lib/api"
import { Button } from "./ui/button"
import { useSplitText } from "./media-source-picker"

export function PanelImageInput({
  label,
  name,
  mediaId,
  select,
}: {
  label: string
  name?: string
  mediaId?: string
  select: (id: string, name: string) => void
}) {
  const t = useSplitText()
  const inputId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const upload = useMutation({ mutationFn: (file: File) => uploadMedia(file) })
  const invalidType = Boolean(upload.data && !upload.data.mimeType.startsWith("image/"))
  const hasError = upload.isError || invalidType

  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex items-center gap-2.5 rounded-lg border border-border bg-secondary/35 p-2">
        <div className="relative grid size-10 shrink-0 place-items-center overflow-hidden rounded-md border border-border/80 bg-background">
          {mediaId ? (
            <img
              src={`/api/media/${encodeURIComponent(mediaId)}/file`}
              alt={name || label}
              className="size-full object-cover"
            />
          ) : (
            <ImageIcon aria-hidden="true" className="size-4 text-muted-foreground" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <label htmlFor={inputId} className="block text-xs font-medium text-foreground">
            {label}
          </label>
          <p
            role="status"
            className={`truncate text-[11px] ${hasError ? "text-destructive" : "text-muted-foreground"}`}
          >
            {upload.isPending
              ? t.working
              : hasError
                ? t.failed
                : name || t.noImageSelected}
          </p>
        </div>
        <input
          ref={inputRef}
          id={inputId}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          disabled={upload.isPending}
          className="sr-only"
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ""
            if (file) {
              upload.mutate(file, {
                onSuccess: (asset) => {
                  if (asset.mimeType.startsWith("image/")) select(asset.id, asset.name || file.name)
                },
              })
            }
          }}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={upload.isPending}
          onClick={() => inputRef.current?.click()}
          className="h-8 shrink-0 gap-1.5 px-2.5 text-xs"
        >
          {upload.isPending ? (
            <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
          ) : (
            <Upload aria-hidden="true" className="size-3.5" />
          )}
          {name ? t.changeImage : t.chooseImage}
        </Button>
      </div>
    </div>
  )
}
