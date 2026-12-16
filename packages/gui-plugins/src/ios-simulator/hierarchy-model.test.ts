import { expect, test } from "bun:test"
import { branchKeys, hierarchy, focusedHierarchy, visibleNodes } from "./hierarchy-model"

const row = (path: number[], label = "", identifier = "", role = "") => ({
  path,
  label,
  identifier,
  role,
  x: 0,
  y: 0,
  width: 40,
  height: 20,
})

test("focused Demo tree folds wrappers, groups shared identifiers and preserves each raw path", () => {
  const raw = hierarchy([
    row([0], "Demo"),
    row([0, 0, 0], "Badge", "demo.badge"),
    row([0, 0, 0, 0], "Badge"),
    row([0, 0, 1], "", "demo.title"),
    row([0, 0, 2], "SwiftUI review", "demo.title"),
    row([0, 0, 3], "Badge", "other.badge", "Button"),
  ])

  const focused = focusedHierarchy(raw)
  expect(focused.roots.map((n) => n.label)).toEqual(["Demo"])
  const [badge, group, other] = focused.roots[0].children
  expect(badge.children).toHaveLength(0)
  expect(group.children.map((n) => n.index)).toEqual([3, 4])
  expect(group.children.map((n) => n.key)).toEqual(["root/0/0/1", "root/0/0/2"])
  expect(other.index).toBe(5)
  expect(raw.nodes.get("root/0/0/0/0")?.index).toBe(2)
  expect(visibleNodes(raw, new Set(), "Badge").some((r) => r.node.index === 2)).toBe(true)
})

test("reverse selection restores a folded echo without merging two actionable siblings", () => {
  const raw = hierarchy([
    row([0], "Review", "review"),
    row([0, 0], "Review"),
    row([1], "Save", "same", "Button"),
    row([2], "Save", "same", "Button"),
  ])

  const view = focusedHierarchy(raw, 1)
  expect(view.nodes.get("root/0/0")?.index).toBe(1)
  expect(view.roots.map((n) => n.index)).toEqual([0, 2, 3])
  expect(view.roots.slice(1).map((n) => n.occurrence)).toEqual([1, 2])
  expect(visibleNodes(raw, new Set(), "root/0/0").at(-1)?.node.index).toBe(1)
})

test.each([true, false])("keeps an unidentified neighboring branch grouped (measured: %p)", (measured) => {
  const branch = measured ? [row([1])] : []

  const tree = focusedHierarchy(
    hierarchy([row([0], "Demo"), ...branch, row([1, 0, 0], "Cellular"), row([1, 0, 1], "Battery")]),
  )

  expect(tree.roots[1].kind).toBe("branch")
  expect(tree.roots[1].index).toBe(measured ? 1 : undefined)
  expect(tree.roots[1].children.map((n) => n.label)).toEqual(["Cellular", "Battery"])
  expect(visibleNodes(tree, new Set(), "")).toHaveLength(2)
})

test("branch preferences follow unique identities but stay path-specific for duplicates and unnamed groups", () => {
  const key = (path: number, label: string, id: string, duplicate = false) => {
    const item = row([path], label, id, "Group")
    const tree = hierarchy(duplicate ? [item, { ...item, path: [8] }] : [item])

    return branchKeys(tree)(tree.nodes.get("root/" + path)!)
  }

  expect(key(1, "Departures", "list")).toBe(key(2, "Departures", "list"))
  expect(key(1, "Departures", "list")).not.toBe(key(1, "Arrivals", "list"))
  expect(key(1, "Gate", "item", true)).not.toBe(key(2, "Gate", "item", true))
  expect(key(1, "Group", "")).not.toBe(key(2, "Group", ""))
})
