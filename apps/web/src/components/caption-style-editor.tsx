import { useRef, useState } from "react"
import { RotateCcw, SlidersHorizontal } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  CAPTION_EFFECTS,
  CAPTION_FONT_SIZE_MAX,
  CAPTION_FONT_SIZE_MIN,
  CAPTION_FONTS,
  captionEffectCss,
  captionFontCss,
  NAMED_CAPTION_PRESETS,
  CAPTION_PRESET_STYLES,
  CAPTION_POSITIONS,
  DEFAULT_CAPTION_STYLE,
  resolveCaptionY,
  updateCaptionStyle,
  type CaptionEffect,
  type CaptionFont,
  type CaptionPosition,
  type NamedCaptionPreset,
  type CaptionStyle,
} from "@/lib/caption-style"
import { useT } from "@/lib/i18n"

const fontSizes = [
  { label: "S", size: 60 },
  { label: "M", size: 72 },
  { label: "L", size: 80 },
  { label: "XL", size: 96 },
]
const swatches = ["#FFFFFF", "#000000", "#FACC15", "#5CE1C4", "#FF5D5D"]

const categories = {
  all: NAMED_CAPTION_PRESETS,
  viral: ["hook", "beast", "comic", "hyper", "volt", "coral"],
  gaming: ["neon", "arcade", "cyber", "boss", "hud"],
  podcast: ["boxed", "paper", "slate", "warm_mic", "clean_talk"],
  editorial: ["cinema", "breaking", "chronicle", "noir", "headline"],
  aesthetic: ["sunset", "mint_cream", "royal_gold", "whisper"],
} satisfies Record<string, NamedCaptionPreset[]>
type Category = keyof typeof categories

function PreviewText({ value, sample, mini = false }: { value: CaptionStyle; sample: string[]; mini?: boolean }) {
  const fontSize = mini ? Math.max(12, value.fontSize / 5.5) : Math.min(22, value.fontSize / 4)
  const effect = captionEffectCss(value, fontSize / value.fontSize)
  // Swatches show the palette directly. The monitor composites it over video.
  if (value.effect === "box") effect.backgroundColor = value.outlineColor
  return (
    <span
      className="flex flex-wrap items-center justify-center gap-x-[0.26em] gap-y-1 text-center leading-[1.08]"
      style={captionFontCss(value, fontSize)}
    >
      {sample.map((word, index) => (
        <span
          key={index}
          className={value.animate && index === 1 ? "scale-105" : undefined}
          style={{ ...effect, color: index === 1 ? value.highlightColor : value.primaryColor }}
        >
          {word}
        </span>
      ))}
    </span>
  )
}

function ColorControl({ label, color, onChange, id }: { label: string; color: string; onChange: (value: string) => void; id: string }) {
  return <div className="flex flex-wrap items-center justify-between gap-2">
    <label htmlFor={id} className="min-w-0 text-[11px] text-muted-foreground">{label}</label>
    <div className="flex flex-wrap items-center gap-1.5">
      {swatches.map((swatch) => <Button key={swatch} type="button" variant="ghost" size="icon-xs" aria-label={`${label} ${swatch}`} aria-pressed={color.toUpperCase() === swatch} onClick={() => onChange(swatch)} className={`size-7 rounded-full border border-black/15 sm:size-5 transition-transform hover:scale-110 focus-visible:outline-2 focus-visible:outline-ring ${color.toUpperCase() === swatch ? "ring-2 ring-accent ring-offset-1 ring-offset-background" : ""}`} style={{ backgroundColor: swatch }} />)}
      <input id={id} type="color" value={color} onChange={(event) => onChange(event.target.value.toUpperCase())} className="size-9 cursor-pointer rounded-full sm:size-7 border-0 bg-transparent p-0" />
    </div>
  </div>
}

