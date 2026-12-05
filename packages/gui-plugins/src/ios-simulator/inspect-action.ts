import { accessibilityTargets, accessibilityVisibleRects } from "./ax-screen-targets"
import { intersect, screenTargets, type SceneCapture } from "./debugger-scene"
import type { Point } from "./view-debugger-model"

export function keyboardSwipe(key: string, x: number, y: number, width: number, height: number) {
  const dx = Number(key === "ArrowLeft") - Number(key === "ArrowRight")
  const dy = Number(key === "ArrowUp") - Number(key === "ArrowDown")

  if ((!dx && !dy) || width < 4 || height < 4) return
  const step = Math.min(24, Math.floor((dx ? width : height) - 2))

  const start = (position: number, size: number, delta: number) =>
    Math.max(1 - Math.min(0, delta), Math.min(size - 1 - Math.max(0, delta), Math.round(position * size)))

  const fromX = start(x, width, dx * step)
  const fromY = start(y, height, dy * step)

  return { type: "swipe" as const, fromX, fromY, toX: fromX + dx * step, toY: fromY + dy * step, durationMs: 400 }
}

function rectangle({ x, y, width, height }: { x: number; y: number; width: number; height: number }) {
  return [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ]
}

function contains(polygon: readonly Point[], point: Point) {
  const edges = polygon.map((a, i) => {
    const b = polygon[(i + 1) % polygon.length]
    return (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x)
  })
  return (
    (edges.some((n) => n > 0) && edges.every((n) => n >= 0)) || (edges.some((n) => n < 0) && edges.every((n) => n <= 0))
  )
}

export function inspectTap(capture: SceneCapture, index: number, requested?: Point) {
  const { shot } = capture
  const element = shot.elements[index]
  if (!element || element.attributes?.enabled === "false" || element.attributes?.visible === "false") return
  const rects = capture.native ? undefined : accessibilityVisibleRects(shot)
  const items: ReturnType<typeof screenTargets> = capture.native
    ? screenTargets(capture)
    : accessibilityTargets(shot, rects)
  const order = items.findIndex((item) => item.index === index)
  if (order < 0) return
  const shape = (item: (typeof items)[number]) => item.polygon ?? rectangle(rects?.get(item.index) ?? item.element)
  const screen = rectangle({ x: 0, y: 0, width: shot.width, height: shot.height })
  const polygon = intersect(shape(items[order]), screen)
  if (polygon.length < 3) return
  const center = {
    x: polygon.reduce((sum, p) => sum + p.x, 0) / polygon.length,
    y: polygon.reduce((sum, p) => sum + p.y, 0) / polygon.length,
  }
  // A child can receive its parent's gesture. An unrelated frontmost sibling cannot.
  const covered = items
    .slice(order + 1)
    .filter(
      ({ element: other }) =>
        !element.path?.every((part, i) => other.path?.[i] === part) &&
        !other.path?.every((part, i) => element.path?.[i] === part) &&
        other.attributes?.visible !== "false" &&
        other.x < element.x + element.width &&
        other.y < element.y + element.height &&
        other.x + other.width > element.x &&
        other.y + other.height > element.y,
    )
    .map(shape)
  const point = (x: number, y: number) => ({ x: Math.round(x), y: Math.round(y) })
  const visible = (p: Point) =>
    p.x >= 0 &&
    p.x < shot.width &&
    p.y >= 0 &&
    p.y < shot.height &&
    contains(polygon, p) &&
    !covered.some((shape) => contains(shape, p))

  const middle = requested ?? point(center.x, center.y)

  return visible(middle) ? { type: "tap" as const, ...middle } : undefined
}
