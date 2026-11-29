import { expect, test } from "bun:test"
import { IosReview } from "../src/ios-review.js"

test("a simulator note carries its selected draft context and takes the instruction from the editable card", () => {
  const context = {
    id: crypto.randomUUID(),
    udid: "simulator",
    identifier: "save",
    title: "Save",
    target: "property:width",
    properties: '{"ax":{"role":"Button"}}',
    bundleId: "dev.example.app",
    expected: { value: 54, tolerance: 0.5 },
  }
  const local = { ...context, note: "Old instruction", beforeImage: "private thumbnail" }
  const subject = IosReview.composerSubject(local)
  const [label, json] = subject.split("\n")
  expect(label).toBe("the selected iOS Simulator component")
  expect(json).toBe(JSON.stringify(context))
  const card = {
    type: "note",
    origin: "ios-simulator",
    href: context.id,
    subject,
    comment: "Use the edited instruction.",
  }
  expect(IosReview.composerDraft(card)).toEqual({ ...context, note: card.comment })
  for (const invalid of [
    { ...card, type: "quote" },
    { ...card, origin: "browser" },
    { ...card, href: "../save" },
    { ...card, href: crypto.randomUUID() },
    { ...card, subject: JSON.stringify(context) },
    { ...card, subject: label + "\nnull" },
    { ...card, subject: label + "\n{" },
    { ...card, subject: label + "\n" + JSON.stringify({ ...context, expected: { value: 54, tolerance: -1 } }) },
    { ...card, comment: " " },
    { ...card, comment: "x".repeat(8193) },
  ])
    expect(IosReview.composerDraft(invalid)).toBeUndefined()
})
