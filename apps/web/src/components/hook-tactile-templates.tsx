import type { HookTemplate } from "@/lib/hook-template"

export type TactileHookTemplate = Exclude<
  HookTemplate,
  | "editorial"
  | "bold_box"
  | "paper_cut"
  | "neon_pulse"
  | "breaking"
  | "comic_pop"
  | "gold_luxe"
  | "tape_slam"
  | "signal_glitch"
>

export type SplitHookText = {
  lead: string
  accent: string
  lines: string[]
}

export function splitTactileHook(raw: string): SplitHookText {
  const words = raw.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return { lead: "", accent: "", lines: [] }
  if (words.length === 1) {
    return { lead: words[0], accent: "", lines: [words[0]] }
  }
  const cut = Math.max(1, Math.min(words.length - 1, Math.ceil(words.length * 0.58)))
  const lead = words.slice(0, cut).join(" ")
  const accent = words.slice(cut).join(" ")
  const per = Math.max(1, Math.ceil(words.length / 3))
  const lines = [
    words.slice(0, per).join(" "),
    words.slice(per, per * 2).join(" "),
    words.slice(per * 2).join(" "),
  ].filter(Boolean)
  return { lead, accent, lines }
}

const BARCODE_WIDTHS = [0.16, 0.08, 0.24, 0.08, 0.16, 0.08, 0.24, 0.08, 0.16] as const

