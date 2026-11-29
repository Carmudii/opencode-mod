import { describe, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import type { IosReview } from "@opencode/schema/ios-review"
import { SessionID } from "@opencode/schema/session-id"
import { Database } from "@opencode/core/database/database"
import { makeReview, update } from "@opencode/core/ios-review"
import { compare } from "@opencode/core/ios-review/verification"
import { captureTarget } from "@opencode/core/ios-review/capture"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionTable } from "@opencode/core/session/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"

const draft: IosReview.Draft = {
  id: "c1",
  udid: "device",
  identifier: "continue",
  title: "Continue",
  target: "constraint:checkout.height:constant",
  note: "Make this 48 pt.",
  expected: { value: 48, tolerance: 0.5 },
}
const at = "2026-01-10T10:00:00.000Z"
const now = new Date("2026-01-10T10:00:02.000Z")
const row: IosReview.Comment = {
  ...draft,
  screen: { width: 393, height: 852 },
  createdAt: at,
  status: "OPEN",
  revision: 1,
  replies: [],
  attempts: [],
}
const edge = {
  id: "runtime-id",
  identifier: "checkout.height",
  firstAttribute: "height",
  secondAttribute: "notAnAttribute",
  relation: "equal",
  multiplier: 1,
  constant: 48.25,
  priority: 1000,
  isActive: true,
}
const node = {
  path: [0, 1],
  className: "UIButton",
  frame: { x: 0, y: 0, width: 120, height: 48 },
  constraints: [],
  constraintDetails: [edge],
}
const snapshot = {
  capturedAt: "2026-01-10T10:00:01.500Z",
  previewActive: false,
  screen: { width: 393, height: 852 },
  matches: [node],
}

describe("iOS visual review evidence", () => {
  test("uses fresh values from uniquely identified runtime constraints and preserves tolerance", () => {
    expect(compare(row, snapshot, now)).toMatchObject({ actual: 48.25, outcome: "passed" })
    expect(compare({ ...row, expected: { value: 32 } }, snapshot, now).outcome).toBe("failed")
    expect(
      compare({ ...row, target: "constraint:checkout.height:priority", expected: { value: 1000 } }, snapshot, now)
        .outcome,
    ).toBe("passed")
    expect(
      compare({ ...row, target: "constraint:checkout.height:isActive", expected: { value: true } }, snapshot, now)
        .outcome,
    ).toBe("passed")
    expect(compare({ ...row, target: "property:height" }, snapshot, now).actual).toBe(48)
    expect(compare({ ...row, target: "property:height", expected: { value: "48" } }, snapshot, now).outcome).toBe(
      "failed",
    )
  })
  test("refuses stale builds, changed orientation, unknown targets and duplicate instances", () => {
    expect(compare(row, { ...snapshot, capturedAt: at }, now).outcome).toBe("outdated")
    const { screen, ...missingBaseline } = row
    expect(compare(missingBaseline, snapshot, now).outcome).toBe("unavailable")
    expect(compare(row, { ...snapshot, previewActive: true }, now).outcome).toBe("unavailable")
    expect(compare(row, { ...snapshot, previewActive: undefined }, now).outcome).toBe("unavailable")
    expect(compare({ ...row, screen: { width: 852, height: 393 } }, snapshot, now).outcome).toBe("unavailable")
    expect(
      compare(
        { ...row, screen: { ...screen!, interfaceOrientation: "portrait" } },
        { ...snapshot, screen: { ...snapshot.screen, interfaceOrientation: "portraitUpsideDown" } },
        now,
      ).outcome,
    ).toBe("unavailable")
    expect(
      compare(
        { ...row, screen: { ...screen!, userInterfaceStyle: "dark" } },
        { ...snapshot, screen: { ...snapshot.screen, userInterfaceStyle: "light" } },
        now,
      ).outcome,
    ).toBe("unavailable")
    expect(compare(row, { ...snapshot, matches: [node, node] }, now).outcome).toBe("unavailable")
    expect(compare(row, { ...snapshot, matches: [{ ...node, constraintDetails: [edge, edge] }] }, now).outcome).toBe(
      "unavailable",
    )
    expect(compare({ ...row, target: "modifier:frame" }, snapshot, now).outcome).toBe("unavailable")
  })

  test("verifies an anonymous UIKit instance only in its captured path, build and runtime", () => {
    const view = {
      kind: "sdk" as const,
      instanceId: "view-1",
      path: [0, 1],
      parentPath: [0],
      depth: 1,
      siblingIndex: 1,
      bundleId: "dev.example.app",
      buildId: "build-1",
      runtimeSessionId: "launch-1",
      capturedAt: at,
      coordinateSpace: "screen-points" as const,
      frame: node.frame,
    }
    const comment = { ...row, viewHierarchy: view, identifier: "" }
    const observed = {
      ...snapshot,
      build: { id: view.buildId },
      runtimeSessionId: view.runtimeSessionId,
      matches: [{ ...node, instanceId: view.instanceId }],
    }
    expect(compare(comment, observed, now).outcome).toBe("passed")
    for (const wrong of [
      { ...observed, build: { id: "build-2" } },
      { ...observed, runtimeSessionId: "launch-2" },
      { ...observed, matches: [{ ...node, instanceId: "view-2" }] },
      { ...observed, matches: [{ ...node, instanceId: view.instanceId, path: [0, 2] }] },
      { ...observed, matches: [...observed.matches, ...observed.matches] },
    ])
      expect(compare({ ...comment, identifier: "duplicated-label" }, wrong, now).outcome).toBe("unavailable")
  })
  test("requires a distinct reported build before crediting a source correction attempt", () => {
    const attempted = { ...row, buildId: "original", attempts: [{ at, strategy: "Change the registered constraint" }] }
    expect(compare(attempted, { ...snapshot, build: { id: "original" } }, now).outcome).toBe("unavailable")
    expect(compare(attempted, snapshot, now).outcome).toBe("unavailable")
    expect(compare({ ...attempted, buildId: undefined }, { ...snapshot, build: { id: "new" } }, now).outcome).toBe(
      "unavailable",
    )
    expect(compare(attempted, { ...snapshot, build: { id: "new" } }, now)).toMatchObject({
      actual: 48.25,
      outcome: "passed",
    })
  })

  test("compares signed spacing and center alignment between two distinct elements from one observation", () => {
    const peer = { identifier: "next", frame: { x: 130, y: 60, width: 40, height: 48 } }
    const rowWithPeer = { ...row, target: "spacing:horizontal", peer, expected: { value: 10 } }
    const shot = { ...snapshot, peer: { identifier: peer.identifier, frames: [peer.frame] } }
    expect(compare(rowWithPeer, shot, now)).toMatchObject({ actual: 10, outcome: "passed" })
    expect(compare({ ...rowWithPeer, target: "spacing:vertical" }, shot, now).actual).toBe(12)
    expect(compare({ ...rowWithPeer, target: "alignment:centerX" }, shot, now).actual).toBe(90)
    expect(compare({ ...rowWithPeer, target: "alignment:centerY" }, shot, now).actual).toBe(60)
    expect(compare(rowWithPeer, snapshot, now).outcome).toBe("unavailable")
    expect(
      compare(rowWithPeer, { ...shot, peer: { identifier: "next", frames: [peer.frame, peer.frame] } }, now).outcome,
    ).toBe("unavailable")
  })
  test("requires the original runtime session before capturing a baseline from an app", async () => {
    const result = await Effect.runPromise(
      captureTarget({ ...row, bundleId: "dev.test" }, "/test", "before").pipe(Effect.result),
    )
    expect(result._tag).toBe("Failure")
    if (result._tag === "Failure") expect(result.failure.message).toContain("original review")
  })
  test("an agent cannot approve itself, reuse a twice-failed strategy, or start a sixth attempt", () => {
    expect(() => update(row, { type: "approve" }, "agent", at)).toThrow("developer")
    let current = row
    for (const strategy of ["A", "A", "B", "B", "C"]) {
      current = update(current, { type: "attempt", strategy }, "agent", at)!
      current = update(current, { type: "failure", reason: "Height was still 32" }, "agent", at)!
      if (current.attempts.length === 2)
        expect(() => update(current, { type: "attempt", strategy: " a " }, "agent", at)).toThrow("different")
    }
    expect(() => update(current, { type: "attempt", strategy: "D" }, "agent", at)).toThrow("Five")
    expect(update(current, { type: "approve" }, "developer", at)?.status).toBe("RESOLVED")
  })
})

