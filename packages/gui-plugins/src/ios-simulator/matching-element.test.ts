import { expect, test } from "bun:test"
import {
  elementLocator,
  matchingElement,
  matchingReviewElement,
  type Component,
  type Snapshot,
} from "./review-evidence"

function shot(elements: Component[], hierarchyKind?: Snapshot["hierarchyKind"]): Snapshot {
  return { image: "", width: 100, height: 200, elements, hierarchyKind }
}

const box = { label: "", role: "view", x: 0, y: 0, width: 10, height: 10 }

test("uses identifiers unique in both providers and keeps confirmed paths within the original tree", () => {
  const elements = [
    { ...box, identifier: "", path: [] },
    { ...box, identifier: "save", path: [1] },
    { ...box, identifier: "item", path: [2] },
    { ...box, identifier: "item", path: [3] },
  ]

  const full = shot(elements)
  const quick = shot(elements, "accessibility")
  const moved = shot([{ ...elements[1], label: "Updated", role: "Button", path: [7] }], "full")

  expect(matchingElement(full, elementLocator(quick, elements[0]))).toBeUndefined()
  expect(matchingElement(full, elementLocator(quick, elements[3]))).toBeUndefined()
  expect(matchingElement(moved, elementLocator(quick, elements[1]))).toBe(0)
  expect(matchingElement(full, elementLocator(full, elements[3]))).toBe(3)
  expect(matchingElement(full, elementLocator(full, elements[0]))).toBe(0)
})

test("a remaining duplicate cannot inherit the missing selection", () => {
  const first = { ...box, identifier: "item", label: "First", path: [0] }
  const second = { ...first, label: "Second", path: [1] }
  const before = shot([first, second])
  const selected = elementLocator(before, first)

  expect(matchingElement(shot([second]), selected)).toBeUndefined()
  expect(matchingElement(shot([{ ...second, path: [0] }]), selected)).toBeUndefined()
  expect(matchingElement(shot([first], "accessibility"), selected)).toBeUndefined()
  expect(matchingElement(shot([first]), selected)).toBe(0)

  const identical = { ...second, label: first.label }
  expect(matchingElement(shot([first]), elementLocator(shot([first, identical]), first))).toBeUndefined()
})

test("a shared identifier stays with the foreground application in Watch, Capture and saved reviews", () => {
  const app = { ...box, label: "Station", identifier: "", role: "AXApplication", path: [], width: 100, height: 200 }
  const control = { ...box, identifier: "continue", label: "Continue", role: "AXButton", path: [1] }
  const quick = shot([app, control], "accessibility")
  const locator = elementLocator(quick, control)
  const other = shot([{ ...app, label: "Timetable" }, control], "accessibility")
  const saved = { identifier: control.identifier, title: control.label, properties: JSON.stringify({ ax: locator }) }

  expect(matchingElement(other, locator)).toBeUndefined()
  expect(matchingReviewElement(other, saved, true)).toBeUndefined()
  expect(matchingReviewElement(quick, saved)).toBe(1)

  const legacy = {
    identifier: control.identifier,
    title: control.label,
    accessibilityPath: { kind: "accessibility" as const, path: control.path },
  }

  expect(matchingReviewElement(other, legacy, true)).toBeUndefined()
  const process = (pid: string) => shot([{ ...app, attributes: { pid } }, control], "accessibility")
  expect(matchingElement(process("260"), elementLocator(process("190"), control))).toBeUndefined()
  expect(matchingElement(shot([control]), locator)).toBeUndefined()

  // Older full captures use a named wrapper under an anonymous root and have different control paths.
  const parent = { path: [], role: "", label: "", identifier: "" }
  const wrapper = { ...app, role: "", path: [0], ancestors: [parent], attributes: { accessibilityText: app.label } }
  const nested = { ...control, role: "", path: [0, 4, 1], ancestors: [parent, wrapper] }
  const full = shot([wrapper, nested], "full")
  expect(matchingElement(full, locator)).toBe(1)
  expect(matchingElement(quick, elementLocator(full, nested))).toBe(1)
  expect(matchingElement(other, elementLocator(full, nested))).toBeUndefined()
  expect(matchingElement(shot([{ ...wrapper, height: 10 }, nested]), locator)).toBeUndefined()
  expect(matchingElement(shot([wrapper, { ...nested, path: [1, 0], ancestors: [parent] }]), locator)).toBeUndefined()
})

test("keeps native selections and saved reviews inside their measured bundle when app names match", () => {
  const app = { ...box, identifier: "", label: "Transit", role: "XCUIElementTypeApplication", path: [] }
  const button = { ...box, identifier: "primary", label: "Continue", role: "XCUIElementTypeButton", path: [0] }
  const first = shot([{ ...app, attributes: { bundleIdentifier: "org.example.passenger" } }, button], "accessibility")
  const full = shot([{ ...app, attributes: { bundleIdentifier: "org.example.passenger" } }, button], "full")
  const other = shot([
    { ...app, attributes: { bundleIdentifier: "org.example.staff" } },
    { ...button, label: "Delete" },
  ])
  const legacy = shot([app, button], "full")
  const locator = elementLocator(first, button)
  const saved = { identifier: button.identifier, title: button.label, properties: JSON.stringify({ ax: locator }) }
  expect(matchingElement(other, locator)).toBeUndefined()
  expect(matchingReviewElement(other, saved, true)).toBeUndefined()
  expect(matchingElement(full, locator)).toBe(1)
  expect(matchingReviewElement(full, saved)).toBe(1)
  expect(matchingElement(legacy, locator)).toBeUndefined()
})

test("anonymous rows must retain their path, label and role", () => {
  const selected = { ...box, identifier: "", label: "Quantity", role: "Text", path: [0] }
  const locator = elementLocator(shot([selected]), selected)

  expect(matchingElement(shot([{ ...selected, label: "Unit" }]), locator)).toBeUndefined()
  expect(matchingElement(shot([{ ...selected, role: "Button" }]), locator)).toBeUndefined()
  expect(matchingElement(shot([{ ...selected, path: [1] }]), locator)).toBeUndefined()
  expect(matchingElement(shot([{ ...selected, width: 15 }]), locator)).toBe(0)
})

test("saved markers use capture evidence and legacy history remains readable at its recorded location", () => {
  const first = { ...box, identifier: "item", label: "First", path: [0] }
  const second = { ...first, label: "Second", path: [1] }
  const original = shot([first, second])

  const legacy = {
    identifier: first.identifier,
    title: first.label,
    accessibilityPath: { kind: "full" as const, path: first.path },
  }

  const ax = elementLocator(original, first)
  const note = { ...legacy, properties: JSON.stringify({ ax }) }
  const replaced = shot([{ ...second, path: first.path }])

  expect(matchingReviewElement(original, note)).toBe(0)
  expect(matchingReviewElement(replaced, note)).toBeUndefined()
  expect(matchingReviewElement(replaced, note, true)).toBeUndefined()
  expect(matchingReviewElement(original, legacy)).toBeUndefined()
  expect(matchingReviewElement(original, legacy, true)).toBe(0)
  expect(matchingReviewElement(replaced, legacy, true)).toBeUndefined()
  expect(matchingReviewElement(shot([first], "accessibility"), legacy, true)).toBeUndefined()

  // A shortened label in a note has no measured signature count for its exact text.
  const clipped = { ...legacy, properties: JSON.stringify({ ax: { ...ax, signatureCount: undefined } }) }
  expect(matchingReviewElement(original, clipped)).toBeUndefined()
})
