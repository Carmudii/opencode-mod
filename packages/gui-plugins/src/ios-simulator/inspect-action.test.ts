import { expect, test } from "bun:test"
import type { SceneCapture } from "./debugger-scene"
import { guardKeyboardSwipe, keyboardSwipe } from "./inspect-action"

const swipe = keyboardSwipe("ArrowDown", 0.5, 0.5, 100, 200)!

function row(role: string, path: number[], x = 0, width = 100, y = 0, height = 200) {
  return { role, path, x, width, y, height, identifier: "", label: "" }
}

function capture(...elements: ReturnType<typeof row>[]): SceneCapture {
  return {
    udid: "a",
    scene: 1,
    revision: 1,
    detail: "full",
    at: "",
    shot: { elements, width: 100, height: 200, image: "" },
  }
}

test("fixed buttons and controls over an unrelated list do not receive contact", () => {
  const button = row("UIButton", [1])
  expect(guardKeyboardSwipe(capture(button), swipe)).toBeUndefined()
  expect(guardKeyboardSwipe(capture(row("XCUIElementTypeTable", [0]), button), swipe)).toBeUndefined()
  expect(guardKeyboardSwipe(undefined, swipe)).toBeUndefined()
})

test("a button label can use a parallel lane only within its scrollport", () => {
  const port = row("XCUIElementTypeScrollView", [0])
  const button = row("XCUIElementTypeButton", [0, 0], 30, 40)
  const text = row("XCUIElementTypeStaticText", [0, 0, 0], 35, 30)
  const nested = row("UICollectionView", [0, 1], 0, 30)
  expect(guardKeyboardSwipe(capture(port, button, text, nested), swipe)).toEqual({ ...swipe, fromX: 74, toX: 74 })
  expect(
    guardKeyboardSwipe(capture(port, button, text, nested, row("UISwitch", [0, 2], 70, 30)), swipe),
  ).toBeUndefined()
})

test("plain labels and charts keep the requested track, clipped controls are ignored", () => {
  const text = row("StaticText", [0])
  expect(guardKeyboardSwipe(capture(text), swipe)).toBe(swipe)
  expect(guardKeyboardSwipe(capture(row("Chart", [0])), swipe)).toBe(swipe)
  expect(guardKeyboardSwipe(capture(row("ScrollView", [1], 0, 20), row("Button", [1, 0])), swipe)).toBe(swipe)
})

test("a wide simulator button can use the gutter of its measured parent", () => {
  const scene = capture(
    row("ScrollView", [0], 0, 393, 0, 852),
    row("Button", [0, 0], 40, 300, 306, 220),
    row("Button", [1], 40, 300, 70, 150),
  )

  scene.shot.width = 393
  scene.shot.height = 852
  const requested = keyboardSwipe("ArrowDown", 0.5, 0.5, 393, 852)!
  expect(guardKeyboardSwipe(scene, requested)?.fromX).toBeGreaterThan(340)
  expect(guardKeyboardSwipe(scene, keyboardSwipe("ArrowDown", 0.5, 0.15, 393, 852)!)).toBeUndefined()
})

test.each([
  ["XCUIElementTypeTable", "XCUIElementTypeCell"],
  ["UICollectionView", "UICollectionViewCell"],
])("full-width rows in %s scroll while an embedded button keeps its guard", (list, cell) => {
  const rows = [0, 1, 2].map((index) => row(cell, [0, index], 0, 100, index * 64, 64))
  const port = row(list, [0])
  expect(guardKeyboardSwipe(capture(port, ...rows), swipe)).toBe(swipe)
  const button = row("UIButton", [0, 1, 0], 30, 40, 70, 50)
  expect(guardKeyboardSwipe(capture(port, ...rows, button), swipe)).toEqual({ ...swipe, fromX: 26, toX: 26 })
  expect(guardKeyboardSwipe(capture(port, ...rows, row("UIButton", [1])), swipe)).toBeUndefined()
  expect(guardKeyboardSwipe(capture(port, row(cell, [1])), swipe)).toBeUndefined()
})

test("retargeting while measurements are pending stays inside the measured carousel", () => {
  const arrow = keyboardSwipe("ArrowRight", 0.6, 0.5, 100, 200)!
  const region = row("CollectionView", [0, 0], 30, 65, 75, 50)
  const scene = capture(row("ScrollView", [0]), region, row("StaticText", [0, 0, 0], 35, 40, 90, 20))
  expect(guardKeyboardSwipe(scene, arrow, true)).toBe(arrow)
  expect(guardKeyboardSwipe(capture(row("Chart", [0])), arrow, true)).toBeUndefined()
  expect(guardKeyboardSwipe(scene, { ...arrow, toX: 20 }, true)).toBeUndefined()
  expect(guardKeyboardSwipe(capture(region, row("Button", [1], 40, 10)), arrow, true)).toBeUndefined()
})
