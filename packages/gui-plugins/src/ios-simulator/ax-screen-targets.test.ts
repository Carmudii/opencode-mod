import { expect, test } from "bun:test"
import { accessibilityTargets } from "./ax-screen-targets"

test("clips scrolled cells to measured ancestor viewports without changing their frames or clipping siblings", () => {
  const cell = { role: "Cell", path: [0, 1, 0], label: "Row", identifier: "", x: 10, y: 70, width: 120, height: 60 }

  const elements = [
    cell,
    { ...cell, path: [0], role: "XCUIElementTypeCollectionView", x: 0, y: 100, width: 300, height: 200 },
    { ...cell, path: [0, 1], role: "ScrollView", x: 70, y: 90, width: 200, height: 200 },
    { ...cell, path: [0, 1, 1], y: 20 },
    { ...cell, path: [1], role: "Button" },
  ]

  const hits = accessibilityTargets({ width: 320, height: 600, elements })
  expect(hits.find((hit) => hit.index === 0)).toEqual({ element: cell, index: 0, clip: "inset(50% 0% 0% 50%)" })
  expect(hits.some((hit) => hit.index === 3)).toBe(false)
  expect(hits.find((hit) => hit.index === 4)?.clip).toBeUndefined()
})
