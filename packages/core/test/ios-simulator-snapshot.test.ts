import { expect, test } from "bun:test"
import { snapshotElements, snapshotScreen } from "../src/ios-simulator"

test("pairs AX screen points with a screenshot in the same orientation", () => {
  const root = { attributes: { bounds: "[0,0][393,852]" } }
  expect(snapshotScreen(root, 1179, 2556)).toEqual({ x: 0, y: 0, width: 393, height: 852 })
  expect(() => snapshotScreen(root, 2556, 1179)).toThrow("Screenshot dimensions changed")
})

test("full hierarchy exposes measured anonymous ancestors by native path", () => {
  const root: Parameters<typeof snapshotElements>[0] = {
    attributes: { bounds: "[0,0][40,40]" },
    children: [
      { attributes: { bounds: "[1,2][5,6]", role: "AXButton" } },
      { attributes: { bounds: "[2,3][6,7]" } },
    ],
  }
  const full = Array.from(snapshotElements(root, "full"))
  expect(full.map((node) => node.path)).toEqual([[], [0]])
  expect(full[0]).toMatchObject({ width: 40, height: 40, label: "", role: "", identifier: "" })
  expect(full[1].role).toBe("AXButton")
  expect(Array.from(snapshotElements(root, "quick")).map((node) => node.path)).toEqual([[0]])
})
