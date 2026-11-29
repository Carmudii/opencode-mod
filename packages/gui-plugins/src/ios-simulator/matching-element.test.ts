import { expect, test } from "bun:test"
import { matchingElement, type Snapshot } from "./review-evidence"

test("uses stable identifiers across snapshot providers and scopes index paths to their own tree", () => {
  const box = { role: "view", label: "", x: 0, y: 0, width: 10, height: 10 }
  const shot: Snapshot = {
    image: "",
    width: 100,
    height: 200,
    hierarchyKind: "full",
    elements: [
      { ...box, identifier: "", path: [0] },
      { ...box, identifier: "save", path: [1] },
      { ...box, identifier: "item", path: [2] },
      { ...box, identifier: "item", path: [3] },
    ],
  }
  expect(matchingElement(shot, { identifier: "", hierarchyKind: "accessibility", targetPath: [0] })).toBeUndefined()
  expect(matchingElement(shot, { identifier: "item", hierarchyKind: "accessibility", targetPath: [3] })).toBeUndefined()
  expect(matchingElement(shot, { identifier: "save", hierarchyKind: "accessibility", targetPath: [7] })).toBe(1)
  expect(matchingElement(shot, { identifier: "item", hierarchyKind: "full", targetPath: [3] })).toBe(3)
  expect(matchingElement(shot, { identifier: "", targetPath: [0] })).toBe(0)
})
