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
  const outline = (item: (typeof items)[number]) => item.polygon ?? rectangle(rects?.get(item.index) ?? item.element)
  const screen = rectangle({ x: 0, y: 0, width: shot.width, height: shot.height })
  const polygon = intersect(outline(items[order]), screen)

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
    .map(outline)

  const point = (x: number, y: number) => ({ x: Math.round(x), y: Math.round(y) })

  const visible = (p: Point) =>
    p.x >= 0 &&
    p.x < shot.width &&
    p.y >= 0 &&
    p.y < shot.height &&
    contains(polygon, p) &&
    !covered.some((outline) => contains(outline, p))

  const middle = requested ?? point(center.x, center.y)

  return visible(middle) ? { type: "tap" as const, ...middle } : undefined
}

type Swipe = NonNullable<ReturnType<typeof keyboardSwipe>>

const controlRole =
  /(?:Button|Link|Switch|Slider|Stepper|TextField|TextView|SearchField|Picker|PickerWheel|Cell|SegmentedControl|PageControl|CheckBox|Toggle|MenuItem|Control)$/i

const scrollPortRole = /(?:ScrollView|CollectionView|TableView|Table)$/i

export function guardKeyboardSwipe(
  capture: SceneCapture | undefined,
  swipe: Swipe,
  requireScrollPort = false,
): Swipe | undefined {
  if (!capture?.shot.elements.length) return
  const { shot } = capture
  const rects = capture.native ? undefined : accessibilityVisibleRects(shot)

  const targets: ReturnType<typeof screenTargets> = capture.native
    ? screenTargets(capture)
    : accessibilityTargets(shot, rects)

  const regions = targets
    .filter(({ element }) => element.attributes?.visible !== "false")
    .map(({ index, element, polygon }) => ({
      element,
      polygon: polygon ?? rectangle(rects?.get(index) ?? element),
    }))

  const ports = regions.filter(({ element }) => scrollPortRole.test(element.role))
  const lists = ports.filter(({ element }) => /(?:Table|TableView|CollectionView)$/i.test(element.role))

  const controls = regions.filter(({ element }) => {
    if (!controlRole.test(element.role)) return false

    if (!/Cell$/i.test(element.role)) return true
    const path = element.path

    return !lists.some(
      ({ element: list }) =>
        path && list.path && list.path.length < path.length && list.path.every((part, i) => path[i] === part),
    )
  })

  const origin = { x: swipe.fromX, y: swipe.fromY }
  const touched = controls.filter(({ polygon }) => contains(polygon, origin))

  if (!touched.length && !requireScrollPort) return swipe
  const path = (item: (typeof regions)[number]) => item.element.path
  const atOrigin = ports.filter(({ polygon }) => contains(polygon, origin))
  const port = atOrigin.sort((a, b) => (path(b)?.length ?? 0) - (path(a)?.length ?? 0))[0]
  const parent = port && path(port)

  const descendant = (item: (typeof regions)[number]) =>
    parent && path(item) && parent.every((part, i) => path(item)?.[i] === part)

  if (!parent || !touched.every(descendant)) return

  const obstacles = [
    ...controls,
    ...ports.filter((item) => item !== port && !path(item)?.every((part, i) => parent[i] === part)),
  ]

  const blocked = (from: Point, to: Point) => {
    const lane = rectangle({
      x: Math.min(from.x, to.x) - 1,
      y: Math.min(from.y, to.y) - 1,
      width: Math.abs(from.x - to.x) + 2,
      height: Math.abs(from.y - to.y) + 2,
    })

    return obstacles.some(({ polygon }) => intersect(lane, polygon).length >= 3)
  }

  if (!touched.length) {
    const end = { x: swipe.toX, y: swipe.toY }

    if (contains(port.polygon, end) && !blocked(origin, end)) return swipe

    return
  }

  const horizontal = swipe.fromY === swipe.toY

  // Test the nearest parallel track first; keep the same scroll direction and distance.
  for (let distance = 4; distance < (horizontal ? shot.height : shot.width); distance += 4) {
    for (const delta of [-distance, distance]) {
      const dx = horizontal ? 0 : delta
      const dy = horizontal ? delta : 0
      const from = { x: swipe.fromX + dx, y: swipe.fromY + dy }
      const to = { x: swipe.toX + dx, y: swipe.toY + dy }

      if (
        [from, to].some(
          (p) => p.x < 1 || p.y < 1 || p.x >= shot.width - 1 || p.y >= shot.height - 1 || !contains(port.polygon, p),
        )
      )
        continue

      if (blocked(from, to)) continue

      return { ...swipe, fromX: from.x, fromY: from.y, toX: to.x, toY: to.y }
    }
  }
}
