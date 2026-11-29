import type { ServerRef } from "@opencode/plugin/gui"
import type { IosReview } from "@opencode/schema/ios-review"
import type { Capture } from "./resume"
import type { ViewDebuggerRow } from "./view-debugger-model"

type Scene = Awaited<ReturnType<ServerRef["client"]["experimental"]["iosSimulator"]["viewScene"]>>

type Layer = Scene["nodes"][number]

export type SceneCapture = Capture & { native?: { scene: Scene; layers: Layer[] } }

export function captureLayers(
  scene: Scene,
  udid: string,
  epoch: number,
  revision: number,
  runtime?: string,
): SceneCapture {
  const layers: Layer[] = []
  const elements: Capture["shot"]["elements"] = []

  for (const layer of scene.nodes) {
    // UIKit bounds are view-local. Only the four converted corners locate a view on the simulator.
    if (!layer.quad) continue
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
    native: { scene, layers },
    shot: { image: "", width: scene.screen.width, height: scene.screen.height, runtime, elements },
  }
}

export function debuggerRows(capture: SceneCapture): ViewDebuggerRow[] {
  const elements = capture.shot.elements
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

    return {
      index,
      parent: visibleParent(el.path),
      depth: el.path && el.path.length - (layer ? 1 : 0),
      label: el.label || el.identifier || el.role,
      frame: { x: el.x, y: el.y, width: el.width, height: el.height },
      quad: layer?.quad,
      hidden: layer && (layer.effectivelyHidden ?? (layer.hidden || layer.alpha === 0)),
      zPosition: layer?.zPosition,
      image: texture?.kind === "isolated" ? texture.image : undefined,
      contentsReason: texture?.kind === "unavailable" ? texture.reason : undefined,
    }
  })

  if (!capture.native) return rows
  // UIView sibling z-order is local to its parent. Window levels order separate windows.
  const ranks = new Map(capture.native.scene.nodes.map((n) => [n.path.join("/"), n]))

  return rows.sort((a, b) => {
    const left = elements[a.index].path!
    const right = elements[b.index].path!

    for (let i = 0; i < Math.min(left.length, right.length); i++) {
      if (left[i] === right[i]) continue
      const l = ranks.get(left.slice(0, i + 1).join("/"))
      const r = ranks.get(right.slice(0, i + 1).join("/"))

      return (
        (i === 0 && (l?.windowLevel ?? 0) - (r?.windowLevel ?? 0)) ||
        (l?.zPosition ?? 0) - (r?.zPosition ?? 0) ||
        left[i] - right[i]
      )
    }

    return left.length - right.length
  })
}

export function selectedLayer(capture: SceneCapture, index: number): IosReview.ViewHierarchy | undefined {
  const el = capture.shot.elements[index]

  if (!el?.path) return
  const path = el.path
  const layer = capture.native?.layers[index]

  const common = {
    coordinateSpace: "screen-points" as const,
    path,
    ...(path.length > (layer ? 1 : 0) && { parentPath: path.slice(0, -1) }),
    frame: { x: el.x, y: el.y, width: el.width, height: el.height },
    capturedAt: capture.at,
    ...(capture.shot.runtime && { runtime: capture.shot.runtime }),
  }

  if (!capture.native || !layer) {
    return {
      ...common,
      kind: "accessibility",
      depth: path.length,
      siblingIndex: path.at(-1) ?? 0,
      hierarchyKind: capture.shot.hierarchyKind ?? "full",
    }
  }

  const { scene } = capture.native

  return {
    ...common,
    kind: "sdk",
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
