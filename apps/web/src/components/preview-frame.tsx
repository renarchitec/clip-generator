import type { ReactNode } from 'react'

export function PreviewFrame({
  stage,
  sidebar,
}: {
  stage: ReactNode
  sidebar?: ReactNode
}) {
  return (
    <div
      data-preview-layout="tiktok"
      className="flex h-dvh w-screen flex-col overflow-hidden bg-black text-white md:h-[min(92dvh,880px)] md:w-[min(95vw,1160px)] md:flex-row md:bg-[#121214]"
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
