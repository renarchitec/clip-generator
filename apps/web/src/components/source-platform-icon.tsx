import { useId, type CSSProperties } from "react"
import type { SourceWatermarkPlatform } from "@/lib/source-watermark"

type Props = {
  platform: SourceWatermarkPlatform
  /**
   * "light" = foreground putih (untuk latar gelap seperti pill_dark & text_shadow)
   * "dark"  = foreground gelap #09090B (untuk latar terang seperti pill_light)
   * "auto"  = ikuti currentColor (untuk dropdown / kartu UI mengikuti tema app)
   */
  tone?: "light" | "dark" | "auto"
  className?: string
  style?: CSSProperties
}

export function SourcePlatformIcon({ platform, tone = "auto", className, style }: Props) {
  const gradId = useId()
  const fg = tone === "light" ? "#FFFFFF" : tone === "dark" ? "#09090B" : "currentColor"

  switch (platform) {
    case "youtube":
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className={className} style={style}>
          <path
            fill="#FF0033"
            d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.6 12 3.6 12 3.6s-7.5 0-9.4.5A3 3 0 0 0 .5 6.2 31 31 0 0 0 0 12a31 31 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.5 9.4.5 9.4.5s7.5 0 9.4-.5a3 3 0 0 0 2.1-2.1A31 31 0 0 0 24 12a31 31 0 0 0-.5-5.8Z"
          />
          <path fill="#FFFFFF" d="m9.6 15.6 6.2-3.6-6.2-3.6v7.2Z" />
        </svg>
      )
    case "tiktok":
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className={className} style={style}>
          <path fill="#25F4EE" d="M9.4 9.6v-.9a6.8 6.8 0 0 0-1-.1 6.6 6.6 0 0 0-3.8 12 6.6 6.6 0 0 1 4.8-11Z" />
          <path
            fill="#25F4EE"
            d="M9.6 19.9a3 3 0 0 0 3-2.9V2.6h2.6a5 5 0 0 1-.1-.9h-3.6v14.5a3 3 0 0 1-3 2.9 3 3 0 0 1-1.4-.4 3 3 0 0 0 2.5 1.2Zm10.6-12.5v-.9a5 5 0 0 1-2.7-.8 5 5 0 0 0 2.7 1.7Z"
          />
          <path
            fill="#FE2C55"
            d="M17.5 5.7a5 5 0 0 1-1.2-3.2h-1a5 5 0 0 0 2.2 3.2ZM8.4 12.9a3 3 0 0 0-1.4 5.6 3 3 0 0 1 3.4-4.7V10a6.5 6.5 0 0 0-1-.1h-.1v2.8a3 3 0 0 0-.9.2Z"
          />
          <path
            fill="#FE2C55"
            d="M20.2 7.4v2.8a8.6 8.6 0 0 1-5-1.6V16a6.6 6.6 0 0 1-10.3 5.4 6.6 6.6 0 0 0 11.4-4.5V9.5a8.6 8.6 0 0 0 5 1.6V7.6a5 5 0 0 1-1.1-.2Z"
          />
          <path
            fill={fg}
            d="M15.2 16V8.6a8.6 8.6 0 0 0 5 1.6V7.4a5 5 0 0 1-2.7-1.7 5 5 0 0 1-2.2-3.2h-2.7V17a3 3 0 0 1-5.4 1.5 3 3 0 0 1 1.4-5.6 3 3 0 0 1 .9.1V10a6.6 6.6 0 0 0-4.7 11.1A6.6 6.6 0 0 0 15.2 16Z"
          />
        </svg>
      )
    case "instagram":
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className={className} style={style}>
          <defs>
            <radialGradient id={gradId} cx="28%" cy="105%" r="125%">
              <stop offset="0%" stopColor="#FEDA75" />
              <stop offset="28%" stopColor="#FA7E1E" />
              <stop offset="56%" stopColor="#D62976" />
              <stop offset="82%" stopColor="#962FBF" />
              <stop offset="100%" stopColor="#4F5BD5" />
            </radialGradient>
          </defs>
          <rect x="1.2" y="1.2" width="21.6" height="21.6" rx="6" fill={`url(#${gradId})`} />
          <rect x="5.4" y="5.4" width="13.2" height="13.2" rx="3.8" fill="none" stroke="#FFFFFF" strokeWidth="1.8" />
          <circle cx="12" cy="12" r="3.1" fill="none" stroke="#FFFFFF" strokeWidth="1.8" />
          <circle cx="15.85" cy="8.15" r="1.05" fill="#FFFFFF" />
        </svg>
      )
    case "twitch":
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className={className} style={style}>
          <path fill="#9146FF" d="M4.2 1.5 1.8 5.4v14.8h5.3V22.5h3.1l2.4-2.3h3.9l5.7-5.7V1.5H4.2Z" />
          <path fill="#FFFFFF" d="M6.4 3.6h13.5v9.8l-3.1 3.1h-4.7l-2.6 2.5v-2.5H6.4V3.6Z" />
          <path fill="#9146FF" d="M16.1 6.7h1.9v5.4h-1.9V6.7Zm-5.1 0h1.9v5.4H11V6.7Z" />
        </svg>
      )
    case "kick":
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className={className} style={style}>
          <rect x="1.2" y="1.2" width="21.6" height="21.6" rx="5.4" fill="#09090B" />
          <path
            fill="#53FC18"
            d="M6.2 5.2h4v4.4h1.6V7.4h1.8V5.2h4.2v4.3h-2.1v1.8h-1.6v1.4h1.6v1.8h2.1v4.3h-4.2v-2.2h-1.8v-2.2h-1.6v4.4h-4V5.2Z"
          />
        </svg>
      )
    case "x":
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className={className} style={style}>
          <path
            fill={fg}
            d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"
          />
        </svg>
      )
    case "facebook":
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className={className} style={style}>
          <circle cx="12" cy="12" r="11" fill="#1877F2" />
          <path
            fill="#FFFFFF"
            d="M15.3 15.2l.48-3.1h-2.98v-2.01c0-.85.42-1.68 1.75-1.68h1.35V5.77s-1.23-.21-2.4-.21c-2.45 0-4.05 1.48-4.05 4.17v2.37H6.73v3.1h2.72v7.48a11.1 11.1 0 0 0 3.35.02v-7.5h2.5Z"
          />
        </svg>
      )
  }
}
