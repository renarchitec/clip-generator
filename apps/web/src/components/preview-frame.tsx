import type { ReactNode } from 'react'
import type { AspectRatio } from '@/lib/api'
import { cn } from '@/lib/utils'

// Portrait and square clips size the desktop frame to video + sidebar so the stage has no side bars.
// Landscape keeps the fixed-width frame; fitting 16:9 to the full height would overflow most screens.
// The width must be explicit: the dialog is fixed at left-1/2, so a shrink-to-fit frame only gets
// half the viewport and clips the sidebar. Stage width = frame height (min(92dvh,880px)) × ratio.
const FIT_FRAME: Partial<Record<AspectRatio, string>> = {
  '9:16': 'md:w-[min(95vw,calc(min(92dvh,880px)*9/16+390px))] lg:w-[min(95vw,calc(min(92dvh,880px)*9/16+440px))]',
  '1:1': 'md:w-[min(95vw,calc(min(92dvh,880px)+390px))] lg:w-[min(95vw,calc(min(92dvh,880px)+440px))]',
}

export function PreviewFrame({
  stage,
  sidebar,
  aspectRatio,
}: {
  stage: ReactNode
  sidebar?: ReactNode
  aspectRatio?: AspectRatio
}) {
  const fit = sidebar && aspectRatio ? FIT_FRAME[aspectRatio] : undefined
  return (
    <div
      data-preview-layout="tiktok"
      className={cn(
        'flex h-dvh w-screen flex-col overflow-hidden bg-black text-white md:h-[min(92dvh,880px)] md:flex-row md:bg-[#121214]',
        fit ?? 'md:w-[min(95vw,1160px)]',
      )}
    >
      <div
        data-preview-stage="video"
        className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden bg-black"
      >
        {stage}
      </div>
      {sidebar && (
        <aside
          data-preview-details
          className="hidden min-h-0 shrink-0 flex-col border-l border-white/10 bg-[#121214] text-white md:flex md:w-[390px] lg:w-[440px]"
        >
          {sidebar}
        </aside>
      )}
    </div>
  )
}
