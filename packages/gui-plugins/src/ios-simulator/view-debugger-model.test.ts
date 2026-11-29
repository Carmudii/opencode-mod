import { expect, test } from "bun:test"
import {
  contains,
  drawingGroups,
  paintOrder,
  stackLayers,
  corners,
  descendants,
  initialCamera,
  localImage,
  screenImage,
  pickPlane,
  projector,
  textureMatrix,
  unproject,
  zoomAt,
  type ViewDebuggerRow,
} from "./view-debugger-model"

const rect = { x: 0, y: 0, width: 20, height: 10 }

const row: ViewDebuggerRow = { index: 9, depth: 0, label: "Test", frame: rect }

const quad = [
  { x: 8, y: 2 },
  { x: 27, y: 12 },
  { x: 19, y: 22 },
  { x: 2, y: 14 },
]

test("picks the painted quadrilateral, including shared edges in front-to-back order", () => {
  const a = { index: 4, quad: corners(row)! },
    b = { index: 8, quad }

  expect(pickPlane([a, b], { x: 8, y: 6 })?.index).toBe(8)
  expect(pickPlane([a, b], { x: 2, y: 3 })?.index).toBe(4)
  expect(pickPlane([a, b], { x: 27, y: 2 })).toBeUndefined()
  expect(contains(quad, quad[2])).toBe(true)
  expect(contains([...quad].reverse(), quad[2])).toBe(true)
  expect(corners({ ...row, quad: [quad[0], quad[2], quad[1], quad[3]] })).toBeUndefined()
})

test("the CSS content transform lands on the four pick corners for perspective and affine quads", () => {
  for (const q of [quad, corners(row)!]) {
    const m = textureMatrix(q, 20, 10)!

    for (const [i, p] of corners(row)!.entries()) {
      const den = m[3] * p.x + m[7] * p.y + m[15]
      expect((m[0] * p.x + m[4] * p.y + m[12]) / den).toBeCloseTo(q[i].x, 8)
      expect((m[1] * p.x + m[5] * p.y + m[13]) / den).toBeCloseTo(q[i].y, 8)
    }
  }
})

test("entry and reset show coincident layers face-on; an orbit exposes their depth", () => {
  const c = initialCamera()
  const viewport = { x: 1200, y: 900 }
  const p = { x: 110, y: 220 }
  const flat = projector(393, 852, viewport, c, 3)
  expect(flat(p, 0)).toEqual(flat(p, c.spacing))
  expect(flat({ x: p.x + 1, y: p.y }, 0).y).toBe(flat(p, 0).y)
  const turned = projector(393, 852, viewport, { ...c, yaw: 16, pitch: -8 }, 3)
  expect(turned(p, 0)).not.toEqual(turned(p, c.spacing))
})

test("projection separates depths and remains invertible at allowed extremes", () => {
  for (const yaw of [-80, 0, 80]) {
    const project = projector(393, 852, { x: 320, y: 500 }, { ...initialCamera(), yaw, pitch: 75 }, 12)
    const a = quad.map((p) => project(p, 0))
    expect(contains(a, project({ x: 14, y: 12 }, 0))).toBe(true)
    expect(project(quad[0], 0)).not.toEqual(project(quad[0], 16))
  }
})

test("subtree follows captured indices, terminates on cycles and rejects external contents", () => {
  const rows = [
    { ...row, index: 4, parent: 8 },
    { ...row, index: 8, parent: 4 },
    { ...row, index: 14, parent: 4 },
    { ...row, index: 2 },
  ]

  expect([...descendants(rows, 4)].sort()).toEqual([14, 4, 8].sort())
  const large = "data:image/png;base64," + "A".repeat(12 * 1024 * 1024)
  expect(screenImage(large)).toBe(large)
  expect(localImage(large)).toBeUndefined()
  expect(screenImage("https://example.invalid/image.png")).toBeUndefined()
  expect(screenImage("data:image/svg+xml;base64,AA==")).toBeUndefined()
  expect(localImage("https://example.invalid/image.png")).toBeUndefined()
  expect(localImage("data:image/svg+xml;base64,AA==")).toBeUndefined()
})

test("spacing separates equal siblings and overlapping subtrees while zero preserves captured paint order", () => {
  const source = [
    { ...row, index: 11, depth: 2 },
    { ...row, index: 19, parent: 11, depth: 3 },
    { ...row, index: 25, depth: 2 },
    { ...row, index: 30, depth: 1, frame: { ...rect, x: 40 } },
    { ...row, index: 50, depth: 2, frame: { ...rect, x: 20 } },
    { ...row, index: 66, depth: undefined },
  ]

  const input = source.map((row) => ({ row, quad: corners(row)!, depth: row.depth ?? 0 }))
  const layers = stackLayers(input)
  expect(layers.map((p) => p.tier)).toEqual([2, 3, 4, 1, 2, 0])
  expect(layers[2].row.depth).toBe(2)
  expect(paintOrder(layers, 0).map((p) => p.row.index)).toEqual(source.map((r) => r.index))
  expect(paintOrder(layers, 40).map((p) => p.row.index)).toEqual([66, 30, 11, 50, 19, 25])
})

test("off-center zoom keeps the same picked layer point at the cursor, including clamped zoom", () => {
  for (const viewport of [
    { x: 320, y: 400 },
    { x: 1600, y: 900 },
  ]) {
    const c = { ...initialCamera(), yaw: -26, pitch: 12, pan: { x: 28, y: -47 } }
    const point = { x: 33, y: 120 }
    const screen = projector(393, 852, viewport, c, 128)(point, 64)

    for (const factor of [0.01, 2, 100]) {
      const projected = projector(393, 852, viewport, zoomAt(c, viewport, factor, screen), 128)(point, 64)
      expect(projected.x).toBeCloseTo(screen.x, 8)
      expect(projected.y).toBeCloseTo(screen.y, 8)
    }

    const project = projector(393, 852, viewport, c, 128)
    const anchor = unproject(project, screen, 64)!
    expect(anchor.x).toBeCloseTo(point.x, 8)
    expect(anchor.y).toBeCloseTo(point.y, 8)
  }
})

test("overlap picking cycles real paint order and skips unrelated bounds", () => {
  const all = Array.from({ length: 600 }, (_, index) => ({ index, quad }))
  const point = { x: 14, y: 13 }
  let hit = pickPlane(all, point)

  for (let i = 599; i >= 0; i--) {
    expect(hit?.index).toBe(i)
    hit = pickPlane(all, point, hit)
  }

  expect(hit?.index).toBe(599)
  expect(pickPlane(all, { x: 80, y: 13 })).toBeUndefined()
})

test("large scenes retain every projected index with bounded wireframe groups", () => {
  expect(corners({ index: 2, label: "Unprojected" })).toBeUndefined()
  const layers = Array.from({ length: 4000 }, (_, index) => ({ row: { index, label: "View" } }))

  const images = new Map([
    [27, "sample"],
    [2193, "sample"],
  ])

  const groups = drawingGroups(layers, images, 1)
  expect(groups).toHaveLength(7)
  expect(
    groups.flatMap((group) =>
      "row" in group ? [group.row.index] : Array.from({ length: group.end - group.start }, (_, i) => group.start + i),
    ),
  ).toEqual(layers.map((p) => p.row.index))
})
