import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { Check, Layers, LayoutGrid, Type } from "lucide-react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useSplitText } from "@/components/media-source-picker"
import {
  classicHookTemplates,
  hookTemplates,
  tactileHookTemplates,
  type HookTemplate,
} from "@/lib/hook-template"
import { cn } from "@/lib/utils"

type FilterKind = "all" | "classic" | "tactile"

type SwatchPalette = {
  bg: string
  accent: string
  border: string
}

const TEMPLATE_SWATCHES: Record<HookTemplate, SwatchPalette> = {
  editorial: { bg: "#18181b", accent: "#facc15", border: "#3f3f46" },
  bold_box: { bg: "#ffffff", accent: "#facc15", border: "#09090b" },
  paper_cut: { bg: "#faf7f2", accent: "#ea580c", border: "#d6d3d1" },
  neon_pulse: { bg: "#070815", accent: "#22d3ee", border: "#d946ef" },
  breaking: { bg: "#0b0d14", accent: "#dc2626", border: "#dc2626" },
  comic_pop: { bg: "#fde047", accent: "#ec4899", border: "#09090b" },
  gold_luxe: { bg: "#16120c", accent: "#e0c36a", border: "#e0c36a" },
  tape_slam: { bg: "#f3ead7", accent: "#141414", border: "#d7ccb4" },
  signal_glitch: { bg: "#07090e", accent: "#ff2d2d", border: "#2ec8ff" },
  marker_swipe: { bg: "#d9f99d", accent: "#0b0d0e", border: "#0b0d0e" },
  note_card: { bg: "#fffdf7", accent: "#f59e0b", border: "#fde68a" },
  stagger_block: { bg: "#ffffff", accent: "#ef4444", border: "#09090b" },
  poster_stamp: { bg: "#141418", accent: "#f43f5e", border: "#ffffff" },
  sticky_pad: { bg: "#fef08a", accent: "#ef4444", border: "#eab308" },
  reply_bubble: { bg: "#ffffff", accent: "#fb7185", border: "#09090b" },
  retro_popup: { bg: "#fafaf9", accent: "#2563eb", border: "#09090b" },
  receipt_ticket: { bg: "#faf9f5", accent: "#ea580c", border: "#a8a29e" },
  hazard_tag: { bg: "#facc15", accent: "#09090b", border: "#09090b" },
  headline_press: { bg: "#f5f4ef", accent: "#dc2626", border: "#09090b" },
  price_tag: { bg: "#faf8f2", accent: "#ff5500", border: "#09090b" },
  social_post: { bg: "#ffffff", accent: "#1d9bf0", border: "#09090b" },
  ticket_stub: { bg: "#fff7ed", accent: "#ea580c", border: "#09090b" },
  dossier_tab: { bg: "#f5d799", accent: "#dc2626", border: "#09090b" },
  search_bar: { bg: "#ffffff", accent: "#10b981", border: "#09090b" },
  dm_stack: { bg: "#ffffff", accent: "#2563eb", border: "#09090b" },
  parcel_label: { bg: "#ffffff", accent: "#facc15", border: "#09090b" },
  redacted_doc: { bg: "#f4f3ee", accent: "#fde047", border: "#09090b" },
  cassette_label: { bg: "#faf6eb", accent: "#ef4444", border: "#09090b" },
  drop_sticker: { bg: "#1d4ed8", accent: "#bef264", border: "#09090b" },
}

export function HookTemplateSwatch({
  template,
  className,
}: {
  template: HookTemplate
  className?: string
}) {
  const swatch = TEMPLATE_SWATCHES[template]
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-flex h-3.5 w-4.5 shrink-0 items-end overflow-hidden rounded-[3px] border shadow-2xs",
        className,
      )}
      style={{ backgroundColor: swatch.bg, borderColor: swatch.border }}
    >
      <span
        className="block h-1.5 w-full"
        style={{ backgroundColor: swatch.accent }}
      />
    </span>
  )
}

type Props = {
  value: HookTemplate
  onChange: (template: HookTemplate) => void
  label?: string
  disabled?: boolean
  className?: string
}

