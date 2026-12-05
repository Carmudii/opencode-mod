import { accessibilityTargets, accessibilityVisibleRects } from "./ax-screen-targets"
import { intersect, screenTargets, type SceneCapture } from "./debugger-scene"
import type { Point } from "./view-debugger-model"

export type InspectAction = "click" | "up" | "down" | "left" | "right"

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

export function inspectGestures(capture: SceneCapture, index: number) {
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
  const middle = point(center.x, center.y)
  return (direction: InspectAction) => {
    if (direction === "click") return visible(middle) ? { type: "tap" as const, ...middle } : undefined
    const dx = Number(direction === "left") - Number(direction === "right")
    const dy = Number(direction === "up") - Number(direction === "down")
    const coords = polygon.map((p) => (dx ? p.x : p.y))
    for (let span = Math.min(160, (Math.max(...coords) - Math.min(...coords)) * 0.35); span >= 3; span /= 2) {
      const from = point(center.x - dx * span, center.y - dy * span)
      const to = point(center.x + dx * span, center.y + dy * span)
      if (visible(from) && visible(middle) && visible(to))
        return { type: "swipe" as const, fromX: from.x, fromY: from.y, toX: to.x, toY: to.y }
    }
  }
}
