import { expect, test } from "bun:test"
import {
  contains,
  paintOrder,
  stackLayers,
  corners,
  descendants,
  initialCamera,
  localImage,
  pickPlane,
  projector,
  textureMatrix,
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
