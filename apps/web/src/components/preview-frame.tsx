import type { ReactNode } from 'react'
import type { AspectRatio } from '@/lib/api'
import { cn } from '@/lib/utils'

// Portrait and square clips size the desktop stage to the video so there are no side bars.
// Landscape keeps the fixed-width stage; fitting 16:9 to the full height would overflow most screens.
const FIT_STAGE: Partial<Record<AspectRatio, string>> = {
  '9:16': 'md:aspect-[9/16]',
  '1:1': 'md:aspect-square',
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
  const fit = aspectRatio ? FIT_STAGE[aspectRatio] : undefined
  return (
    <div
      data-preview-layout="tiktok"
      className={cn(
        'flex h-dvh w-screen flex-col overflow-hidden bg-black text-white md:h-[min(92dvh,880px)] md:flex-row md:bg-[#121214]',
        fit ? 'md:w-auto md:max-w-[95vw]' : 'md:w-[min(95vw,1160px)]',
      )}
    >
      <div
        data-preview-stage="video"
        className={cn(
          'relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden bg-black',
          fit && cn('md:h-full md:flex-none md:max-w-[calc(95vw-390px)] lg:max-w-[calc(95vw-440px)]', fit),
        )}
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
