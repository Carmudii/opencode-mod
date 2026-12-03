import { expect, test } from "bun:test"
import { Schema } from "effect"
import { IosReview } from "../src/ios-review.js"

test("a layer note keeps a single measured view and omits textures, siblings and camera state", () => {
  const view = {
    kind: "sdk" as const,
    instanceId: "selected",
    bundleId: "dev.example.app",
    buildId: "build-1",
    runtimeSessionId: "launch-1",
    capturedAt: "2026-01-10T10:00:00Z",
    className: "UIView",
    path: [0, 2],
    parentPath: [0],
    parentInstanceId: "window",
    siblingIndex: 2,
    siblingCount: 4,
    depth: 1,
    coordinateSpace: "screen-points" as const,
    frame: { x: -3, y: 10, width: 64, height: 33 },
    localBounds: { x: 0, y: 0, width: 61, height: 29 },
    quad: [
      { x: 0, y: 10 },
      { x: 61, y: 14 },
      { x: 58, y: 43 },
      { x: -3, y: 39 },
    ],
    zPosition: 0,
    hidden: false,
  }
  const context = { id: "layer-note", udid: "device", identifier: "", title: "UIView", target: "element" }
  const privateData = {
    texture: { image: "data:image/png;base64,PRIVATE" },
    nodes: ["unselected"],
    camera: { spacing: 32 },
  }
  const subject = IosReview.composerSubject({
    ...context,
    viewHierarchy: {
      ...view,
      ...privateData,
      runtime: undefined,
      quad: view.quad,
      windowLevel: undefined,
      frame: { ...view.frame, ...privateData },
    },
  })
  const card = { type: "note", origin: "ios-simulator", href: context.id, subject, comment: "Review this layer" }
  expect(IosReview.composerDraft(card)?.viewHierarchy).toEqual(view)
  const localOnly = IosReview.selectedView({ ...view, quad: undefined, frame: undefined })
  expect(localOnly).toMatchObject({ instanceId: "selected", localBounds: view.localBounds, parentPath: [0] })
  expect(localOnly).not.toHaveProperty("frame")
  expect(localOnly).not.toHaveProperty("quad")
  const unframedAX = { ...context, viewHierarchy: { ...localOnly, kind: "accessibility", hierarchyKind: "full" } }
  expect(
    IosReview.composerDraft({ ...card, subject: subject.split("\n")[0] + "\n" + JSON.stringify(unframedAX) }),
  ).toBeUndefined()
  const saved = IosReview.selectedView(view)
  view.path[1] = 3
  view.frame.width = 20
  view.localBounds.y = 7
  view.quad[0]!.x = 14
  expect(saved).toMatchObject({
    path: [0, 2],
    frame: { width: 64 },
    localBounds: { y: 0 },
    quad: [{ x: 0, y: 10 }, ...view.quad.slice(1)],
  })
  for (const key of ["PRIVATE", "texture", "unselected", "nodes", "camera"]) expect(subject).not.toContain(key)
  for (const patch of [{ path: [] }, { instanceId: "" }, { buildId: "" }, { runtimeSessionId: "" }, { quad: [] }]) {
    const malformed = { ...context, viewHierarchy: { ...view, ...patch } }
    expect(
      IosReview.composerDraft({ ...card, subject: subject.split("\n")[0] + "\n" + JSON.stringify(malformed) }),
    ).toBeUndefined()
  }
})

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
  const longComment = "x".repeat(8193)
  expect(IosReview.composerDraft({ ...card, comment: longComment })).toEqual({ ...context, note: longComment })
  const submit = Schema.decodeUnknownSync(IosReview.Submit)
  expect(submit({ comments: [{ ...context, note: longComment.slice(1) }] }).comments[0]?.note).toHaveLength(8192)
  expect(() => submit({ comments: [{ ...context, note: longComment }] })).toThrow()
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
  ])
    expect(IosReview.composerDraft(invalid)).toBeUndefined()
})
