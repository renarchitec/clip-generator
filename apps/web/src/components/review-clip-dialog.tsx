import { useState } from "react"
import { BrollImagePreview } from "@/components/broll-image-preview"
import { BrollTools } from "@/components/broll-tools"
import { MediaSourcePicker, useSplitText } from "@/components/media-source-picker"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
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
  const [customLabel, setCustomLabel] = useState(isEditing && Boolean(initialClip.label.trim()))
  const valid = isValidClipSource(draft)

  return (
    <>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-4 sm:px-0 sm:pb-0">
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
          <div className="grid grid-cols-2 gap-2">
            {(["startSec", "endSec"] as const).map((field) => (
              <label
                key={field}
                className="block space-y-1 text-xs font-medium text-muted-foreground"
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
              label: src.label || prev.label || "",
            }))
          }
        />
      </div>
      <ResponsiveDialogFooter className="border-t border-border/60 px-4 pt-3 sm:border-t-0 sm:px-0 sm:pt-2">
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
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent desktopClassName="sm:max-w-lg">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle className="truncate pr-6">
            {title}
          </ResponsiveDialogTitle>
        </ResponsiveDialogHeader>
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
