import { expect, test } from "bun:test"
import { selectionBounds } from "./review-evidence"

const screen = { width: 402, height: 874 }

function target(x: number, y: number) {
  return { element: { x, y, width: 60, height: 40 } }
}

test("crop includes the connected selection in either order, excluding distant pins", () => {
  const a = target(10, 10)
  const b = target(82, 10)
  const c = target(166, 10)
  const far = target(251, 10)
  const group = { x: 10, y: 10, width: 216, height: 40 }

  expect(selectionBounds(screen, a, [b])).toMatchObject({ ...group, width: 132 })
  expect(selectionBounds(screen, a, [b, c, far])).toMatchObject(group)
  expect(selectionBounds(screen, c, [b, a, far])).toMatchObject(group)
  expect(selectionBounds(screen, a, [c, far])).toMatchObject(a.element)
})

test("crop measures the visible diagonal gap and ignores offscreen elements", () => {
  const a = target(-10, 20)

  expect(selectionBounds(screen, a, [target(68, 78), target(0, -40)])).toMatchObject({
    x: 0,
    y: 20,
    width: 50,
    height: 40,
  })
  expect(selectionBounds(screen, target(0, 874), [a])).toBeUndefined()
})

test("a single SDK crop keeps its mask and grouped crops use projected bounds", () => {
  const polygon = [
    { x: 30, y: 40 },
    { x: 40, y: 60 },
    { x: 50, y: 40 },
  ]

  const sdk = { ...target(300, 300), polygon }

  expect(selectionBounds(screen, sdk, [target(300, 300)])?.polygon).toBe(polygon)
  expect(selectionBounds(screen, sdk, [target(65, 40)])).toEqual({
    x: 30,
    y: 40,
    width: 95,
    height: 40,
    polygon: undefined,
  })
})

test("the empty corner of a projected diamond does not join a distant selection", () => {
  const element = { x: 0, y: 0, width: 10, height: 10 }

  const polygon = [
    { x: 100, y: 0 },
    { x: 200, y: 100 },
    { x: 100, y: 200 },
    { x: 0, y: 100 },
  ]

  const diamond = { element, polygon }

  expect(selectionBounds(screen, diamond, [{ element }])?.polygon).toBe(polygon)
  expect(selectionBounds(screen, diamond, [target(10, 90)])?.polygon).toBeUndefined()
})
