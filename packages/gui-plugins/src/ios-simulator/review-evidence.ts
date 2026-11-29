import { Predicate } from "effect"
import type { capture } from "./api"

export type Snapshot = Awaited<ReturnType<typeof capture>>

export type Component = Snapshot["elements"][number]

export function properties(element: Component) {
  return {
    label: element.label,
    identifier: element.identifier,
    role: element.role,
    x: String(element.x),
    y: String(element.y),
    width: String(element.width),
    height: String(element.height),
    ...Object.fromEntries(Object.entries(element.attributes ?? {}).map(([key, value]) => [`attributes.${key}`, value])),
  }
}

/** Store the selected component at thumbnail resolution; the full simulator screen stays transient. */
export async function thumbnail(shot: Snapshot, element: Component) {
  const image = new Image()
  image.src = shot.image
  await image.decode()
  const x = Math.max(0, element.x)
  const y = Math.max(0, element.y)
  const width = Math.min(shot.width, element.x + element.width) - x
  const height = Math.min(shot.height, element.y + element.height) - y

  if (width <= 0 || height <= 0) return ""
  const canvas = document.createElement("canvas")
  const scale = Math.min(1, 240 / Math.max(width, height))
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const context = canvas.getContext("2d")

  if (!context) return ""
  const sx = image.naturalWidth / shot.width
  const sy = image.naturalHeight / shot.height
  context.drawImage(image, x * sx, y * sy, width * sx, height * sy, 0, 0, canvas.width, canvas.height)

  return canvas.toDataURL("image/png")
}

export function matchingElement(
  shot: Snapshot,
  item: { identifier: string; targetPath?: readonly number[]; hierarchyKind?: Snapshot["hierarchyKind"] },
) {
  const candidates = shot.elements
    .map((element, index) => ({ element, index }))
    .filter(({ element }) => element.identifier === item.identifier)

  if (item.identifier && candidates.length === 1) return candidates[0].index
  // Older snapshots used the full XCTest tree. The fast accessibility tree has its own index paths.
  if ((shot.hierarchyKind ?? "full") !== (item.hierarchyKind ?? "full")) return

  const samePath = candidates.filter(
    ({ element }) => item.targetPath && JSON.stringify(item.targetPath) === JSON.stringify(element.path),
  )

  return samePath.length === 1 ? samePath[0].index : undefined
}

export async function referenceThumbnail(file: File) {
  const image = await createImageBitmap(file)

  try {
    const canvas = document.createElement("canvas")
    const scale = Math.min(1, 320 / Math.max(image.width, image.height))
    canvas.width = Math.max(1, Math.round(image.width * scale))
    canvas.height = Math.max(1, Math.round(image.height * scale))
    const context = canvas.getContext("2d")

    if (!context) throw new Error("Unable to resize the reference image.")
    context.drawImage(image, 0, 0, canvas.width, canvas.height)

    return canvas.toDataURL("image/png")
  } finally {
    image.close()
  }
}

export async function optionalEvidence<T>(request: Promise<T>) {
  try {
    return await request
  } catch (error) {
    if (error instanceof Error) {
      if (["InvalidRequestError", "SessionNotFoundError"].includes(error.name)) return
      const cause = error.cause

      if (Predicate.hasProperty(cause, "status") && (cause.status === 400 || cause.status === 404)) return
    }

    throw error
  }
}

type Frame = Pick<Component, "x" | "y" | "width" | "height">

const comparisonNames = {
  "spacing:horizontal": "Horizontal gap",
  "spacing:vertical": "Vertical gap",
  "alignment:centerX": "Horizontal center offset",
  "alignment:centerY": "Vertical center offset",
}

export function comparisonName(target: string) {
  return Object.entries(comparisonNames).find(([key]) => key === target)?.[1]
}

export function comparisonMeasurements(selected: Frame, peer: Frame) {
  return [
    {
      target: "spacing:horizontal",
      label: comparisonNames["spacing:horizontal"],
      value: peer.x - (selected.x + selected.width),
    },
    {
      target: "spacing:vertical",
      label: comparisonNames["spacing:vertical"],
      value: peer.y - (selected.y + selected.height),
    },
    {
      target: "alignment:centerX",
      label: comparisonNames["alignment:centerX"],
      value: peer.x + peer.width / 2 - (selected.x + selected.width / 2),
    },
    {
      target: "alignment:centerY",
      label: comparisonNames["alignment:centerY"],
      value: peer.y + peer.height / 2 - (selected.y + selected.height / 2),
    },
  ]
}

export function comparisonPeers(elements: readonly Component[], selected: string) {
  const counts = new Map<string, number>()

  for (const { identifier } of elements) counts.set(identifier, (counts.get(identifier) ?? 0) + 1)

  if (!selected.trim() || counts.get(selected) !== 1) return []

  return elements.filter(
    (element) => element.identifier.trim() && element.identifier !== selected && counts.get(element.identifier) === 1,
  )
}
