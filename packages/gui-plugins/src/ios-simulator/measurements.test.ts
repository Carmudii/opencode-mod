import { expect, test } from "bun:test"
import { compareMeasurements, measurementIndex, selectionMeasurements, type Target } from "./measurements"
import type { Component } from "./review-evidence"
import type { SceneCapture } from "./debugger-scene"

function row(
  path: number[] | undefined,
  label: string,
  x: number,
  y: number,
  width: number,
  height: number,
): Component {
  return { path, label, identifier: "", role: "View", x, y, width, height }
}

const body = row([], "Body", 0, 28, 160, 180)

const heading = row([0], "Heading", 24, 44, 112, 28)

const short = row([1], "Short", 24, 80, 12, 32)

const next = row([2], "Continue", 24, 120, 112, 36)

function geometry(elements: Component[], replace?: (targets: Target[]) => Target[]) {
  const capture: SceneCapture = {
    udid: "a",
    scene: 1,
    revision: 0,
    detail: "full",
    at: "now",
    shot: { image: "", width: 160, height: 256, elements },
  }

  const targets = elements.map((element, index) => ({ element, index }))

  return measurementIndex(capture, replace?.(targets) ?? targets)
}

test("measures each side of the child envelope and both empty rows in simulator points", () => {
  const index = geometry([body, heading, short, next, row([0, 0], "Nested", 30, 48, 8, 8)])
  const layout = selectionMeasurements(index, 0)!
  expect(layout.children).toEqual([heading, short, next])
  expect(layout.bands.filter((b) => b.kind === "inset").map((b) => [b.side, b.value])).toEqual([
    ["left", 24],
    ["right", 24],
    ["top", 16],
    ["bottom", 52],
  ])
  expect(layout.bands.filter((b) => b.kind === "gap")).toEqual([
    { x: 24, y: 72, width: 12, height: 8, axis: "y", value: 8, kind: "gap", side: "bottom" },
    { x: 24, y: 112, width: 12, height: 8, axis: "y", value: 8, kind: "gap", side: "bottom" },
  ])
  expect(layout.rulers).toEqual([])
})

test("compares an overlapping axis by corresponding edges and the separated axis by the facing edges", () => {
  const index = geometry([body, short, next])
  const selected = selectionMeasurements(index, 1)!.target
  const result = compareMeasurements(index, selected, 2)!
  expect(result.rulers.map((r) => [r.kind, r.side, Math.abs(r.to - r.from)])).toEqual([
    ["offset", "right", 100],
    ["gap", "bottom", 8],
  ])
  expect(compareMeasurements(index, selected, 1)).toBeUndefined()
  expect(compareMeasurements(index, selected, 99)).toBeUndefined()
  const nested = compareMeasurements(index, selected, 0)!
  expect(nested.rulers.map((r) => r.side)).toEqual(["left", "right", "top", "bottom"])
})

test("keeps nearest siblings in the same measured branch and uses the direct parent for the other sides", () => {
  const selected = row([1], "Target", 54, 88, 48, 32)
  const near = row([0], "Left", 20, 90, 22, 25)
  const far = row([2], "Far", 0, 92, 12, 14)
  const nonSibling = row([3, 0], "Other", 49, 90, 4, 25)
  const diagonal = row([4], "Diagonal", 103, 60, 8, 12)
  const hidden = { ...row([5], "Hidden", 52, 90, 1, 20), attributes: { hidden: "true" } }
  const index = geometry([body, near, selected, far, nonSibling, diagonal, hidden])
  const layout = selectionMeasurements(index, 2)!
  expect(layout.rulers.map((r) => [r.kind, r.side, Math.abs(r.to - r.from)])).toEqual([
    ["gap", "left", 12],
    ["inset", "right", 58],
    ["inset", "top", 60],
    ["inset", "bottom", 88],
  ])
  expect(selectionMeasurements(index, 6)).toBeUndefined()
})

test("missing paths, clipped edges and unmeasured screen relationships never supply spacing", () => {
  const loose = row(undefined, "Loose", 15, 20, 12.5, 6)

  const index = geometry([loose, body, short, next], (targets) =>
    targets.map((t) => (t.index === 2 ? { ...t, clip: "projected polygon" } : t)),
  )

  expect(selectionMeasurements(index, 0)).toMatchObject({ target: { element: { width: 12.5 } }, bands: [], rulers: [] })
  expect(selectionMeasurements(index, 1)?.bands).toEqual([])
  expect(selectionMeasurements(index, 2)?.rulers).toEqual([])
  expect(compareMeasurements(index, index.byIndex.get(2)!, 3)).toBeUndefined()
  expect(selectionMeasurements(index, 999)).toBeUndefined()
})

test("overlapping and diagonal child extents do not produce an invented intervening band", () => {
  const index = geometry([
    body,
    row([0], "First", 20, 30, 32, 56),
    row([1], "Second", 34, 66, 32, 20),
    row([2], "Diagonal", 100, 100, 12, 14),
  ])

  expect(selectionMeasurements(index, 0)!.bands.filter((b) => b.kind === "gap")).toEqual([])
})

test("ancestor visibility and partially offscreen peers are respected independently of enabled state", () => {
  const invisible = { ...row([0], "Hidden parent", 10, 40, 100, 100), attributes: { visible: "false" } }
  const disabled = { ...row([1], "Disabled", 20, 88, 40, 30), attributes: { enabled: "false" } }

  const index = geometry([
    body,
    invisible,
    row([0, 0], "Nested", 16, 50, 10, 10),
    disabled,
    row([2], "Clipped", 150, 90, 30, 24),
  ])

  expect(selectionMeasurements(index, 2)).toBeUndefined()
  expect(selectionMeasurements(index, 3)!.rulers.find((r) => r.side === "right")).toMatchObject({
    kind: "inset",
    name: "Body",
  })
  expect(compareMeasurements(index, index.byIndex.get(3)!, 4)).toBeUndefined()
})

test("gaps in a grid respect both columns and the empty span between them", () => {
  const index = geometry([
    body,
    row([0], "A", 20, 40, 20, 20),
    row([1], "B", 80, 40, 20, 20),
    row([2], "C", 20, 68, 20, 20),
    row([3], "D", 80, 68, 20, 20),
  ])

  const gaps = selectionMeasurements(index, 0)!.bands.filter((b) => b.kind === "gap" && b.axis === "y")
  expect(gaps.map((b) => [b.x, b.width, b.value])).toEqual([
    [20, 20, 8],
    [80, 20, 8],
  ])
})

test("duplicate parent paths cannot establish an automatic sibling relationship", () => {
  const index = geometry([body, { ...body, label: "Other container" }, short, next])
  expect(selectionMeasurements(index, 2)!.rulers).toEqual([])
})
