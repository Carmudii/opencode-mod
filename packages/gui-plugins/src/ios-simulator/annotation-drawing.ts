import { Predicate } from "effect"

export type Point = { x: number; y: number }

export type Tool = "freehand" | "arrow" | "rectangle"

export type Mark = { tool: Tool; points: Point[] }

export function normalizedPoint(
  x: number,
  y: number,
  rect: { left: number; top: number; width: number; height: number },
): Point {
  const clamp = (value: number) => Math.min(1, Math.max(0, value))

  return { x: clamp((x - rect.left) / rect.width), y: clamp((y - rect.top) / rect.height) }
}

export function extend(mark: Mark, point: Point): Mark {
  const last = mark.points[mark.points.length - 1]

  if (last.x === point.x && last.y === point.y) return mark

  if (mark.tool !== "freehand") return { tool: mark.tool, points: [mark.points[0], point] }
  // Retain the entire gesture, including both ends, when a long drag fills the point budget.
  const points = mark.points.length < 2048 ? mark.points : mark.points.filter((_, index) => index % 2 === 0)

  return { tool: mark.tool, points: [...points, point] }
}

export function penWidth(width: number, height: number) {
  return Math.max(1, Math.min(width, height) * 0.009)
}

// SVG preview and PNG export consume the same path in original image pixels.
export function markPath(mark: Mark, width: number, height: number) {
  const points = mark.points.map((p) => ({ x: p.x * width, y: p.y * height }))
  const a = points[0]
  const b = points[points.length - 1]

  if (points.length === 1) return `M ${a.x} ${a.y} l 0.01 0`

  if (mark.tool === "rectangle") return `M ${a.x} ${a.y} H ${b.x} V ${b.y} H ${a.x} Z`

  if (mark.tool === "freehand") return points.map((p, i) => `${i ? "L" : "M"} ${p.x} ${p.y}`).join(" ")
  const angle = Math.atan2(b.y - a.y, b.x - a.x)
  const head = Math.min(Math.hypot(b.y - a.y, b.x - a.x) / 2, penWidth(width, height) * 5)

  return `M ${a.x} ${a.y} L ${b.x} ${b.y} M ${b.x - head * Math.cos(angle - 0.55)} ${b.y - head * Math.sin(angle - 0.55)} L ${b.x} ${b.y} L ${b.x - head * Math.cos(angle + 0.55)} ${b.y - head * Math.sin(angle + 0.55)}`
}

export const ink = { outline: "#201912", color: "#ffbf47" }

// The attachment API caps the full data URL at 1 MiB as well as the binary PNG at 768 KiB.
export function fitsPng(bytes: number) {
  return bytes > 0 && "data:image/png;base64,".length + 4 * Math.ceil(bytes / 3) <= 1048576
}

export async function renderPng(image: HTMLImageElement, marks: readonly Mark[]) {
  const width = image.naturalWidth
  const height = image.naturalHeight
  const canvas = document.createElement("canvas")
  let scale = Math.min(1, 1600 / Math.max(width, height))

  for (;;) {
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    const ctx = canvas.getContext("2d")

    if (!ctx) throw new Error("Canvas unavailable")
    ctx.scale(canvas.width / width, canvas.height / height)
    ctx.drawImage(image, 0, 0)
    ctx.lineJoin = "round"
    ctx.lineCap = "round"
    const pen = penWidth(width, height)

    for (const mark of marks) {
      const path = new Path2D(markPath(mark, width, height))
      ctx.lineWidth = pen * 1.7
      ctx.strokeStyle = ink.outline
      ctx.stroke(path)
      ctx.lineWidth = pen
      ctx.strokeStyle = ink.color
      ctx.stroke(path)
    }

    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"))

    if (!png) throw new Error("Unable to encode PNG")

    if (fitsPng(png.size)) {
      const reader = new FileReader()

      return new Promise<string>((resolve, reject) => {
        reader.onload = () =>
          Predicate.isString(reader.result) ? resolve(reader.result) : reject(new Error("Unable to read PNG"))
        reader.onerror = () => reject(reader.error)
        reader.readAsDataURL(png)
      })
    }

    if (canvas.width === 1 && canvas.height === 1) throw new Error("PNG exceeds attachment limit")
    scale *= 0.75
  }
}
