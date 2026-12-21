import type { WorkspaceTemplateWatermark } from "@clipper/shared"

export type LayerText = NonNullable<WorkspaceTemplateWatermark["text"]>

export const layerFonts = {
  Anton: "Anton",
  Bangers: "Bangers",
  BebasNeue: "Bebas Neue",
  "Montserrat-Bold": "Montserrat",
  "Oswald-Bold": "Oswald",
  "PlusJakartaSans-Bold": "Plus Jakarta Sans",
} satisfies Record<LayerText["font"], string>

export const initialText = {
  content: "",
  font: "Anton",
  size: 0.06,
  color: "#ffffff",
  bg: "#00000000",
  stroke: "#000000",
  strokeWidth: 0.004,
  align: "center",
} satisfies LayerText

const even = (n: number) => Math.ceil(n / 2) * 2

export async function drawLayer(text: LayerText, { width, height: maxHeight }: { width: number; height: number }) {
  const canvas = document.createElement("canvas")
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("Canvas unavailable")
  const size = text.size * width
  const font = `${size}px "${layerFonts[text.font]}"`
  if (!(await document.fonts.load(font)).length) throw new Error("Font unavailable")
  ctx.font = font
  const stroke = text.stroke ? text.strokeWidth * width : 0
  const padding = Math.ceil(size * 0.15 + stroke)
  const max = width - padding * 2
  const lines: string[] = []
  for (const paragraph of text.content.trim().split("\n")) {
    let line = ""
    for (const word of paragraph.split(/\s+/)) {
      if (line && ctx.measureText(line + " " + word).width > max) {
        lines.push(line)
        line = ""
      }
      if (line) line += " "
      for (const char of word) {
        if (ctx.measureText(line + char).width > max) {
          lines.push(line)
          line = ""
        }
        line += char
      }
    }
    lines.push(line)
  }
  const metrics = lines.map((line) => ctx.measureText(line))
  const ascent = Math.max(size * 0.8, ...metrics.map((m) => m.actualBoundingBoxAscent))
  const descent = Math.max(size * 0.2, ...metrics.map((m) => m.actualBoundingBoxDescent))
  const spacing = ascent + descent + size * 0.18
  const height = even(spacing * lines.length - size * 0.18 + 2 * padding)
  if (height > maxHeight) throw new RangeError()
  canvas.width = even(Math.max(width * 0.03, ...metrics.map((m) => m.width + 2 * padding)))
  canvas.height = height
  ctx.font = font
  if (text.bg) {
    ctx.fillStyle = text.bg
    ctx.fillRect(0, 0, canvas.width, height)
  }
  if (text.color) ctx.fillStyle = text.color
  if (text.stroke && stroke) {
    ctx.strokeStyle = text.stroke
    ctx.lineWidth = 2 * stroke
  }
  ctx.lineJoin = "round"
  ctx.textAlign = text.align
  const x = text.align === "center" ? canvas.width / 2 : text.align === "left" ? padding : canvas.width - padding
  lines.forEach((line, i) => {
    const y = padding + ascent + spacing * i
    if (stroke) ctx.strokeText(line, x, y)
    if (text.color) ctx.fillText(line, x, y)
  })
  return { canvas, scale: canvas.width / width }
}
