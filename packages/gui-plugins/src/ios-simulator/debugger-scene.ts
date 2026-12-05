import { accessibilityVisibleRects } from "./ax-screen-targets"
import type { ServerRef } from "@opencode/plugin/gui"
import type { IosReview } from "@opencode/schema/ios-review"
import type { Capture } from "./resume"
import type { HierarchyElement } from "./hierarchy-model"
import { corners, type Point, type ViewDebuggerRow } from "./view-debugger-model"

type Scene = Awaited<ReturnType<ServerRef["client"]["experimental"]["iosSimulator"]["viewScene"]>>

type Layer = Scene["nodes"][number]

export type SceneCapture = Capture & {
  presentationClips?: ReadonlyMap<string, readonly Point[]>
  presented?: HTMLImageElement
  native?: { scene: Scene; layers: Layer[]; navigator: HierarchyElement[] }
}

export function captureLayers(
  scene: Scene,
  udid: string,
  epoch: number,
  revision: number,
  runtime?: string,
  image = "",
): SceneCapture {
  const layers: Layer[] = []
  const elements: Capture["shot"]["elements"] = []
  const unprojected: Layer[] = []

  for (const layer of scene.nodes) {
    // UIKit bounds are view-local. Only the four converted corners locate a view on the simulator.
    if (!layer.quad) {
      unprojected.push(layer)
      continue
    }

    const xs = layer.quad.map((p) => p.x)
    const ys = layer.quad.map((p) => p.y)
    const x = Math.min(...xs)
    const y = Math.min(...ys)
    elements.push({
      path: layer.path,
      identifier: layer.identifier ?? "",
      label: layer.label ?? "",
      role: layer.className,
      x,
      y,
      width: Math.max(...xs) - x,
      height: Math.max(...ys) - y,
    })
    layers.push(layer)
  }

  return {
    udid,
    scene: epoch,
    revision,
    detail: "full",
    at: scene.capturedAt,
    native: {
      scene,
      layers: layers.concat(unprojected),
      navigator: [
        ...elements,
        ...unprojected.map((layer) => ({
          path: layer.path,
          role: layer.className,
          label: layer.label ?? "",
          identifier: layer.identifier ?? "",
        })),
      ],
    },
    shot: { image, width: scene.screen.width, height: scene.screen.height, runtime, elements },
  }
}

export function debuggerRows(capture: SceneCapture): ViewDebuggerRow[] {
  const elements = capture.native?.navigator ?? capture.shot.elements
  const visible = capture.native ? undefined : accessibilityVisibleRects(capture.shot)
  const byPath = new Map(elements.map((el, i) => [el.path?.join("/"), i]))

  function visibleParent(path?: number[]) {
    if (!path) return

    for (let length = path.length - 1; length >= 0; length--) {
      const index = byPath.get(path.slice(0, length).join("/"))

      if (index !== undefined) return index
    }
  }

  const rows = elements.map((el, index): ViewDebuggerRow => {
    const layer = capture.native?.layers[index]
    const texture = layer?.texture
    const measured = capture.shot.elements[index]

    return {
      index,
      parent: visibleParent(el.path),
      depth: el.path && el.path.length - (layer ? 1 : 0),
      label: el.label || el.identifier || el.role,
      accessibilityRole: layer ? undefined : el.role,
      frame: measured && { x: measured.x, y: measured.y, width: measured.width, height: measured.height },
      visibleFrame: visible && (visible.get(index) ?? null),
      quad: layer && (layer.quad ?? []),
      hidden: layer && (layer.effectivelyHidden ?? (layer.hidden || layer.alpha === 0)),
      zPosition: layer?.zPosition,
      image: texture?.kind === "isolated" ? texture.image : undefined,
      contentsReason: texture?.kind === "unavailable" ? texture.reason : undefined,
    }
  })

  const native = capture.native

  if (!native) return rows
  // UIView sibling z-order is local to its parent. Window levels order separate windows.
  const siblings = new Map<number | undefined, ViewDebuggerRow[]>()

  for (const row of rows) {
    const list = siblings.get(row.parent)

    if (list) list.push(row)
    else siblings.set(row.parent, [row])
  }

  for (const [parent, list] of siblings) {
    list.sort((a, b) => {
      const l = native.layers[a.index]
      const r = native.layers[b.index]

      return (
        (parent === undefined && (l.windowLevel ?? 0) - (r.windowLevel ?? 0)) ||
        l.zPosition - r.zPosition ||
        l.siblingIndex - r.siblingIndex
      )
    })
  }

  const ordered: ViewDebuggerRow[] = []
  const stack = [...(siblings.get(undefined) ?? [])].reverse()

  while (stack.length) {
    const row = stack.pop()!
    ordered.push(row)
    const children = siblings.get(row.index)

    if (children) for (let i = children.length - 1; i >= 0; i--) stack.push(children[i])
  }

  return ordered
}

function winding(polygon: readonly Point[]) {
  return Math.sign(
    polygon.reduce((sum, a, i) => {
      const b = polygon[(i + 1) % polygon.length]

      return sum + a.x * b.y - a.y * b.x
    }, 0),
  )
}

