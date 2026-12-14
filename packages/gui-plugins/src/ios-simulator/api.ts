import type { ServerRef } from "@opencode/plugin/gui"

type SimulatorApi = ServerRef["client"]["experimental"]["iosSimulator"]

export async function capture(
  api: SimulatorApi,
  udid: string,
  signal: AbortSignal,
  detail?: "quick" | "full",
  priority?: "foreground",
) {
  const query = detail === "quick" ? { udid, detail, allowFullFallback: false } : { udid, detail }
  const shot = await api.snapshot(query, { signal, ...(priority === "foreground" && { headers: { Priority: "u=1" } }) })

  if (!shot.image.startsWith("data:image/png;base64,") || !(shot.width > 0 && shot.height > 0)) {
    throw new Error("Invalid simulator screenshot")
  }

  return shot
}

type Geometry = Pick<Awaited<ReturnType<typeof capture>>, "width" | "height" | "elements" | "hierarchyKind">

export function sameTargetGeometry(before: Geometry, after: Geometry) {
  return (
    before.width === after.width &&
    before.height === after.height &&
    before.hierarchyKind === after.hierarchyKind &&
    before.elements.length === after.elements.length &&
    before.elements.every((element, i) => {
      const next = after.elements[i]

      return (
        element.role === next.role &&
        element.identifier === next.identifier &&
        element.x === next.x &&
        element.y === next.y &&
        element.width === next.width &&
        element.height === next.height &&
        element.path?.join("/") === next.path?.join("/") &&
        element.attributes?.bundleIdentifier === next.attributes?.bundleIdentifier &&
        element.attributes?.interfaceOrientation === next.attributes?.interfaceOrientation
      )
    })
  )
}

// A reused cell can have the same identifier and path in a delayed UIKit
// reply but already contain a different item in the displayed AX snapshot.
export function conflictingCells(snapshot: Geometry, layers: Geometry) {
  const cells = new Map<string, string>()

  for (const row of snapshot.elements) {
    if (row.role.endsWith("Cell") && row.identifier && row.path && row.label)
      cells.set(JSON.stringify([row.path, row.identifier]), row.label)
  }

  if (!cells.size) return false

  return layers.elements.some((row) => {
    if (!row.role.endsWith("Cell") || !row.identifier || !row.path || !row.label) return false
    const label = cells.get(JSON.stringify([row.path, row.identifier]))

    return label !== undefined && label !== row.label
  })
}

type ReadSnapshot = () => ReturnType<typeof capture>

// XCTest measures the AX tree and then the PNG. Wait for stable geometry after a scroll.
export async function settledCapture(read: ReadSnapshot, signal: AbortSignal) {
  let before = await read()

  for (let attempt = 0; attempt < 3; attempt++) {
    signal.throwIfAborted()
    const after = await read()
    signal.throwIfAborted()

    if (sameTargetGeometry(before, after)) return after
    before = after
  }

  throw new Error("Simulator hierarchy is still moving. Refresh the snapshot.")
}

// UIKit measures a separate hierarchy. Show its hit targets only if the displayed capture still matches.
export async function confirmedMetadata<T>(
  before: Awaited<ReturnType<typeof capture>>,
  metadata: () => Promise<T | undefined>,
  read: ReadSnapshot,
  signal: AbortSignal,
) {
  const layers = await metadata()
  signal.throwIfAborted()

  if (layers === undefined) return
  const after = await read()
  signal.throwIfAborted()

  if (
    before.image === after.image &&
    sameTargetGeometry(before, after) &&
    before.elements.every(
      (e, i) => e.label === after.elements[i].label && e.attributes?.pid === after.elements[i].attributes?.pid,
    )
  )
    return layers
}
