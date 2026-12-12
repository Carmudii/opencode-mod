import { IosSimulator } from "@opencode/schema/ios-simulator"
import type { IosReview } from "@opencode/schema/ios-review"
import { Option, Schema } from "effect"
import type { capture } from "./api"
import { intersect } from "./debugger-scene"
import type { Point } from "./view-debugger-model"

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

type CropTarget = { element: Frame; polygon?: readonly Point[] }

const cropGap = 24

function rectangle(left: number, top: number, right: number, bottom: number) {
  return [
    { x: left, y: top },
    { x: right, y: top },
    { x: right, y: bottom },
    { x: left, y: bottom },
  ]
}

function nearEdge(points: readonly Point[], outline: readonly Point[]) {
  return outline.some((a, i) => {
    const b = outline[(i + 1) % outline.length]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const lengthSquared = dx * dx + dy * dy

    return points.some((p) => {
      const x = p.x - a.x
      const y = p.y - a.y
      const t = lengthSquared ? Math.min(1, Math.max(0, (x * dx + y * dy) / lengthSquared)) : 0

      return Math.hypot(x - t * dx, y - t * dy) <= cropGap
    })
  })
}

function visibleBounds(shot: Pick<Snapshot, "width" | "height">, { element, polygon: quad }: CropTarget) {
  const polygon = quad && intersect(quad, rectangle(0, 0, shot.width, shot.height))
  const xs = polygon?.map((p) => p.x)
  const ys = polygon?.map((p) => p.y)
  const left = Math.max(0, xs ? Math.min(...xs) : element.x)
  const top = Math.max(0, ys ? Math.min(...ys) : element.y)
  const right = Math.min(shot.width, xs ? Math.max(...xs) : element.x + element.width)
  const bottom = Math.min(shot.height, ys ? Math.max(...ys) : element.y + element.height)

  if (right > left && bottom > top) return { left, top, right, bottom, polygon, outline: quad }
}

// Follow actual neighbors, never the empty corners of a growing bounding box.
export function selectionBounds(
  shot: Pick<Snapshot, "width" | "height">,
  primary: CropTarget,
  peers: readonly CropTarget[],
) {
  const first = visibleBounds(shot, primary)

  if (!first) return
  const rest = peers.flatMap((target) => visibleBounds(shot, target) ?? [])

  return takeGroup(first, rest).frame
}

type Visible = NonNullable<ReturnType<typeof visibleBounds>>

export function selectionGroups(
  shot: Pick<Snapshot, "width" | "height">,
  targets: readonly (CropTarget & { index: number })[],
) {
  const rest = targets.flatMap((target) => {
    const bounds = visibleBounds(shot, target)

    return bounds ? [{ ...bounds, index: target.index }] : []
  })

  const frames: Frame[] = []
  const grouped = new Set<number>()

  while (rest.length > 1) {
    const { frame, members } = takeGroup(rest.pop()!, rest)

    if (members.length < 2) continue
    frames.push(frame)

    for (const member of members) grouped.add(member.index)
  }

  return { frames, grouped }
}

function takeGroup<T extends Visible>(first: T, rest: T[]) {
  const group = [first]
  const bounds = { ...first }

  for (const a of group) {
    for (let i = rest.length - 1; i >= 0; i--) {
      const b = rest[i]
      const dx = Math.max(0, a.left - b.right, b.left - a.right)
      const dy = Math.max(0, a.top - b.bottom, b.top - a.bottom)

      if (Math.hypot(dx, dy) > cropGap) continue

      if (a.polygon || b.polygon) {
        const p = a.polygon ?? rectangle(a.left, a.top, a.right, a.bottom)
        const q = b.polygon ?? rectangle(b.left, b.top, b.right, b.bottom)

        if (!intersect(p, q).length && !nearEdge(p, q) && !nearEdge(q, p)) continue
      }

      rest.splice(i, 1)
      group.push(b)
      bounds.left = Math.min(bounds.left, b.left)
      bounds.top = Math.min(bounds.top, b.top)
      bounds.right = Math.max(bounds.right, b.right)
      bounds.bottom = Math.max(bounds.bottom, b.bottom)
    }
  }

  return {
    members: group,
    frame: {
      x: bounds.left,
      y: bounds.top,
      width: bounds.right - bounds.left,
      height: bounds.bottom - bounds.top,
      polygon: group.length === 1 ? first.outline : undefined,
    },
  }
}

