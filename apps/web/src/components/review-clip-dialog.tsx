import { useState } from "react"
import { X } from "lucide-react"
import { BrollImagePreview } from "@/components/broll-image-preview"
import { BrollTools } from "@/components/broll-tools"
import { MediaSourcePicker, useSplitText } from "@/components/media-source-picker"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  ResponsiveDialog,
  ResponsiveDialogClose,
  ResponsiveDialogContent,
  ResponsiveDialogFooter,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { isValidClipSource } from "@/lib/review-image"
import type { SplitScreenClipSource } from "@/lib/split-screen"

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  fallbackLabel?: string
  durationSec: number
  initialClip: SplitScreenClipSource
  isEditing: boolean
  onSave: (clip: SplitScreenClipSource) => void
  onDelete?: () => void
}

function ReviewClipForm({
  fallbackLabel,
  durationSec,
  initialClip,
  isEditing,
  onSave,
  onDelete,
  onClose,
}: Omit<Props, "open" | "onOpenChange" | "title"> & { onClose: () => void }) {
  const st = useSplitText()
  const [draft, setDraft] = useState<SplitScreenClipSource>(initialClip)
  const [customLabel, setCustomLabel] = useState(
    isEditing && Boolean(initialClip.label.trim()),
  )
  const valid = isValidClipSource(draft)

  return (
    <>
      <div className="min-h-0 min-w-0 flex-1 space-y-3.5 overflow-x-hidden overflow-y-auto px-4 py-4 sm:px-5">
        <MediaSourcePicker
          allowImages
          value={draft}
          onChange={(src) =>
            setDraft((prev) => ({
              ...prev,
              ...src,
              label: customLabel ? prev.label : src.label || "",
            }))
          }
        />
        <label className="block space-y-1 text-xs font-medium text-muted-foreground">
          <span>{st.topic}</span>
          <Input
            value={draft.label}
            maxLength={120}
            placeholder={fallbackLabel || st.broll}
            onChange={(event) => {
              setCustomLabel(Boolean(event.target.value.trim()))
              setDraft((prev) => ({ ...prev, label: event.target.value }))
            }}
          />
        </label>
        {draft.mediaType === "image" && draft.mediaId && (
          <BrollImagePreview
            mediaId={draft.mediaId}
            label={draft.label || st.image}
            thumbnailClassName="h-20 max-w-full object-contain"
          />
        )}
        {draft.mediaType !== "image" && (
          <div className="grid grid-cols-2 gap-2.5">
            {(["startSec", "endSec"] as const).map((field) => (
              <label
                key={field}
                className="block min-w-0 space-y-1 text-xs font-medium text-muted-foreground"
              >
                <span>{field === "startSec" ? st.start : st.end}</span>
                <Input
                  type="number"
                  min={0}
                  step="any"
                  value={draft[field] ?? ""}
                  onChange={(event) =>
                    setDraft((prev) => ({
                      ...prev,
                      [field]:
                        event.target.value === ""
                          ? undefined
                          : Number(event.target.value),
                    }))
                  }
                />
              </label>
            ))}
          </div>
        )}
        <BrollTools
          source={draft}
          duration={durationSec}
          select={(src) =>
            setDraft((prev) => ({
              ...prev,
              ...src,
              label: customLabel ? prev.label : src.label || prev.label || "",
            }))
          }
        />
      </div>
      <ResponsiveDialogFooter className="shrink-0 border-t border-border bg-card px-4 py-3 sm:px-5">
        {isEditing && onDelete && (
          <Button
            type="button"
            variant="ghost"
            className="text-destructive hover:text-destructive sm:mr-auto"
            onClick={() => {
              onDelete()
              onClose()
            }}
          >
            {st.remove}
          </Button>
        )}
        <Button type="button" variant="outline" onClick={onClose}>
          {st.reviewCancel}
        </Button>
        <Button
          type="button"
          data-testid="review-clip-save"
          disabled={!valid}
          onClick={() => {
            onSave({
              ...draft,
              label: draft.label.trim() || fallbackLabel || st.broll,
            })
            onClose()
          }}
        >
          {isEditing ? st.reviewSaveClip : st.reviewAttachClip}
        </Button>
      </ResponsiveDialogFooter>
    </>
  )
}

export function ReviewClipDialog({
  open,
  onOpenChange,
  title,
  fallbackLabel,
  durationSec,
  initialClip,
  isEditing,
  onSave,
  onDelete,
}: Props) {
  const st = useSplitText()

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent
        className="flex max-h-[90dvh] w-[calc(100%-2rem)] max-w-lg flex-col gap-0 overflow-hidden p-0 sm:p-0"
        mobileClassName="pb-0"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
          <div className="min-w-0 flex-1">
            <ResponsiveDialogTitle className="truncate text-base font-semibold leading-snug">
              {title}
            </ResponsiveDialogTitle>
          </div>
          <ResponsiveDialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="shrink-0"
              aria-label={st.close}
            >
              <X aria-hidden="true" className="size-4" />
            </Button>
          </ResponsiveDialogClose>
        </div>
        {open && (
          <ReviewClipForm
            key={`${initialClip.id}-${isEditing ? "edit" : "add"}`}
            fallbackLabel={fallbackLabel}
            durationSec={durationSec}
            initialClip={initialClip}
            isEditing={isEditing}
            onSave={onSave}
            onDelete={onDelete}
            onClose={() => onOpenChange(false)}
          />
        )}
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
