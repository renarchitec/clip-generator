import { ClipboardPaste, LoaderCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

type PasteImageButtonProps = {
  label: string
  busy?: boolean
  disabled?: boolean
  onClick: () => void
  className?: string
  iconClassName?: string
}

export function PasteImageButton({
  label,
  busy = false,
  disabled = false,
  onClick,
  className,
  iconClassName,
}: PasteImageButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="icon"
          disabled={disabled || busy}
          aria-label={label}
          onClick={onClick}
          className={cn("shrink-0", className)}
        >
          {busy ? (
            <LoaderCircle
              aria-hidden="true"
              className={cn("size-4 animate-spin motion-reduce:animate-none", iconClassName)}
            />
          ) : (
            <ClipboardPaste
              aria-hidden="true"
              className={cn("size-4", iconClassName)}
            />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}