/** Store the selected component at thumbnail resolution; the full simulator screen stays transient. */
export async function thumbnail(
  shot: Snapshot,
  element: Frame,
  outline?: readonly Point[],
  peers: readonly CropTarget[] = [],
) {
  const bounds = selectionBounds(shot, { element, polygon: outline }, peers)

  if (!bounds) return ""
  const { x, y, width, height, polygon } = bounds
  const image = new Image()
  image.src = shot.image
  await image.decode()
  const canvas = document.createElement("canvas")
  const scale = Math.min(1, 240 / Math.max(width, height))
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const context = canvas.getContext("2d")

  if (!context) return ""

  if (polygon) {
    context.beginPath()

    for (const p of polygon) context.lineTo(((p.x - x) * canvas.width) / width, ((p.y - y) * canvas.height) / height)
    context.closePath()
    context.clip()
  }

  const sx = image.naturalWidth / shot.width
  const sy = image.naturalHeight / shot.height
  context.drawImage(image, x * sx, y * sy, width * sx, height * sy, 0, 0, canvas.width, canvas.height)

  return canvas.toDataURL("image/png")
}

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const application = Schema.Struct({
  label: Schema.String,
  identifier: Schema.String,
  pid: Schema.optionalKey(Schema.String),
  bundleIdentifier: Schema.optionalKey(Schema.String),
})

const readAX = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      ax: Schema.Struct({
        label: Schema.String,
        role: Schema.String,
        identifierCount: Schema.optionalKey(count),
        signatureCount: Schema.optionalKey(count),
        application: Schema.optionalKey(application),
      }),
    }),
  ),
)

export type ElementLocator = Pick<Component, "identifier" | "label" | "role"> & {
  hierarchyKind: NonNullable<Snapshot["hierarchyKind"]>
  targetPath?: readonly number[]
  identifierCount: number
  signatureCount?: number
  application?: typeof application.Type
}

type MeasuredTree = Pick<Snapshot, "elements" | "hierarchyKind" | "width" | "height">

const applicationRole = /^(?:AX|XCUIElementType)?Application$/

const validBundleId = Schema.is(IosSimulator.ViewSceneInput.fields.bundleId)

export function measuredForeground(shot: Pick<Snapshot, "elements">) {
  const root = shot.elements[0]

  if (root?.path?.length !== 0 || !applicationRole.test(root.role)) return
  const bundleId = root.attributes?.bundleIdentifier

  if (validBundleId(bundleId)) return { bundleId, orientation: root.attributes?.interfaceOrientation }
}

function foregroundApplication(shot: MeasuredTree, element: Component) {
  const first = shot.elements[0]

  const root =
    first?.path?.length === 0 && applicationRole.test(first.role)
      ? first
      : shot.hierarchyKind !== "accessibility" && element.path?.[0] === 0
        ? shot.elements.find((row) => row.path?.length === 1 && row.path[0] === 0)
        : undefined

  if (!root) return

  if (!applicationRole.test(root.role)) {
    // Older full captures can expose the app as a named, screen-sized wrapper under an anonymous root.
    const outer = root.ancestors?.[0]
    const child = element === root ? shot.elements.find((row) => row.path?.[0] === 0 && row.path.length > 1) : element
    const owner = child?.ancestors?.find((row) => row.path.length === 1 && row.path[0] === 0)

    if (
      root.role ||
      root.identifier ||
      !root.label ||
      root.attributes?.accessibilityText !== root.label ||
      root.x !== 0 ||
      root.y !== 0 ||
      root.width !== shot.width ||
      root.height !== shot.height ||
      outer?.path.length !== 0 ||
      outer.label ||
      outer.role ||
      outer.identifier ||
      owner?.label !== root.label ||
      owner.role !== root.role ||
      owner.identifier !== root.identifier
    )
      return
  }

  const pid = root.attributes?.pid
  const bundleIdentifier = root.attributes?.bundleIdentifier

  return {
    label: root.label.length <= 256 ? root.label.trim() : "",
    identifier: root.identifier.length <= 256 ? root.identifier.trim() : "",
    ...(pid && /^[1-9]\d{0,9}$/.test(pid) && { pid }),
    ...(bundleIdentifier && bundleIdentifier.length <= 255 && { bundleIdentifier }),
  }
}

