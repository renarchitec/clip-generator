import { PanelImageInput } from './panel-image-input'
import { panelImage, type PanelSide } from '@/lib/panel-images'
import {
  applyThreePanelFrame,
  applyThreePanelPcts,
  applyTwoPanelTopPct,
  defaultSplit,
  isDefaultThreePanelFrame,
  resolveSplitSyncOffset,
  resolveThreePanelFits,
  resolveThreePanelFrames,
  resolveThreePanelPcts,
  resolveTwoPanelPcts,
  SPLIT_PANEL_PAN_LIMIT,
  SPLIT_PANEL_ZOOM_MAX,
  SPLIT_PANEL_ZOOM_MIN,
  SPLIT_THREE_PANEL_MAX_SIDE_PCT,
  SPLIT_THREE_PANEL_MIN_SIDE_PCT,
  SPLIT_TWO_PANEL_MAX_PCT,
  SPLIT_TWO_PANEL_MIN_PCT,
  type ThreePanelFrame,
} from '@/lib/split-screen'
import { RotateCcw } from "lucide-react"
import { BrollImagePreview } from "./broll-image-preview"
import { BrollTools } from "./broll-tools"
import { SplitChoice } from "./split-choice"
import { SplitSyncOffsetControl } from "./split-sync-offset-control"
import { useState, type ReactNode } from "react"
import { Button } from "./ui/button"
import { Switch } from "./ui/switch"
import { Slider } from "./ui/slider"
import { Input } from "./ui/input"
import { Badge } from "./ui/badge"
import { MediaSourcePicker, useSplitText } from "./media-source-picker"
import { isValidClipSource } from "@/lib/review-image"
import {
  clipColor,
  type PrimaryMediaSource,
  type SplitScreenConfig,
  type SplitScreenClipSource,
} from "@/lib/split-screen"

let fallbackClipCounter = 0

function nextSplitClipId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `b-${Date.now()}-${++fallbackClipCounter}`
}
/** Tiny portrait preview of a layout, drawn in the choice's inherited text color. */
function SplitLayoutDiagram({
  variant,
  topFraction = 0.5,
  threeTopPct = 25,
  threeBottomPct = 25,
}: {
  variant: "legacy" | "three_panel"
  topFraction?: number
  threeTopPct?: number
  threeBottomPct?: number
}) {
  const seam = Math.min(0.8, Math.max(0.2, topFraction)) * 100
  const middlePct = Math.max(20, 100 - threeTopPct - threeBottomPct)
  return (
    <span
      aria-hidden="true"
      className="relative block h-7 w-4 shrink-0 overflow-hidden rounded-[3px] border border-current/45 bg-current/5"
    >
      {variant === "legacy" ? (
        <>
          <span
            className="absolute inset-x-0 top-0 bg-current/10"
            style={{ height: `${seam}%` }}
          />
          <span
            className="absolute inset-x-0 bottom-0 bg-current/25"
            style={{ top: `${seam}%` }}
          />
          <span
            className="absolute inset-x-0 h-px -translate-y-1/2 bg-current/75"
            style={{ top: `${seam}%` }}
          />
        </>
      ) : (
        <>
          <span
            className="absolute inset-x-0 top-0 bg-current/15"
            style={{ height: `${threeTopPct}%` }}
          />
          <span
            className="absolute inset-x-0 bg-current/30"
            style={{ top: `${threeTopPct}%`, height: `${middlePct}%` }}
          >
            <span className="absolute inset-x-0 top-0 h-1/4 bg-gradient-to-b from-black/40 to-transparent" />
            <span className="absolute inset-x-0 bottom-0 h-1/4 bg-gradient-to-t from-black/40 to-transparent" />
            <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 border-y-[2px] border-l-[3px] border-y-transparent border-l-current opacity-70" />
          </span>
          <span
            className="absolute inset-x-0 bottom-0 bg-current/15"
            style={{ height: `${threeBottomPct}%` }}
          />
          {[threeTopPct, threeTopPct + middlePct].map((top) => (
            <span
              key={top}
              className="absolute inset-x-0 h-px bg-current/70"
              style={{ top: `${top}%` }}
            />
          ))}
        </>
      )}
    </span>
  )
}