export function HookTemplatePicker({
  value,
  onChange,
  label,
  disabled = false,
  className,
}: Props) {
  const st = useSplitText()
  const [filter, setFilter] = useState<FilterKind>("all")
  const listRef = useRef<HTMLDivElement>(null)
  const legendId = useId()

  const items = useMemo(() => {
    if (filter === "classic") return classicHookTemplates
    if (filter === "tactile") return tactileHookTemplates
    return hookTemplates
  }, [filter])

  const filters: {
    id: FilterKind
    icon: typeof LayoutGrid
    label: string
    count: number
  }[] = [
    { id: "all", icon: LayoutGrid, label: st.hookFilterAll, count: hookTemplates.length },
    { id: "classic", icon: Type, label: st.hookFilterClassic, count: classicHookTemplates.length },
    { id: "tactile", icon: Layers, label: st.hookFilterTactile, count: tactileHookTemplates.length },
  ]

  const handleGridKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [],
    )
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (current < 0 || buttons.length === 0) return

    let nextIndex: number | null = null
    if (event.key === "ArrowRight") nextIndex = Math.min(buttons.length - 1, current + 1)
    else if (event.key === "ArrowLeft") nextIndex = Math.max(0, current - 1)
    else if (event.key === "ArrowDown") nextIndex = Math.min(buttons.length - 1, current + 2)
    else if (event.key === "ArrowUp") nextIndex = Math.max(0, current - 2)
    else if (event.key === "Home") nextIndex = 0
    else if (event.key === "End") nextIndex = buttons.length - 1

    if (nextIndex !== null && nextIndex !== current) {
      event.preventDefault()
      buttons[nextIndex].focus()
      buttons[nextIndex].scrollIntoView({ block: "nearest" })
    }
  }

  return (
    <div className={cn("min-w-0 space-y-1.5", className)}>
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span id={legendId} className="shrink-0 text-xs font-medium text-foreground">
            {label ?? st.hookStyle}
          </span>
          <span className="truncate text-[11px] text-muted-foreground" title={st[value]}>
            · {st[value]}
          </span>
        </div>

        <div
          role="group"
          aria-label={label ?? st.hookStyle}
          className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-border bg-background p-0.5"
        >
          {filters.map(({ id, icon: Icon, label: filterLabel, count }) => {
            const active = filter === id
            const fullLabel = `${filterLabel} (${count})`
            return (
              <Tooltip key={id}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label={fullLabel}
                    aria-pressed={active}
                    disabled={disabled}
                    onClick={() => setFilter(id)}
                    className={cn(
                      "inline-flex min-h-11 min-w-11 items-center justify-center rounded-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-6 sm:min-w-6",
                      active
                        ? "bg-accent text-accent-foreground"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    <Icon aria-hidden="true" className="size-3.5" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">{fullLabel}</TooltipContent>
              </Tooltip>
            )
          })}
        </div>
      </div>

      <div
        ref={listRef}
        role="group"
        aria-labelledby={legendId}
        onKeyDown={handleGridKeyDown}
        className="grid max-h-[244px] grid-cols-2 gap-1.5 overflow-y-auto overscroll-contain rounded-md border border-border/80 bg-background/70 p-1.5 sm:max-h-[212px]"
      >
        {items.map((tpl) => {
          const selected = tpl === value
          const name = st[tpl]
          return (
            <button
              key={tpl}
              type="button"
              aria-pressed={selected}
              disabled={disabled}
              title={name}
              onClick={() => onChange(tpl)}
              className={cn(
                "flex min-h-11 min-w-0 items-center gap-1.5 rounded-md border px-2 py-1.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 sm:min-h-8.5",
                selected
                  ? "border-transparent bg-accent font-medium text-accent-foreground shadow-2xs"
                  : "border-border bg-card text-foreground hover:bg-muted active:bg-muted/80",
              )}
            >
              <HookTemplateSwatch template={tpl} />
              <span className="min-w-0 flex-1 truncate">{name}</span>
              {selected && <Check aria-hidden="true" className="size-3.5 shrink-0" />}
            </button>
          )
        })}
      </div>
    </div>
  )
}