// Clip a projected convex view to the visible bounds inherited from its clipping ancestors.
export function intersect(subject: readonly Point[], clip: readonly Point[]) {
  let polygon = subject
  const direction = winding(clip)

  if (!direction) return []

  for (let i = 0; i < clip.length && polygon.length; i++) {
    const a = clip[i]
    const b = clip[(i + 1) % clip.length]
    const distance = (p: Point) => direction * ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x))
    const output: Point[] = []
    let previous = polygon[polygon.length - 1]
    let from = distance(previous)

    for (const point of polygon) {
      const to = distance(point)

      if (Math.sign(from) * Math.sign(to) < 0) {
        const fraction = from / (from - to)
        output.push({
          x: previous.x + fraction * (point.x - previous.x),
          y: previous.y + fraction * (point.y - previous.y),
        })
      }

      if (to >= 0) output.push(point)
      previous = point
      from = to
    }

    polygon = output
  }

  return polygon
}

export function screenTargets(capture: SceneCapture) {
  const hidden = new Set<number>()
  const clips = new Map<number, readonly Point[]>()

  const targets: {
    index: number
    element: Capture["shot"]["elements"][number]
    clip?: string
    polygon?: readonly Point[]
  }[] = []

  for (const row of debuggerRows(capture)) {
    const parent = row.parent

    if (row.hidden || (parent !== undefined && hidden.has(parent))) {
      hidden.add(row.index)
      continue
    }

    const inherited = parent === undefined ? undefined : clips.get(parent)
    const quad = corners(row)
    const bounds = inherited && quad ? intersect(quad, inherited) : quad
    const node = capture.native?.layers[row.index]
    const own = node && capture.presentationClips?.get(node.instanceId)
    const polygon = own && bounds ? intersect(bounds, own) : bounds
    const clip = (own || node?.clipsToBounds) && polygon ? polygon : inherited

    if (clip) clips.set(row.index, clip)

    const element = capture.shot.elements[row.index]

    if (!element || !polygon || polygon.length < 3 || !winding(polygon)) continue
    const { x, y, width, height } = element

    const rect =
      polygon.length === 4 &&
      polygon.every((p, i) => p.x === (i === 0 || i === 3 ? x : x + width) && p.y === (i < 2 ? y : y + height))

    const outline = rect
      ? undefined
      : `polygon(${polygon.map((p) => `${(100 * (p.x - x)) / width}% ${(100 * (p.y - y)) / height}%`).join(", ")})`

    targets.push({ index: row.index, element, clip: outline, polygon: rect ? undefined : polygon })
  }

  return targets
}

export function selectedLayer(capture: SceneCapture, index: number): IosReview.ViewHierarchy | undefined {
  const layer = capture.native?.layers[index]
  const el = capture.shot.elements[index]
  const path = layer?.path ?? el?.path

  if (!path) return
  const frame = el && { x: el.x, y: el.y, width: el.width, height: el.height }

  const common = {
    coordinateSpace: "screen-points" as const,
    path,
    ...(path.length > (layer ? 1 : 0) && { parentPath: path.slice(0, -1) }),
    capturedAt: capture.at,
    ...(capture.shot.runtime && { runtime: capture.shot.runtime }),
  }

  if (!capture.native || !layer) {
    if (!frame) return

    return {
      ...common,
      kind: "accessibility",
      frame,
      depth: path.length,
      siblingIndex: path.at(-1) ?? 0,
      hierarchyKind: capture.shot.hierarchyKind ?? "full",
    }
  }

  const { scene } = capture.native

  return {
    ...common,
    kind: "sdk",
    ...(frame && { frame }),
    depth: path.length - 1,
    siblingIndex: layer.siblingIndex,
    ...(!scene.truncated && { siblingCount: scene.nodes.filter((n) => n.parentId === layer.parentId).length }),
    instanceId: layer.instanceId,
    className: layer.className,
    localBounds: layer.bounds,
    ...(layer.parentId && { parentInstanceId: layer.parentId }),
    bundleId: scene.bundleId,
    buildId: scene.buildId,
    runtimeSessionId: scene.runtimeSessionId,
    ...(layer.quad && { quad: layer.quad }),
    alpha: layer.alpha,
    hidden: layer.hidden,
    ...(layer.effectivelyHidden !== undefined && { effectivelyHidden: layer.effectivelyHidden }),
    clipsToBounds: layer.clipsToBounds,
    zPosition: layer.zPosition,
    ...(layer.windowLevel !== undefined && { windowLevel: layer.windowLevel }),
  }
}

export function relocateLayer(target: IosReview.ViewHierarchy, next: SceneCapture) {
  const data = next.native

  if (
    !data ||
    target.kind !== "sdk" ||
    target.buildId !== data.scene.buildId ||
    target.bundleId !== data.scene.bundleId ||
    target.runtimeSessionId !== data.scene.runtimeSessionId
  )
    return

  const index = data.layers.findIndex(
    (layer) => layer.instanceId === target.instanceId && layer.path.join("/") === target.path.join("/"),
  )

  if (index >= 0) return index
}
