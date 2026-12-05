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

// XCTest measures the AX tree and then the PNG. The optional UIKit read is a separate request.
// After a guest scroll, bracket that request before exposing its targets over the screenshot.
export async function settledCapture<T>(
  read: () => ReturnType<typeof capture>,
  metadata: (shot: Awaited<ReturnType<typeof capture>>) => Promise<T>,
  signal: AbortSignal,
) {
  let before = await read()
  for (let attempt = 0; attempt < 3; attempt++) {
    signal.throwIfAborted()
    const layers = await metadata(before)
    signal.throwIfAborted()
    const after = await read()
    signal.throwIfAborted()
    if (sameTargetGeometry(before, after)) {
      if (before.image === after.image && before.elements.every((e, i) => e.label === after.elements[i].label))
        return { shot: after, metadata: layers }
      // A ticker may repaint every observation. Only the latest AX targets belong to this image.
      if (!layers || attempt === 2) return { shot: after, metadata: undefined }
    }
    before = after
  }
  throw new Error("Simulator hierarchy is still moving. Refresh the snapshot.")
}
