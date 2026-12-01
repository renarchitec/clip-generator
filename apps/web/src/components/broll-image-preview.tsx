import { Maximize2, X } from "lucide-react"
import { mediaFileUrl } from "@/lib/api"
import { cn } from "@/lib/utils"
import { Button } from "./ui/button"
import {
  ResponsiveDialog,
  ResponsiveDialogClose,
  ResponsiveDialogContent,
  ResponsiveDialogTitle,
  ResponsiveDialogTrigger,
} from "./ui/responsive-dialog"
import { useSplitText } from "./media-source-picker"

export function BrollImagePreview({
  mediaId,
  label,
  thumbnailClassName,
}: {
  mediaId: string
  label: string
  thumbnailClassName: string
}) {
  const t = useSplitText()
  const src = mediaFileUrl(mediaId)
  const alt = label || t.image
  const action = label ? `${t.previewImage}: ${label}` : t.previewImage

  return (
    <ResponsiveDialog>
      <ResponsiveDialogTrigger asChild>
        <button
          type="button"
          aria-label={action}
          className="relative inline-flex max-w-full rounded align-middle transition-shadow hover:ring-2 hover:ring-ring/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background active:ring-2 active:ring-ring/70"
        >
          <img
            src={src}
            alt={alt}
            width={16}
            height={9}
            className={cn("rounded", thumbnailClassName)}
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-0.5 right-0.5 grid size-4 place-items-center rounded-sm bg-black/75 text-white"
          >
            <Maximize2 className="size-2.5" />
          </span>
        </button>
      </ResponsiveDialogTrigger>
      <ResponsiveDialogContent
        aria-describedby={undefined}
        className="flex w-[calc(100%-2rem)] max-w-[1600px] flex-col gap-0 overflow-hidden p-0 sm:p-0"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-card px-4 py-3 sm:px-5">
          <ResponsiveDialogTitle className="min-w-0 truncate font-display text-base font-medium tracking-[-.01em] sm:text-lg">
            {alt}
          </ResponsiveDialogTitle>
          <ResponsiveDialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              className="size-10 shrink-0 px-0"
              aria-label={t.close}
            >
              <X aria-hidden="true" className="size-4" />
            </Button>
          </ResponsiveDialogClose>
        </div>
        <div className="flex h-[min(78dvh,1080px)] min-h-0 items-center justify-center overflow-hidden bg-muted p-3 sm:p-6">
          <img src={src} alt={alt} width={16} height={9} className="size-full object-contain" />
        </div>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