function Options<K extends string>({
  title,
  options,
  value,
  change,
}: {
  title: string
  options: readonly (readonly [K, ReactNode])[]
  value: K
  change: (v: K) => void
}) {
  return (
    <fieldset>
      <legend className="mb-1 text-xs font-medium">{title}</legend>
      <div className="flex flex-wrap gap-1">
        {options.map(([k, label]) => (
          <SplitChoice selected={k === value} key={k} onClick={() => change(k)}>
            {label}
          </SplitChoice>
        ))}
      </div>
    </fieldset>
  )
}
function BannerFrameControls({
  value,
  side,
  title,
  onChange,
}: {
  value: SplitScreenConfig
  side: "top" | "bottom"
  title: string
  onChange: (v: SplitScreenConfig) => void
}) {
  const t = useSplitText()
  const frame = resolveThreePanelFrames(value)[side]
  const set = (p: Partial<ThreePanelFrame>) => onChange(applyThreePanelFrame(value, side, p))
  const signed = (n: number) => (n > 0 ? `+${n}` : `${n}`)
  const rows = [
    ["zoom", t.bannerZoom, SPLIT_PANEL_ZOOM_MIN, SPLIT_PANEL_ZOOM_MAX, 0.05, `${frame.zoom.toFixed(2)}×`],
    ["panX", t.bannerPanX, -SPLIT_PANEL_PAN_LIMIT, SPLIT_PANEL_PAN_LIMIT, 1, signed(frame.panX)],
    ["panY", t.bannerPanY, -SPLIT_PANEL_PAN_LIMIT, SPLIT_PANEL_PAN_LIMIT, 1, signed(frame.panY)],
  ] as const
  return (
    <fieldset
      data-testid={`banner-frame-${side}`}
      className="space-y-2 rounded-lg border border-border bg-secondary/25 p-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <legend className="text-xs font-medium text-foreground">{t.bannerFrame}</legend>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="h-6 gap-1 px-1.5 text-[11px]"
          title={t.resetBannerFrame}
          aria-label={`${title}: ${t.resetBannerFrame}`}
          disabled={isDefaultThreePanelFrame(frame)}
          onClick={() => set({ zoom: 1, panX: 0, panY: 0 })}
        >
          <RotateCcw aria-hidden="true" className="size-3" />
          {t.resetFrameShort}
        </Button>
      </div>
      {rows.map(([key, label, min, max, step, readout]) => (
        <div key={key} className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">{label}</span>
            <span className="font-mono text-[11px] tabular-nums">{readout}</span>
          </div>
          <Slider
            aria-label={`${title}: ${label}`}
            min={min}
            max={max}
            step={step}
            value={[frame[key]]}
            onValueChange={([n]) => set({ [key]: n })}
          />
        </div>
      ))}
    </fieldset>
  )
}