export function HookTactileTemplate({
  template,
  text,
}: {
  template: TactileHookTemplate
  text: string
}) {
  const { lead, accent, lines } = splitTactileHook(text)
  if (!lead) return null

  const inlineHeadline = (accentClass = "hook-tactile__accent") => (
    <>
      {lead}
      {accent ? (
        <>
          {" "}
          <span className={accentClass}>{accent}</span>
        </>
      ) : null}
    </>
  )

  switch (template) {
    case "marker_swipe":
      return (
        <div className="hook-tactile hook-tactile--marker">
          {lines.map((line, index) => (
            <span
              key={`${index}-${line}`}
              className={`hook-tactile__line hook-tactile__line--${index + 1}`}
            >
              {line}
            </span>
          ))}
        </div>
      )

    case "note_card":
      return (
        <div className="hook-tactile hook-tactile--note">
          <div className="hook-tactile__head">
            <div className="hook-tactile__dots">
              <i />
              <i />
              <i />
            </div>
            <span className="hook-tactile__micro">NOTES</span>
          </div>
          <div className="hook-tactile__body">
            <div className="hook-tactile__hl">{inlineHeadline()}</div>
          </div>
        </div>
      )

    case "stagger_block":
      return (
        <div className="hook-tactile hook-tactile--stagger">
          <div className="hook-tactile__row hook-tactile__row--1">{lead}</div>
          {accent ? <div className="hook-tactile__row hook-tactile__row--2">{accent}</div> : null}
        </div>
      )

    case "poster_stamp":
      return (
        <div className="hook-tactile hook-tactile--poster">
          <span className="hook-tactile__micro hook-tactile__stamp">MUST WATCH</span>
          <div className="hook-tactile__hl">{inlineHeadline()}</div>
        </div>
      )

    case "sticky_pad":
      return (
        <div className="hook-tactile hook-tactile--sticky">
          <span className="hook-tactile__pin" />
          <div className="hook-tactile__hl">{inlineHeadline()}</div>
        </div>
      )

    case "reply_bubble":
      return (
        <div className="hook-tactile hook-tactile--reply">
          <div className="hook-tactile__top">
            <span className="hook-tactile__av" />
            <span className="hook-tactile__micro">REPLY TO COMMENT</span>
          </div>
          <div className="hook-tactile__hl">{inlineHeadline()}</div>
        </div>
      )

    case "retro_popup":
      return (
        <div className="hook-tactile hook-tactile--popup">
          <div className="hook-tactile__bar">
            <span className="hook-tactile__micro">HOOK.EXE</span>
            <div className="hook-tactile__btns">
              <i />
              <i />
            </div>
          </div>
          <div className="hook-tactile__body">
            <div className="hook-tactile__hl">{inlineHeadline()}</div>
            <div className="hook-tactile__foot">
              <span className="hook-tactile__micro hook-tactile__ok">WATCH</span>
            </div>
          </div>
        </div>
      )

    case "receipt_ticket":
      return (
        <div className="hook-tactile hook-tactile--receipt">
          <div className="hook-tactile__micro hook-tactile__hdr">
            <span>RECEIPT #01</span>
            <span>LIVE</span>
          </div>
          <div className="hook-tactile__hl">{inlineHeadline()}</div>
          <div className="hook-tactile__btm">
            <span className="hook-tactile__micro hook-tactile__code">TOTAL: 100%</span>
            <span className="hook-tactile__micro hook-tactile__stamp">FACT</span>
          </div>
        </div>
      )

    case "hazard_tag":
      return (
        <div className="hook-tactile hook-tactile--hazard">
          <div className="hook-tactile__stripe" />
          <div className="hook-tactile__body">
            <span className="hook-tactile__micro hook-tactile__tag">WARNING</span>
            <div className="hook-tactile__hl">{inlineHeadline()}</div>
          </div>
        </div>
      )

    case "headline_press":
      return (
        <div className="hook-tactile hook-tactile--press">
          <div className="hook-tactile__micro hook-tactile__mast">DAILY HOOK · VOL. 01</div>
          <div className="hook-tactile__hl">{lead}</div>
          {accent ? <div className="hook-tactile__sub">{accent}</div> : null}
        </div>
      )

    case "price_tag":
      return (
        <div className="hook-tactile hook-tactile--tag">
          <div className="hook-tactile__top">
            <span className="hook-tactile__hole" />
            <span className="hook-tactile__micro">EDITION // 01</span>
          </div>
          <div className="hook-tactile__hl">{inlineHeadline()}</div>
          <div className="hook-tactile__bar">
            <div className="hook-tactile__barcode">
              {BARCODE_WIDTHS.map((w, idx) => (
                <i key={idx} style={{ width: `${w}em` }} />
              ))}
            </div>
            <span className="hook-tactile__micro hook-tactile__price">CLIP</span>
          </div>
        </div>
      )

    case "social_post":
      return (
        <div className="hook-tactile hook-tactile--social">
          <div className="hook-tactile__usr">
            <span className="hook-tactile__av">D</span>
            <div>
              <div className="hook-tactile__nm">
                CREATOR <span className="hook-tactile__tick">✓</span>
              </div>
              <div className="hook-tactile__micro hook-tactile__hdl">@clipnote</div>
            </div>
          </div>
          <div className="hook-tactile__hl">{inlineHeadline()}</div>
          <div className="hook-tactile__micro hook-tactile__stats">
            <span>12.4K</span>
            <span>2.1K</span>
            <span>890</span>
          </div>
        </div>
      )

    case "ticket_stub":
      return (
        <div className="hook-tactile hook-tactile--ticket">
          <div className="hook-tactile__main">
            <div className="hook-tactile__micro hook-tactile__kicker">NO. 001 · VIP</div>
            <div className="hook-tactile__hl">{inlineHeadline()}</div>
          </div>
          <div className="hook-tactile__micro hook-tactile__stub">ADMIT ONE</div>
        </div>
      )

    case "dossier_tab":
      return (
        <div className="hook-tactile hook-tactile--dossier">
          <div className="hook-tactile__micro hook-tactile__tab">CASE #04</div>
          <div className="hook-tactile__sheet">
            <div className="hook-tactile__hl">{inlineHeadline()}</div>
            <span className="hook-tactile__micro hook-tactile__stamp">CONFIDENTIAL</span>
          </div>
        </div>
      )

    case "search_bar":
      return (
        <div className="hook-tactile hook-tactile--search">
          <div className="hook-tactile__top">
            <span className="hook-tactile__glass">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
            </span>
            <span className="hook-tactile__micro">SEARCHING...</span>
          </div>
          <div className="hook-tactile__hl">
            {inlineHeadline()}
            <span className="hook-tactile__cursor" />
          </div>
        </div>
      )

    case "dm_stack":
      return (
        <div className="hook-tactile hook-tactile--dm">
          <div className="hook-tactile__b hook-tactile__in">
            <span className="hook-tactile__micro hook-tactile__dmtag">DM · NOW</span>
            {lead}
          </div>
          {accent ? <div className="hook-tactile__b hook-tactile__out">{accent}</div> : null}
        </div>
      )

    case "parcel_label":
      return (
        <div className="hook-tactile hook-tactile--parcel">
          <div className="hook-tactile__micro hook-tactile__gridtop">
            <div className="hook-tactile__cell">PRIORITY // 01</div>
            <div className="hook-tactile__arr">↗</div>
          </div>
          <div className="hook-tactile__mid">
            <div className="hook-tactile__hl">{lead}</div>
          </div>
          {accent ? <div className="hook-tactile__bot">{accent}</div> : null}
        </div>
      )

    case "redacted_doc":
      return (
        <div className="hook-tactile hook-tactile--redacted">
          <div className="hook-tactile__micro hook-tactile__meta">
            <span>FILE // 2026</span>
            <span className="hook-tactile__red">DECLASSIFIED</span>
          </div>
          <div className="hook-tactile__hl">{inlineHeadline("hook-tactile__bar")}</div>
          <div className="hook-tactile__censor">
            <i style={{ width: "38%" }} />
            <i style={{ width: "18%" }} />
            <i style={{ width: "12%" }} />
          </div>
        </div>
      )

    case "cassette_label":
      return (
        <div className="hook-tactile hook-tactile--cassette">
          <div className="hook-tactile__stripes">
            <i className="hook-tactile__s1" />
            <i className="hook-tactile__s2" />
            <i className="hook-tactile__s3" />
          </div>
          <div className="hook-tactile__body">
            <div className="hook-tactile__micro hook-tactile__top">
              <span>SIDE A</span>
              <span>60 MIN</span>
            </div>
            <div className="hook-tactile__hl">{inlineHeadline()}</div>
          </div>
        </div>
      )

    case "drop_sticker":
      return (
        <div className="hook-tactile hook-tactile--drop">
          <span className="hook-tactile__micro hook-tactile__pill">DON&apos;T SKIP</span>
          <div className="hook-tactile__hl">{inlineHeadline()}</div>
        </div>
      )
  }
}
