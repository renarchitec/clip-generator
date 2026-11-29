import { ImageIcon, UserRound, Video } from "lucide-react"
import { useSplitText } from "@/components/media-source-picker"
import { useT } from "@/lib/i18n"
import { panelImage } from "@/lib/panel-images"
import type { SplitPanelFit, SplitScreenConfig } from "@/lib/split-screen"
import type { WorkspaceLayoutSpec } from "@/lib/workspace-layout"

type Props = {
  layout: WorkspaceLayoutSpec
  splitScreen: SplitScreenConfig
}

export function useWorkspaceLayoutLabel(layout: WorkspaceLayoutSpec): string {
  const t = useT()
  const st = useSplitText()

  switch (layout.kind) {
    case "three_panel":
      return `${layout.aspectRatio} · ${st.threePanels} · ${layout.proportionLabel ?? "25/50/25"}`
    case "two_panel":
      return `${layout.aspectRatio} · ${st.twoPanels} · ${layout.proportionLabel ?? layout.ratio ?? "50:50"}`
    case "two_speakers":
      return `${layout.aspectRatio} · ${t.twoSpeakers}`
    case "facecam":
      return `${layout.aspectRatio} · ${t.facecam}`
    case "center_crop":
      return `${layout.aspectRatio} · ${t.centerCrop}`
    case "face_tracking":
      return `${layout.aspectRatio} · ${t.faceTracking}`
    case "blurred_fill":
      return `${layout.aspectRatio} · ${t.blurredFill}`
    case "black_bars":
      return `${layout.aspectRatio} · ${t.blackBars}`
    case "landscape":
      return `${layout.aspectRatio} · ${st.landscape}`
  }
}

function CornerBrackets({ className = "inset-2.5" }: { className?: string }) {
  return (
    <div aria-hidden="true" className={`pointer-events-none absolute ${className}`}>
      <span className="absolute left-0 top-0 h-2.5 w-2.5 border-l border-t border-white/35" />
      <span className="absolute right-0 top-0 h-2.5 w-2.5 border-r border-t border-white/35" />
      <span className="absolute bottom-0 left-0 h-2.5 w-2.5 border-b border-l border-white/35" />
      <span className="absolute bottom-0 right-0 h-2.5 w-2.5 border-b border-r border-white/35" />
    </div>
  )
}

function TwoPanelSlot({
  title,
  meta,
  fit,
  emphasize = false,
  imageMediaId,
  imageAlt,
}: {
  title: string
  meta?: string
  fit?: SplitPanelFit
  emphasize?: boolean
  imageMediaId?: string
  imageAlt?: string
}) {
  const st = useSplitText()
  const fitLabel = fit === "contain_blur" ? st.contain_blur : st.cover

  return (
    <div
      className={`relative flex size-full flex-col items-center justify-center overflow-hidden px-2.5 text-center ${
        emphasize
          ? "bg-[linear-gradient(160deg,#27272a_0%,#18181b_100%)]"
          : "bg-[linear-gradient(160deg,#1c1c21_0%,#111114_100%)]"
      }`}
    >
      {imageMediaId && (
        <>
          {fit === "contain_blur" ? (
            <>
              <img
                src={`/api/media/${encodeURIComponent(imageMediaId)}/file`}
                alt=""
                aria-hidden="true"
                className="absolute inset-0 size-full scale-110 object-cover opacity-45 blur-md"
              />
              <img
                src={`/api/media/${encodeURIComponent(imageMediaId)}/file`}
                alt={imageAlt || title}
                className="absolute inset-2 m-auto max-h-[calc(100%-1rem)] max-w-[calc(100%-1rem)] rounded-[3px] object-contain shadow-sm"
              />
            </>
          ) : (
            <img
              src={`/api/media/${encodeURIComponent(imageMediaId)}/file`}
              alt={imageAlt || title}
              className="absolute inset-0 size-full object-cover opacity-75"
            />
          )}
          <div aria-hidden="true" className="absolute inset-0 bg-black/35" />
        </>
      )}

      {!imageMediaId && fit === "contain_blur" && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-3 top-1/2 h-[54%] -translate-y-1/2 rounded-[4px] border border-white/15 bg-white/[0.06]"
        />
      )}

      <div className="relative z-[1] flex flex-col items-center gap-0.5">
        <span className="text-[11px] font-semibold tracking-[-0.01em] text-zinc-100 drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]">
          {title}
        </span>
        <span className="font-mono text-[9px] text-zinc-300/90 drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]">
          {meta ? `${meta} · ${fitLabel}` : fitLabel}
        </span>
      </div>
    </div>
  )
}

