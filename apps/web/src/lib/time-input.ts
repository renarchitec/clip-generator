const INTEGER_PART = /^\d+$/
const DECIMAL_PART = /^\d+(\.\d+)?$/

/** Upper bound (~1000 hours) that keeps centiseconds inside safe integers. */
export const MAX_TIME_INPUT_SEC = 3_599_999

/** Parses "90", "90.5", "01:30", "1:30.5", or "1:02:03.25" into seconds. */
export function parseTimeInput(text: string, options?: { maxSec?: number }): number | null {
  const value = text.trim()
  if (!value) return null
  const parts = value.split(":").map((part) => part.trim())
  if (parts.length > 3) return null
  for (let i = 0; i < parts.length; i += 1) {
    const pattern = i === parts.length - 1 ? DECIMAL_PART : INTEGER_PART
    if (!pattern.test(parts[i])) return null
  }
  const seconds = parts.reduce((total, part) => total * 60 + Number(part), 0)
  const maxSec = options?.maxSec ?? MAX_TIME_INPUT_SEC
  return Number.isFinite(seconds) && seconds >= 0 && seconds <= maxSec ? seconds : null
}

/** Formats seconds as mm:ss or h:mm:ss, optionally preserving up to 2 decimal places. */
export function formatTimeInput(seconds: number, options?: { preserveDecimals?: boolean }): string {
  const safe = Number.isFinite(seconds) ? Math.min(Math.max(0, seconds), MAX_TIME_INPUT_SEC) : 0
  if (options?.preserveDecimals) {
    // Round in integer centiseconds so 59.999 rolls over cleanly to 01:00 without float noise.
    const totalCentis = Math.round(safe * 100)
    const totalWhole = Math.floor(totalCentis / 100)
    const centis = totalCentis % 100
    const hours = Math.floor(totalWhole / 3600)
    const minutes = Math.floor((totalWhole % 3600) / 60)
    const secsWhole = totalWhole % 60
    const frac = centis > 0 ? `.${String(centis).padStart(2, "0").replace(/0+$/, "")}` : ""
    const secs = `${String(secsWhole).padStart(2, "0")}${frac}`
    return hours > 0
      ? `${hours}:${String(minutes).padStart(2, "0")}:${secs}`
      : `${String(minutes).padStart(2, "0")}:${secs}`
  }

  const total = Math.round(safe)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = String(total % 60).padStart(2, "0")
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${secs}`
    : `${String(minutes).padStart(2, "0")}:${secs}`
}