export function CaptionStyleEditor({ value, onChange, twoSpeakers = false }: { value: CaptionStyle; onChange: (style: CaptionStyle) => void; twoSpeakers?: boolean }) {
  const t = useT()
  const [expanded, setExpanded] = useState(value.preset === "custom")
  const [category, setCategory] = useState<Category>("all")
  const grid = useRef<HTMLDivElement>(null)
  const update = (patch: Partial<CaptionStyle>) => {
    setExpanded(true)
    onChange(updateCaptionStyle(value, patch))
  }
  const selectedSize = fontSizes.find((item) => item.size === value.fontSize)?.label ?? ""
  const sample = t.captionPreviewSample.split(" ")
  const miniSample = sample.slice(-2)
  const y = resolveCaptionY(value, twoSpeakers)
  const position = y === 0.5 ? "center" : value.position

  const hasCustomY = value.positionY != null
  const customYPercent = hasCustomY ? Math.round((value.positionY as number) * 100) : null

  return <div className="caption-style-editor @container space-y-3">
    <div className="relative h-24 rounded-md bg-slate-900 text-white">
      <div className={`absolute inset-x-2 flex justify-between gap-1 text-[11px] ${y < 0.35 ? "bottom-1.5" : "top-1.5"}`}>
        <span className="font-medium">{t.captionPresetNames[value.preset]}</span>
        <span className="text-slate-300">{hasCustomY ? `Y: ${customYPercent}%` : t.captionPositionNames[position]}</span>
      </div>
      <div className="absolute inset-x-2 -translate-y-1/2" style={{ top: `${Math.max(20, Math.min(80, y * 100))}%` }}>
        <PreviewText value={value} sample={sample} />
      </div>
    </div>
    {hasCustomY ? (
      <div className="flex items-center justify-between gap-2 rounded-md border border-accent/30 bg-accent/10 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Badge variant="secondary" className="h-5 font-mono text-[10px] tabular-nums">Y: {customYPercent}%</Badge>
          <span className="truncate text-[11px] text-muted-foreground">{t.captionPosition}</span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 shrink-0 px-2 text-[10px]"
          onClick={() => onChange(updateCaptionStyle(value, { positionY: undefined }))}
        >
          <RotateCcw aria-hidden="true" className="mr-1 size-3" />
          {t.captionPositionReset}
        </Button>
      </div>
    ) : (
      <p className="text-[11px] leading-relaxed text-muted-foreground">{t.captionDragOnMonitorHint}</p>
    )}

    <ToggleGroup
      type="single"
      aria-label={t.captionCategory}
      value={category}
      onValueChange={(next) => { if (next) setCategory(next as Category) }}
      className="grid w-full grid-cols-2 gap-1 @min-[15rem]:grid-cols-3"
    >
      {(Object.keys(categories) as Category[]).map((key) => (
        <ToggleGroupItem
          key={key}
          value={key}
          className="h-auto min-h-7 min-w-0 rounded-md bg-secondary/60 px-1 py-1 text-xs whitespace-normal transition-none hover:bg-secondary active:bg-muted focus-visible:ring-foreground focus-visible:ring-offset-2 focus-visible:ring-offset-background data-[state=on]:bg-primary data-[state=on]:font-bold data-[state=on]:text-primary-foreground"
        >
          {t.captionCategories[key]}{key === "all" && ` (${NAMED_CAPTION_PRESETS.length})`}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>

    <div
      key={category}
      ref={grid}
      role="group"
      aria-label={t.captionStyle}
      className="grid max-h-52 grid-cols-[repeat(auto-fill,minmax(min(100%,6.5rem),1fr))] gap-1.5 overflow-y-auto overscroll-contain p-1 [scrollbar-width:thin]"
    >
      {categories[category].map((preset) => (
        <Button
          key={preset}
          type="button"
          variant="ghost"
          aria-pressed={value.preset === preset}
          onClick={() => {
            onChange(updateCaptionStyle(value, { preset }))
            setExpanded(false)
          }}
          className="h-auto min-w-0 flex-col gap-1 rounded-md p-1 text-xs leading-4 whitespace-normal transition-none hover:bg-secondary focus-visible:ring-2 focus-visible:ring-foreground focus-visible:ring-offset-2 focus-visible:ring-offset-background aria-pressed:border-primary aria-pressed:bg-secondary aria-pressed:font-bold aria-pressed:ring-1 aria-pressed:ring-primary"
        >
          <span aria-hidden="true" className="flex min-h-8 w-full items-center justify-center rounded-sm bg-slate-900">
            <PreviewText value={CAPTION_PRESET_STYLES[preset]} sample={miniSample} mini />
          </span>
          {t.captionPresetNames[preset]}
        </Button>
      ))}
    </div>

    <div className="relative flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-background/40 px-2.5 py-1.5">
      <div className="flex min-w-0 items-center gap-2"><SlidersHorizontal aria-hidden className="size-3.5 shrink-0" /><span className="text-xs font-medium">{t.captionCustom}</span>{value.preset === "custom" && <Badge variant="secondary" className="h-5 text-[9px]">{t.captionCustomBadge}</Badge>}</div>
      <div className="flex items-center gap-1.5">
        {value.preset !== "hook" && <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t.captionReset}
              className="focus-visible:ring-foreground"
              onClick={() => {
                onChange({ ...DEFAULT_CAPTION_STYLE })
                grid.current?.scrollTo({ top: 0 })
                setCategory("all")
                setExpanded(false)
              }}
            >
              <RotateCcw aria-hidden />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{t.captionReset}</TooltipContent>
        </Tooltip>}
        <Switch aria-label={t.captionCustom} checked={expanded} onCheckedChange={setExpanded} />
      </div>
    </div>

    {expanded && <div className="space-y-3 border-t border-border/70 pt-3">
      <Field className="gap-1.5"><FieldLabel htmlFor="caption-font" className="text-[11px] text-muted-foreground">{t.captionFont}</FieldLabel><Select value={value.fontFamily} onValueChange={(font) => update({ fontFamily: font as CaptionFont })}><SelectTrigger id="caption-font" className="h-9 w-full rounded-md"><SelectValue /></SelectTrigger><SelectContent>{CAPTION_FONTS.map((font) => <SelectItem key={font} value={font}><span style={{ fontFamily: `"${font}", sans-serif` }}>{font}</span></SelectItem>)}</SelectContent></Select></Field>
      <Field className="gap-1.5"><div className="flex items-center justify-between"><FieldLabel className="text-[11px] text-muted-foreground">{t.captionSize}</FieldLabel><span className="font-mono text-[11px] tabular-nums text-foreground">{value.fontSize}px</span></div><ToggleGroup type="single" aria-label={t.captionSize} value={selectedSize} onValueChange={(label) => { const size = fontSizes.find((item) => item.label === label)?.size; if (size) update({ fontSize: size }) }} className="w-full gap-1 rounded-md bg-secondary/70 p-1">{fontSizes.map(({ label, size }) => <ToggleGroupItem key={label} value={label} className="min-h-9 flex-1 rounded-sm sm:h-7 sm:min-h-0 text-[10px] data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs">{label}<span className="ml-1 text-[9px] text-muted-foreground">{size}</span></ToggleGroupItem>)}</ToggleGroup><input aria-label={`${t.captionSize} ${value.fontSize}px`} type="range" min={CAPTION_FONT_SIZE_MIN} max={CAPTION_FONT_SIZE_MAX} step={1} value={value.fontSize} onChange={(event) => update({ fontSize: Number(event.target.value) })} className="h-8 w-full cursor-pointer accent-accent sm:h-5" /></Field>
      <Field className="gap-1.5"><FieldLabel className="text-[11px] text-muted-foreground">{t.captionEffect}</FieldLabel><ToggleGroup type="single" aria-label={t.captionEffect} value={value.effect} onValueChange={(effect) => { if (effect) update({ effect: effect as CaptionEffect }) }} className="grid w-full grid-cols-2 gap-1 sm:grid-cols-4">{CAPTION_EFFECTS.map((effect) => <ToggleGroupItem key={effect} value={effect} className="min-h-9 min-w-0 rounded-sm px-1 text-[10px] sm:h-7 sm:min-h-0 data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs">{t.captionEffectNames[effect]}</ToggleGroupItem>)}</ToggleGroup></Field>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field className="gap-1.5"><FieldLabel className="text-[11px] text-muted-foreground">{t.captionFormat}</FieldLabel><div className="flex gap-1"><Button type="button" variant={value.uppercase ? "secondary" : "outline"} aria-pressed={value.uppercase} aria-label={t.captionUppercase} className="h-8 flex-1 px-2 font-mono text-xs" onClick={() => update({ uppercase: !value.uppercase })}>AA</Button><Button type="button" variant={value.italic ? "secondary" : "outline"} aria-pressed={value.italic} aria-label={t.captionItalic} className="h-8 flex-1 px-2 font-serif text-sm italic" onClick={() => update({ italic: !value.italic })}>I</Button></div></Field>
        <Field className="gap-1.5">
          <div className="flex items-center justify-between gap-1">
            <FieldLabel className="text-[11px] text-muted-foreground">{t.captionPosition}</FieldLabel>
            {hasCustomY && <span className="font-mono text-[10px] tabular-nums text-accent">Y: {customYPercent}%</span>}
          </div>
          <ToggleGroup
            type="single"
            aria-label={t.captionPosition}
            value={hasCustomY ? "" : value.position}
            onValueChange={(position) => { if (position) update({ position: position as CaptionPosition, positionY: undefined }) }}
            className="grid w-full grid-cols-3 gap-0.5 rounded-md bg-secondary/70 p-0.5"
          >
            {CAPTION_POSITIONS.map((position) => (
              <ToggleGroupItem key={position} value={position} className="min-h-9 min-w-0 rounded-sm px-0.5 text-xs sm:h-7 sm:min-h-0 sm:text-[9px] data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs">
                {t.captionPositionNames[position]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </Field>
      </div>
      <div className="relative flex items-center justify-between gap-2 rounded-md border border-border/70 bg-background/40 px-2.5 py-2">
        <div className="min-w-0">
          <label htmlFor="caption-animate" className="block cursor-pointer text-xs font-medium text-foreground">
            {t.captionAnimate}
          </label>
          <p className="text-[10px] leading-snug text-muted-foreground">{t.captionAnimateHint}</p>
        </div>
        <Switch
          id="caption-animate"
          aria-label={t.captionAnimate}
          checked={value.animate}
          onCheckedChange={(animate) => update({ animate })}
        />
      </div>
      <Field className="gap-2 rounded-md border border-border/70 bg-background/40 p-2"><FieldDescription className="text-[10px]">{t.captionColorsHint}</FieldDescription><ColorControl id="caption-primary" label={t.captionPrimaryColor} color={value.primaryColor} onChange={(primaryColor) => update({ primaryColor })}/><ColorControl id="caption-highlight" label={t.captionHighlightColor} color={value.highlightColor} onChange={(highlightColor) => update({ highlightColor })}/><ColorControl id="caption-outline" label={t.captionOutlineColor} color={value.outlineColor} onChange={(outlineColor) => update({ outlineColor })}/></Field>
    </div>}
  </div>
}