export function SplitScreenPanel({
  value: v,
  onChange,
  targetDurationSec,
  summaries,
  selectImage,
}: {
  value: SplitScreenConfig
  onChange: (v: SplitScreenConfig) => void
  selectImage:(side:PanelSide,id:string,name:string)=>void
  targetDurationSec:number
  summaries?: Record<string, string> | null
}) {
  const t = useSplitText(),
    [adding, setAdding] = useState(false),
    [source, setSource] = useState<PrimaryMediaSource & Pick<SplitScreenClipSource,"startSec"|"endSec">>({ kind: "url" })
  const [legacy, setLegacy] = useState(defaultSplit)
  const [three, setThree] = useState<SplitScreenConfig>({
    ...defaultSplit,
    layout: "three_panel",
    primaryFit: "cover",
    secondaryFit: "cover",
    topFit: "cover",
    bottomFit: "cover",
  })
  const patch = (p: Partial<SplitScreenConfig>) => onChange({ ...v, ...p }),
    clips = v.clips
  const twoPcts = resolveTwoPanelPcts(v.layout === "three_panel" ? legacy : v)
  const threePcts = resolveThreePanelPcts(v.layout === "three_panel" ? v : three)
  const threeFits = resolveThreePanelFits(v.layout === "three_panel" ? v : three)
  const setTwoTopPct = (nextTop: number) => onChange(applyTwoPanelTopPct(v, nextTop))
  const setThreePcts = (nextTop: number, nextBottom: number, changed: "top" | "bottom" | "both" = "both") =>
    onChange(applyThreePanelPcts(v, nextTop, nextBottom, changed))
  const update = (id: string, p: Partial<SplitScreenClipSource>) =>
    patch({ clips: clips.map((c) => (c.id === id ? { ...c, ...p } : c)) })
  function move(i: number, d: number) {
    const next = clips.slice()
    ;[next[i], next[i + d]] = [next[i + d], next[i]]
    patch({ clips: next })
  }
  return (
    <section className="relative space-y-3 border-y py-3">
      <label className="relative flex items-center justify-between gap-2 text-sm font-medium">
        {t.split}
        <span
          aria-hidden="true"
          className="ml-auto text-xs text-muted-foreground"
        >
          {v.enabled ? t.on : t.off}
        </span>
        <Switch
          aria-label={t.split}
          className="data-checked:bg-accent data-[state=checked]:bg-accent"
          checked={v.enabled}
          onCheckedChange={(enabled) => patch({ enabled })}
        />
      </label>
      {v.enabled && (
        <>
          <Options
            title={t.layout}
            value={v.layout ?? 'legacy'}
            options={[
              [
                "legacy",
                <>
                  <SplitLayoutDiagram
                    variant="legacy"
                    topFraction={twoPcts.topPct / 100}
                  />
                  {t.twoPanels}
                </>,
              ],
              [
                "three_panel",
                <>
                  <SplitLayoutDiagram
                    variant="three_panel"
                    threeTopPct={threePcts.topPct}
                    threeBottomPct={threePcts.bottomPct}
                  />
                  {t.threePanels}
                </>,
              ],
            ]}
            change={(next) => {
              if (next === (v.layout ?? 'legacy')) return
              if (next === 'three_panel') { setLegacy(v); onChange({...three,enabled:true}) }
              else { setThree(v); onChange({...legacy,enabled:true}) }
            }}
          />
          {v.layout === 'three_panel' ? (
            <div className="space-y-3">
              <div className="space-y-2">
                {(['top', 'bottom'] as const).map((side) => {
                  const img = panelImage(v, side)
                  return (
                    <PanelImageInput
                      key={side}
                      label={side === 'top' ? t.topImage : t.bottomImage}
                      pct={side === 'top' ? threePcts.topPct : threePcts.bottomPct}
                      name={img?.label}
                      mediaId={img?.mediaId}
                      select={(id, name) => selectImage(side, id, name)}
                    />
                  )
                })}
              </div>
              <fieldset className="space-y-2.5 rounded-lg border border-border bg-secondary/25 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <legend className="text-xs font-medium text-foreground">{t.proportion}</legend>
                  <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                    {threePcts.topPct}/{threePcts.middlePct}/{threePcts.bottomPct}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1">
                  {([
                    [15, 15, "15/70/15"],
                    [20, 20, "20/60/20"],
                    [25, 25, "25/50/25"],
                    [30, 30, "30/40/30"],
                  ] as const).map(([topVal, bottomVal, label]) => (
                    <SplitChoice
                      key={label}
                      selected={threePcts.topPct === topVal && threePcts.bottomPct === bottomVal}
                      onClick={() => setThreePcts(topVal, bottomVal)}
                    >
                      {label}
                    </SplitChoice>
                  ))}
                </div>
                <div className="space-y-2 pt-0.5">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">{t.topImage}</span>
                      <span className="font-mono text-[11px] tabular-nums">{threePcts.topPct}%</span>
                    </div>
                    <Slider
                      aria-label={t.topImage}
                      min={SPLIT_THREE_PANEL_MIN_SIDE_PCT}
                      max={SPLIT_THREE_PANEL_MAX_SIDE_PCT}
                      step={1}
                      value={[threePcts.topPct]}
                      onValueChange={([nextTop]) => setThreePcts(nextTop, threePcts.bottomPct, "top")}
                    />
                  </div>
                  <div className="flex items-center justify-between rounded-md bg-background/70 px-2 py-1 text-xs">
                    <span className="font-medium text-foreground">{t.mainVideo}</span>
                    <span className="font-mono text-[11px] tabular-nums text-muted-foreground">{threePcts.middlePct}%</span>
                  </div>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">{t.bottomImage}</span>
                      <span className="font-mono text-[11px] tabular-nums">{threePcts.bottomPct}%</span>
                    </div>
                    <Slider
                      aria-label={t.bottomImage}
                      min={SPLIT_THREE_PANEL_MIN_SIDE_PCT}
                      max={SPLIT_THREE_PANEL_MAX_SIDE_PCT}
                      step={1}
                      value={[threePcts.bottomPct]}
                      onValueChange={([nextBottom]) => setThreePcts(threePcts.topPct, nextBottom, "bottom")}
                    />
                  </div>
                </div>
              </fieldset>
              {(
                [
                  ["topFit", t.topImage, threeFits.topFit, "top"],
                  ["primaryFit", t.mainVideo, threeFits.centerFit, null],
                  ["bottomFit", t.bottomImage, threeFits.bottomFit, "bottom"],
                ] as const
              ).map(([k, title, fitValue, side]) => (
                <div key={k} className="space-y-2">
                  <Options
                    title={title}
                    value={fitValue}
                    options={[
                      ["cover", t.cover],
                      ["contain_blur", t.contain_blur],
                    ]}
                    change={(fit) => patch({ [k]: fit })}
                  />
                  {side && <BannerFrameControls value={v} side={side} title={title} onChange={onChange} />}
                </div>
              ))}
            </div>
          ) : <>
          <div className="flex items-center justify-between gap-1">
            <h4 className="text-sm font-medium">
              {t.broll} · {clips.length}/10
            </h4>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={clips.length >= 10}
              onClick={() => setAdding(!adding)}
            >
              + {t.add}
            </Button>
          </div>
          {adding && clips.length < 10 && (
            <div className="space-y-2 rounded-md border p-2">
              <MediaSourcePicker allowImages value={source} onChange={setSource} />
              <BrollTools source={source} duration={targetDurationSec} select={setSource}/>
              {source.startSec != null && <p className="text-xs tabular-nums">{source.startSec}s – {source.endSec}s</p>}
              <Button
                type="button"
                size="sm"
                disabled={!isValidClipSource(source)}
                onClick={() => {
                  patch({
                    clips: [
                      ...clips,
                      {
                        ...source,
                        id: nextSplitClipId(),
                        label: source.label ?? "",
                      },
                    ],
                  })
                  setSource({ kind: "url" })
                  setAdding(false)
                }}
              >
                {t.add}
              </Button>
            </div>
          )}
          {!clips.length && (
            <p className="text-xs text-muted-foreground">{t.need}</p>
          )}
          {clips.map((c, i) => (
            <article key={c.id} className="space-y-2 rounded-md border p-2">
              <div className="flex items-center gap-2 text-xs">
                <span
                  className="size-2 rounded-full"
                  style={{ background: clipColor(c.id) }}
                />
                {i + 1}
                <Badge variant="secondary">{t[c.kind]}</Badge>
                <div className="ml-auto flex">
                  {([-1, 1] as const).map((d) => (
                    <Button
                      type="button"
                      key={d}
                      size="sm"
                      variant="ghost"
                      aria-label={d < 0 ? t.up : t.down}
                      disabled={!clips[i + d]}
                      onClick={() => move(i, d)}
                    >
                      {d < 0 ? "↑" : "↓"}
                    </Button>
                  ))}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={t.remove}
                    onClick={() =>
                      patch({ clips: clips.filter((x) => x.id !== c.id) })
                    }
                  >
                    ×
                  </Button>
                </div>
              </div>
              <label className="block text-xs">
                {t.topic}
                <Input
                  value={c.label}
                  placeholder={t.example}
                  maxLength={120}
                  onChange={(e) => update(c.id, { label: e.target.value })}
                />
              </label>
              {c.mediaType === "image" && c.mediaId && (
                <BrollImagePreview
                  mediaId={c.mediaId}
                  label={c.label || t.image}
                  thumbnailClassName="h-16 max-w-full object-contain"
                />
              )}
              {c.mediaType !== "image" && (
                <div className="grid grid-cols-2 gap-2">
                  {(["startSec", "endSec"] as const).map((k) => (
                    <label key={k} className="text-xs">
                      {k === "startSec" ? t.start : t.end}
                      <Input
                        type="number"
                        min={0}
                        step="any"
                        value={c[k] ?? ""}
                        onChange={(e) =>
                          update(c.id, {
                            [k]:
                              e.target.value === ""
                                ? null
                                : Math.max(0, Number(e.target.value)),
                          })
                        }
                      />
                    </label>
                  ))}
                </div>
              )}
              {(summaries?.[c.id] || c.description) && (
                <p className="text-xs text-muted-foreground">
                  {summaries?.[c.id] || c.description}
                </p>
              )}
            </article>
          ))}
          <Options
            title={t.mode}
            value={v.matchMode}
            options={[
              ["auto", t.auto],
              ["sequential", t.sequential],
            ]}
            change={(matchMode) => patch({ matchMode })}
          />
          <fieldset className="space-y-2.5 rounded-lg border border-border bg-secondary/25 p-2.5">
            <div className="flex items-center justify-between gap-2">
              <legend className="text-xs font-medium text-foreground">{t.proportion}</legend>
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                {twoPcts.topPct}:{twoPcts.bottomPct}
              </span>
            </div>
            <div className="flex flex-wrap gap-1">
              {([30, 40, 50, 60, 70] as const).map((pct) => (
                <SplitChoice
                  key={pct}
                  selected={twoPcts.topPct === pct}
                  onClick={() => setTwoTopPct(pct)}
                >
                  {pct}:{100 - pct}
                </SplitChoice>
              ))}
            </div>
            <div className="space-y-1.5 pt-0.5">
              <Slider
                aria-label={t.proportion}
                min={SPLIT_TWO_PANEL_MIN_PCT}
                max={SPLIT_TWO_PANEL_MAX_PCT}
                step={1}
                value={[twoPcts.topPct]}
                onValueChange={([nextTop]) => setTwoTopPct(nextTop)}
              />
              <div className="flex items-center justify-between font-mono text-[11px] tabular-nums text-muted-foreground">
                <span>{t.top} {twoPcts.topPct}%</span>
                <span>{t.bottom} {twoPcts.bottomPct}%</span>
              </div>
            </div>
          </fieldset>
          <SplitChoice
            selected={v.swap}
            onClick={() => patch({ swap: !v.swap })}
          >
            {t.swap}
          </SplitChoice>
          {(
            [
              v.swap ? "secondaryFit" : "primaryFit",
              v.swap ? "primaryFit" : "secondaryFit",
            ] as const
          ).map((k, i) => (
            <Options
              key={k}
              title={i ? t.bottom : t.top}
              value={v[k]}
              options={[
                ["cover", t.cover],
                ["contain_blur", t.contain_blur],
              ]}
              change={(fit) => patch({ [k]: fit })}
            />
          ))}
          <div className="space-y-3">
            <p className="text-xs">
              {t.volume} · {Math.round(v.secondaryVolume * 100)}%
            </p>
            <Slider
              aria-label={t.volume}
              min={0}
              max={100}
              value={[Math.round(v.secondaryVolume * 100)]}
              onValueChange={([v]) => patch({ secondaryVolume: v / 100 })}
            />
            <div className="flex flex-wrap gap-1">
              {[0, 15, 50].map((n) => (
                <SplitChoice
                  selected={v.secondaryVolume === n / 100}
                  key={n}
                  onClick={() => patch({ secondaryVolume: n / 100 })}
                >
                  {!n ? t.mute + " " : ""}
                  {n}%
                </SplitChoice>
              ))}
            </div>
          </div>
          {clips.some((c) => c.mediaType !== "image") && (
            <SplitSyncOffsetControl
              compact
              value={resolveSplitSyncOffset(v)}
              onChange={(nextOffset) =>
                patch({ syncOffsetSec: nextOffset === 0 ? undefined : nextOffset })
              }
            />
          )}
          </>}
        </>
      )}
    </section>
  )
}
