import { expect, test } from "bun:test"
import { connection } from "./layout-geometry"
import { hierarchy, visibleNodes } from "./hierarchy-model"

test("draws only observed anchors in screen points including RTL leading and absolute dimensions", () => {
  const item = {
    instanceId: "button",
    frame: { x: 16, y: 50, width: 100, height: 48 },
    properties: { layoutDirection: "rtl" },
    relatedFrames: { guide: { x: 0, y: 16, width: 350, height: 780 } },
    relatedDirections: { guide: "rtl" },
  }
  expect(
    connection(item, { firstItem: "button", firstAttribute: "height", secondAttribute: "notAnAttribute" }),
  ).toEqual([{ a: { x: 66, y: 50 }, b: { x: 66, y: 98 } }])
  expect(
    connection(item, {
      firstItem: "button",
      secondItem: "guide",
      firstAttribute: "leading",
      secondAttribute: "leading",
    }),
  ).toEqual([{ a: { x: 116, y: 74 }, b: { x: 350, y: 406 } }])
  expect(
    connection(item, {
      firstItem: "button",
      secondItem: "guide",
      firstAttribute: "lastBaseline",
      secondAttribute: "top",
    }),
  ).toEqual([])
  expect(
    connection(item, { firstItem: "button", secondItem: "unknown", firstAttribute: "top", secondAttribute: "top" }),
  ).toEqual([])
})

test("keeps accessibility ancestors in filtered hierarchy and treats legacy elements as independent roots", () => {
  const base = { x: 0, y: 0, width: 10, height: 10, label: "", identifier: "", role: "" }
  const tree = hierarchy([
    { ...base, role: "Window", path: [] },
    { ...base, label: "Pay", identifier: "checkout", path: [2, 0] },
    { ...base, label: "Help" },
  ])
  expect(visibleNodes(tree, new Set(), "").map((r) => r.node.key)).toEqual(["root/", "item/2"])
  const found = visibleNodes(tree, new Set(), "checkout")
  expect(found.map((r) => r.depth)).toEqual([1, 2, 3])
  expect(found.at(-1)?.node.index).toBe(1)
  expect(visibleNodes(tree, new Set(), "Pay.swift", (i) => (i === 1 ? "Sources/Pay.swift" : undefined))).toHaveLength(3)
})