export function WorkspaceLayoutPreview({ layout, splitScreen }: Props) {
  const t = useT()
  const st = useSplitText()

  if (layout.kind === "three_panel") {
    const topImage = panelImage(splitScreen, "top")
    const bottomImage = panelImage(splitScreen, "bottom")
    const topPct = layout.topPct ?? 25
    const bottomPct = layout.bottomPct ?? 25
    const middlePct = layout.middlePct ?? Math.max(20, 100 - topPct - bottomPct)
    const renderImageSlot = (
      side: "top" | "bottom",
      image: ReturnType<typeof panelImage>,
      label: string,
      pct: number,
    ) => {
      const compact = pct <= 16
      return (
        <div
          style={{ height: `${pct}%` }}
          className={`relative flex w-full items-center justify-center overflow-hidden bg-zinc-900/95 ${
            side === "top" ? "border-b border-white/15" : "border-t border-white/15"
          }`}
        >
          {image?.mediaId ? (
            <>
              <img
                src={`/api/media/${encodeURIComponent(image.mediaId)}/file`}
                alt={image.label || label}
                className="size-full object-cover"
              />
              <span className="pointer-events-none absolute bottom-1 right-1.5 rounded bg-black/65 px-1.5 py-0.5 font-mono text-[9px] text-zinc-200">
                {label} · {pct}%
              </span>
            </>
          ) : (
            <div className={`flex items-center px-2 text-center ${compact ? "flex-row gap-1.5" : "flex-col gap-0.5"}`}>
              <ImageIcon aria-hidden="true" className="size-3.5 shrink-0 text-zinc-400" />
              <span className="text-[10px] font-medium text-zinc-300">{label}</span>
              <span className="font-mono text-[9px] text-zinc-400">{pct}%</span>
            </div>
          )}
        </div>
      )
    }

    return (
      <div
        data-testid="workspace-layout-preview"
        data-layout-kind="three_panel"
        className="absolute inset-0 flex flex-col bg-zinc-950 select-none"
      >
        {renderImageSlot("top", topImage, st.topImage, topPct)}
        <div
          style={{ height: `${middlePct}%` }}
          className="relative flex w-full flex-col items-center justify-start overflow-hidden bg-[linear-gradient(160deg,#27272a_0%,#141418_100%)] px-3 pt-3.5 text-center"
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-5 bg-gradient-to-b from-black/60 to-transparent"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-gradient-to-t from-black/60 to-transparent"
          />
          <CornerBrackets className="inset-3 opacity-60" />
          <span className="text-[11px] font-semibold text-zinc-100">{st.mainVideo}</span>
          <span className="mt-0.5 font-mono text-[9px] text-zinc-400">{middlePct}%</span>
        </div>
        {renderImageSlot("bottom", bottomImage, st.bottomImage, bottomPct)}
      </div>
    )
  }

  if (layout.kind === "two_panel") {
    const topPct = layout.topPct ?? Math.round((layout.topFraction ?? 0.5) * 100)
    const bottomPct = layout.bottomPct ?? 100 - topPct
    const firstBrollImage = splitScreen.clips.find(
      (clip) => clip.mediaType === "image" && clip.mediaId,
    )
    const brollMeta = (pct: number) =>
      splitScreen.clips.length > 0
        ? `${pct}% · ${splitScreen.clips.length}`
        : `${pct}%`
    const topIsBroll = Boolean(layout.swap)

    return (
      <div
        data-testid="workspace-layout-preview"
        data-layout-kind="two_panel"
        className="absolute inset-0 flex flex-col bg-zinc-950 select-none"
      >
        <div className="relative w-full" style={{ height: `${topPct}%` }}>
          <TwoPanelSlot
            title={topIsBroll ? st.broll : st.mainVideo}
            meta={topIsBroll ? brollMeta(topPct) : `${topPct}%`}
            fit={topIsBroll ? layout.secondaryFit : layout.primaryFit}
            emphasize={!topIsBroll}
            imageMediaId={topIsBroll ? firstBrollImage?.mediaId : undefined}
            imageAlt={topIsBroll ? firstBrollImage?.label : undefined}
          />
        </div>
        <div
          aria-hidden="true"
          className="h-px w-full shrink-0 bg-white/35"
        />
        <div className="relative w-full flex-1" style={{ height: `${bottomPct}%` }}>
          <TwoPanelSlot
            title={topIsBroll ? st.mainVideo : st.broll}
            meta={topIsBroll ? `${bottomPct}%` : brollMeta(bottomPct)}
            fit={topIsBroll ? layout.primaryFit : layout.secondaryFit}
            emphasize={topIsBroll}
            imageMediaId={!topIsBroll ? firstBrollImage?.mediaId : undefined}
            imageAlt={!topIsBroll ? firstBrollImage?.label : undefined}
          />
        </div>
      </div>
    )
  }

  if (layout.kind === "two_speakers") {
    return (
      <div
        data-testid="workspace-layout-preview"
        data-layout-kind="two_speakers"
        className="absolute inset-0 flex flex-col bg-zinc-950 select-none"
      >
        {[
          { label: st.speakerTop, tone: "bg-[linear-gradient(160deg,#25252b_0%,#141418_100%)]" },
          { label: st.speakerBottom, tone: "bg-[linear-gradient(160deg,#1e1e24_0%,#111115_100%)]" },
        ].map((panel, index) => (
          <div
            key={panel.label}
            className={`relative flex h-1/2 w-full flex-col items-center justify-center gap-1.5 ${panel.tone} ${
              index === 0 ? "border-b border-white/25" : ""
            }`}
          >
            <CornerBrackets className="inset-3 opacity-55" />
            <span className="grid size-8 place-items-center rounded-full border border-white/15 bg-white/[0.06] text-zinc-300">
              <UserRound aria-hidden="true" className="size-4" />
            </span>
            <span className="text-[11px] font-semibold text-zinc-100">{panel.label}</span>
          </div>
        ))}
      </div>
    )
  }

  if (layout.kind === "facecam") {
    const topPct = (layout.topFraction ?? 0.4375) * 100
    return (
      <div
        data-testid="workspace-layout-preview"
        data-layout-kind="facecam"
        className="absolute inset-0 flex flex-col bg-zinc-950 select-none"
      >
        <div
          className="relative flex w-full flex-col items-center justify-center gap-1.5 border-b border-white/25 bg-[linear-gradient(160deg,#26262c_0%,#16161b_100%)]"
          style={{ height: `${topPct}%` }}
        >
          <CornerBrackets className="inset-x-6 inset-y-4 opacity-70" />
          <span className="grid size-8 place-items-center rounded-full border border-white/15 bg-white/[0.06] text-zinc-200">
            <Video aria-hidden="true" className="size-3.5" />
          </span>
          <span className="text-[11px] font-semibold text-zinc-100">{st.facecamPanel}</span>
        </div>
        <div className="relative flex flex-1 flex-col items-center justify-center bg-[linear-gradient(160deg,#1a1a20_0%,#101014_100%)] px-3 text-center">
          <CornerBrackets className="inset-3 opacity-40" />
          <span className="text-xs font-semibold text-zinc-100">{st.gameplayPanel}</span>
          <span className="mt-0.5 font-mono text-[9px] text-zinc-400">1:1</span>
        </div>
      </div>
    )
  }

  if (layout.kind === "blurred_fill" || layout.kind === "black_bars") {
    const isBlur = layout.kind === "blurred_fill"
    const bandHeight = layout.videoBandHeightPct ?? 31.64
    return (
      <div
        data-testid="workspace-layout-preview"
        data-layout-kind={layout.kind}
        className={`absolute inset-0 flex items-center justify-center overflow-hidden select-none ${
          isBlur
            ? "bg-[radial-gradient(ellipse_at_50%_20%,#3f3f46_0%,#18181b_55%,#09090b_100%)]"
            : "bg-black"
        }`}
      >
        {isBlur && (
          <>
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 bg-[linear-gradient(180deg,rgba(255,255,255,0.08)_0%,rgba(255,255,255,0.02)_26%,rgba(0,0,0,0.18)_50%,rgba(255,255,255,0.02)_74%,rgba(255,255,255,0.07)_100%)] backdrop-blur-xs"
            />
            <span className="pointer-events-none absolute top-[11%] font-mono text-[9px] uppercase tracking-wider text-zinc-300/75">
              {t.blurredFill}
            </span>
          </>
        )}
        {!isBlur && (
          <span className="pointer-events-none absolute top-[11%] font-mono text-[9px] uppercase tracking-wider text-zinc-500">
            {t.blackBars}
          </span>
        )}
        <div
          className="relative z-[1] flex w-full flex-col items-center justify-center border-y border-white/25 bg-[linear-gradient(155deg,#27272a_0%,#16161a_100%)] px-2 text-center shadow-md"
          style={{ height: `${bandHeight}%` }}
        >
          <span className="text-[11px] font-semibold text-zinc-100">{st.mainVideo}</span>
          <span className="font-mono text-[9px] text-zinc-400">16:9</span>
        </div>
      </div>
    )
  }

  if (layout.kind === "face_tracking") {
    return (
      <div
        data-testid="workspace-layout-preview"
        data-layout-kind="face_tracking"
        className="absolute inset-0 flex flex-col items-center justify-center bg-[linear-gradient(160deg,#25252b_0%,#121216_100%)] px-3 text-center select-none"
      >
        <div
          aria-hidden="true"
          className="pointer-events-none relative mb-2 grid size-16 place-items-center rounded-lg border border-dashed border-white/35 bg-white/[0.04]"
        >
          <CornerBrackets className="-inset-1" />
          <UserRound className="size-6 text-zinc-300" />
        </div>
        <span className="text-xs font-semibold text-zinc-100">{t.faceTracking}</span>
        <span className="mt-0.5 font-mono text-[9px] text-zinc-400">{st.mainVideo}</span>
      </div>
    )
  }

  if (layout.kind === "landscape") {
    return (
      <div
        data-testid="workspace-layout-preview"
        data-layout-kind="landscape"
        className="absolute inset-0 flex flex-col items-center justify-center bg-[linear-gradient(160deg,#25252b_0%,#121216_100%)] px-4 text-center select-none"
      >
        <CornerBrackets className="inset-3 opacity-60" />
        <span className="text-xs font-semibold text-zinc-100">{st.mainVideo}</span>
        <span className="mt-0.5 font-mono text-[10px] text-zinc-400">16:9 · {st.landscape}</span>
      </div>
    )
  }

  // center_crop (9:16 or 1:1)
  return (
    <div
      data-testid="workspace-layout-preview"
      data-layout-kind="center_crop"
      className="absolute inset-0 flex flex-col items-center justify-center bg-[linear-gradient(160deg,#26262c_0%,#131317_100%)] px-3 text-center select-none"
    >
      <CornerBrackets className="inset-3 opacity-65" />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-4 left-1.5 border-l border-dashed border-white/20"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-4 right-1.5 border-r border-dashed border-white/20"
      />
      <span className="text-xs font-semibold text-zinc-100">{st.mainVideo}</span>
      <span className="mt-0.5 font-mono text-[9px] text-zinc-400">{t.centerCrop}</span>
    </div>
  )
}