const it = testEffect(LayerNode.compile(Database.node))
it.effect(
  "persists atomic batches, scopes IDs to their session, and rejects stale concurrent updates",
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const review = makeReview(db)
    const id = SessionID.create()
    const other = SessionID.create()
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
    for (const session of [id, other])
      yield* db
        .insert(SessionTable)
        .values({
          id: session,
          project_id: Project.ID.global,
          slug: session,
          directory: "/project",
          title: session,
          version: "test",
        })
        .run()
    const first = yield* review.submit(id, [draft])
    expect(yield* review.submit(id, [draft])).toEqual(first)
    expect((yield* review.list(other)).comments).toEqual([])
    const rollback = yield* review
      .submit(id, [
        { ...draft, id: "next" },
        { ...draft, note: "Different request" },
      ])
      .pipe(Effect.result)
    expect(rollback._tag).toBe("Failure")
    expect((yield* review.list(id)).comments).toHaveLength(1)
    const write = () =>
      review
        .mutate(
          id,
          "/project",
          { id: draft.id, revision: 1, action: { type: "reply", text: "Updated height" } },
          "agent",
        )
        .pipe(Effect.result)
    const concurrent = yield* Effect.all([write(), write()], { concurrency: "unbounded" })
    expect(concurrent.filter((item) => item._tag === "Success")).toHaveLength(1)
    expect((yield* review.get(id, draft.id)).replies.map((r) => r.text)).toEqual(["Updated height"])
    const image =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg=="
    const different =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg=="
    const before = { id: draft.id, kind: "before" as const, revision: 2, image }
    const key = { id: draft.id, kind: "before" as const }
    yield* review.attach(id, before)
    const original = yield* review.evidence(id, key)
    expect(original).toMatchObject({ source: "attachment", image })
    expect(original.capture).toBeUndefined()
    const repeated = yield* review.attach(id, before)
    expect(repeated).toEqual(key)
    expect(yield* review.evidence(id, key)).toEqual(original)
    expect((yield* review.attach(id, { ...before, image: different }).pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* review.attach(id, { ...before, revision: 1 }).pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* review.attach(id, { ...before, image: "broken" }).pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* review.evidence(other, key).pipe(Effect.result))._tag).toBe("Failure")
    const after = { ...before, kind: "after" as const }
    const capture = { capturedAt: at, buildId: "fixture-build", runtimeSessionId: "fixture-session" }
    yield* review.attach(id, after, capture)
    expect(yield* review.evidence(id, after)).toMatchObject({ capture, source: "simulator" })
    yield* review.attach(id, { ...after, image: different })
    const uploaded = yield* review.evidence(id, after)
    expect(uploaded.source).toBe("attachment")
    expect(uploaded.capture).toBeUndefined()
    yield* db.delete(SessionTable).where(eq(SessionTable.id, id)).run()
    expect((yield* review.list(id)).comments).toEqual([])
    expect((yield* review.evidence(id, key).pipe(Effect.result))._tag).toBe("Failure")
  }),
)