// Read the foreground identity independently of whether the pressed row survived this sample.
export function conflictingApplications(before: MeasuredTree, after: MeasuredTree) {
  function identity(shot: MeasuredTree) {
    const root =
      shot.elements[0]?.path?.length === 0 && applicationRole.test(shot.elements[0].role)
        ? shot.elements[0]
        : shot.elements.find((row) => row.path?.length === 1 && row.path[0] === 0)

    return root && foregroundApplication(shot, root)
  }

  const a = identity(before)
  const b = identity(after)

  return (
    !!a &&
    !!b &&
    (["label", "identifier", "pid", "bundleIdentifier"] as const).some((key) => a[key] && b[key] && a[key] !== b[key])
  )
}

export function elementLocator(shot: MeasuredTree, element: Component): ElementLocator {
  const { identifier, label, role, path } = element
  const candidates = shot.elements.filter((row) => row.identifier === identifier)

  return {
    identifier,
    label,
    role,
    targetPath: path,
    hierarchyKind: shot.hierarchyKind ?? "full",
    identifierCount: candidates.length,
    signatureCount: candidates.filter((row) => row.label === label && row.role === role).length,
    application: foregroundApplication(shot, element),
  }
}

function inApplication(shot: MeasuredTree, index: number, before: ElementLocator["application"]) {
  const now = foregroundApplication(shot, shot.elements[index])

  if (!before || !now) return before === now ? index : undefined
  const shared = (["label", "identifier", "pid", "bundleIdentifier"] as const).filter((key) => before[key] && now[key])

  // A legacy display name alone cannot establish the bundle that owns a new capture.
  if (shared.length === 1 && shared[0] === "label" && before.bundleIdentifier !== now.bundleIdentifier) return

  if (shared.length && shared.every((key) => before[key] === now[key])) return index
}

export function matchingElement(shot: MeasuredTree, item: ElementLocator) {
  const candidates = shot.elements
    .map((element, index) => ({ element, index }))
    .filter(({ element }) => element.identifier === item.identifier)

  if (item.identifier && item.identifierCount === 1 && candidates.length === 1)
    return inApplication(shot, candidates[0].index, item.application)
  // Older snapshots used the full XCTest tree. The fast accessibility tree has its own index paths.
  const path = item.targetPath?.join("/")

  if (path === undefined || (shot.hierarchyKind ?? "full") !== item.hierarchyKind || (!item.label && !item.role)) return
  const peers = candidates.filter(({ element }) => element.label === item.label && element.role === item.role)

  // An indistinguishable sibling can inherit the selected sibling's path when the list shrinks.
  if (peers.length !== item.signatureCount) return
  const samePath = peers.filter(({ element }) => element.path?.join("/") === path)

  return samePath.length === 1 ? inApplication(shot, samePath[0].index, item.application) : undefined
}

export function matchingReviewElement(
  shot: Snapshot,
  row: Pick<IosReview.Draft, "identifier" | "title" | "properties" | "accessibilityPath">,
  historical = false,
) {
  const ax = Option.getOrUndefined(readAX(row.properties))?.ax
  const path = row.accessibilityPath

  if (ax?.identifierCount !== undefined)
    return matchingElement(shot, {
      identifier: row.identifier,
      label: ax.label,
      role: ax.role,
      identifierCount: ax.identifierCount,
      signatureCount: ax.signatureCount,
      application: ax.application,
      targetPath: path?.path,
      hierarchyKind: path?.kind ?? "full",
    })

  // A legacy review can be read at its recorded location even if it lacks the counts needed to move a marker.
  if (!historical || !path || path.kind !== (shot.hierarchyKind ?? "full") || (!ax && !row.identifier)) return
  const location = path.path.join("/")

  const matches = shot.elements.flatMap((element, index) =>
    element.identifier === row.identifier &&
    element.path?.join("/") === location &&
    (ax ? element.label === ax.label && element.role === ax.role : element.label === row.title)
      ? [index]
      : [],
  )

  return matches.length === 1 ? inApplication(shot, matches[0], ax?.application) : undefined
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
