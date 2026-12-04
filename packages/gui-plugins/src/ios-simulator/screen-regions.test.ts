import { expect, test } from "bun:test"
import { screenRegions, type ScreenRect } from "./screen-regions"
import type { ViewDebuggerRow } from "./view-debugger-model"

function row(
  index: number,
  x: number,
  y: number,
  width: number,
  height: number,
): ViewDebuggerRow & { frame: ScreenRect } {
  return { index, label: String(index), frame: { x, y, width, height } }
}

const area = (rects: readonly ScreenRect[]) => rects.reduce((sum, rect) => sum + rect.width * rect.height, 0)

function covers(rect: ScreenRect, x: number, y: number) {
  return rect.x <= x && x < rect.x + rect.width && rect.y <= y && y < rect.y + rect.height
}

test("screenshot samples belong once to the foremost measured row, including fractional overlap", () => {
  const rows = [row(8, 0, 0, 10, 8), row(70, -2, -2, 14, 12), row(20, 1.25, 1.5, 5, 4), row(5, 4.25, -2, 6, 5)]
  const { base, byRow } = screenRegions(rows, 10, 8)
  expect(base).toEqual([])
  expect(byRow.has(8)).toBe(false)
  expect(area(byRow.get(5)!)).toBe(17.25)
  expect(area(byRow.get(20)!)).toBe(17)
  expect(area(byRow.get(70)!)).toBe(45.75)

  // Omitting the foremost plane when drawing leaves its pixels absent.
  const underneath = [...base, ...byRow.get(20)!, ...byRow.get(70)!]
  expect(underneath.some((r) => covers(r, 5, 2))).toBe(false)
  expect(byRow.get(5)!.some((r) => covers(r, 5, 2))).toBe(true)
})

test("full-screen AX wrappers leave form controls and the foreground picker on their own planes", () => {
  const rows = [
    { ...row(0, 0, 0, 240, 400), accessibilityRole: "XCUIElementTypeApplication" },
    { ...row(1, 0, 0, 240, 400), accessibilityRole: "XCUIElementTypeWindow" },
    { ...row(2, 32, 164, 176, 42), accessibilityRole: "XCUIElementTypeButton" },
    { ...row(3, 20, 264, 200, 30), accessibilityRole: "XCUIElementTypeTextField" },
    { ...row(4, 0, 0, 240, 400), accessibilityRole: "XCUIElementTypeWindow" },
    { ...row(5, -1, -1, 242, 402), accessibilityRole: "XCUIElementTypeOther" },
    { ...row(6, 0, 276, 240, 124), accessibilityRole: "XCUIElementTypePicker" },
  ] as const

  const { byRow, base } = screenRegions(rows, 240, 400)
  expect([...byRow.keys()].sort()).toEqual([2, 3, 6])
  expect(byRow.get(2)).toEqual([rows[2].frame])
  expect(byRow.get(3)).toEqual([{ x: 20, y: 264, width: 200, height: 12 }])
  expect(byRow.get(6)).toEqual([rows[6].frame])
  expect(area(base) + [...byRow.values()].reduce((sum, rects) => sum + area(rects), 0)).toBe(240 * 400)
  // A real full-screen image still covers earlier controls.
  const foreground = { ...rows[4], accessibilityRole: "XCUIElementTypeImage" }
  expect([...screenRegions([...rows, foreground], 240, 400).byRow.keys()]).toEqual([4])
})

test("only visible, projected, axis-aligned areas can claim pixels inside the screen", () => {
  const small = row(10, -1, 4.25, 4, 4)
  const full = row(11, 0, 0, 8, 6)

  const rows = [
    small,
    { ...full, hidden: true },
    { ...full, quad: [] },
    {
      ...full,
      quad: [
        { x: 0, y: 2 },
        { x: 2, y: 0 },
        { x: 4, y: 2 },
        { x: 2, y: 4 },
      ],
    },
    { index: 13, label: "Unprojected" },
    row(14, 0, 0, Infinity, 4),
    row(15, NaN, 0, 4, 4),
    row(16, 0, 0, 0, 4),
    row(17, 1, 1, 1, -1),
    row(18, 8, 0, 2, 6),
  ]

  const { base, byRow } = screenRegions(rows, 8, 6)
  expect([...byRow]).toEqual([[10, [{ x: 0, y: 4.25, width: 3, height: 1.75 }]]])
  expect(area(base)).toBe(42.75)

  for (const [w, h] of [
    [0, 8],
    [Infinity, 6],
    [8, NaN],
  ]) {
    expect(screenRegions(rows, w, h)).toEqual({ base: [], byRow: new Map() })
  }
})

test("crossing strips partition every screen cell and keep untouched rows joined across band boundaries", () => {
  const rows = [row(30, 0, 0, 1, 8), row(11, 1, 1, 2, 5), row(9, 4, 1, 2, 5), row(3, 1, 2, 7, 1), row(1, 2, 4, 4, 1)]
  const { byRow, base } = screenRegions(rows, 8, 8)

  const pieces = [
    ...base.map((rect) => ({ owner: undefined, rect })),
    ...[...byRow].flatMap(([owner, rects]) => rects.map((rect) => ({ owner, rect }))),
  ]

  for (let y = 0.5; y < 8; y++) {
    for (let x = 0.5; x < 8; x++) {
      const expected = rows.findLast((r) => covers(r.frame!, x, y))?.index
      expect(pieces.flatMap((p) => (covers(p.rect, x, y) ? [p.owner] : []))).toEqual([expected])
    }
  }

  expect(area(pieces.map((p) => p.rect))).toBe(64)
  expect(byRow.get(30)).toEqual([rows[0].frame!])
})

test("nested frames keep their visible borders, including shared edges and fully covered rows", () => {
  const rows = [row(54, 1, 1, 10, 7), row(29, 2, 2, 1, 1), row(17, 2, 1, 6, 7), row(2, 3, 2, 4, 5)]
  const { base, byRow } = screenRegions(rows, 9, 9)
  expect(byRow.has(29)).toBe(false)
  expect(byRow.get(54)).toEqual([
    { x: 1, y: 1, width: 1, height: 7 },
    { x: 8, y: 1, width: 1, height: 7 },
  ])
  expect(area(byRow.get(17)!)).toBe(22)
  expect(byRow.get(2)).toEqual([rows[3].frame!])
  expect(area(base)).toBe(25)
})

test("a dense tile sheet keeps every visible owner and emits one rectangle per tile", () => {
  const rows = Array.from({ length: 6400 }, (_, index) => row(index, index % 80, Math.floor(index / 80), 1, 1))
  const { byRow, base } = screenRegions(rows, 80, 80)
  expect(byRow.size).toBe(rows.length)
  expect(
    [...byRow].every(
      ([index, pieces]) => pieces.length === 1 && covers(pieces[0], (index % 80) + 0.5, Math.floor(index / 80) + 0.5),
    ),
  ).toBe(true)
  expect(base).toEqual([])
})

test("coincident AX siblings keep ambiguous pixels on the reference in either traversal order", () => {
  const parent = { ...row(0, 0, 0, 8, 8), accessibilityRole: "Window" }
  const first = { ...row(1, 2, 2, 4, 4), parent: 0, accessibilityRole: "Button" }
  const second = { ...first, index: 2, accessibilityRole: "StaticText" }

  for (const siblings of [
    [first, second],
    [second, first],
  ]) {
    const { byRow, base } = screenRegions([parent, ...siblings], 8, 8)
    expect([...byRow.keys()]).toEqual([])
    expect(area(base)).toBe(64)
  }
})
