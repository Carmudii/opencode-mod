import { isDeepStrictEqual } from "node:util"
import { and, asc, count, eq, isNull } from "drizzle-orm"
import { Effect } from "effect"
import { IosReview } from "@opencode/schema/ios-review"
import type { SessionID } from "@opencode/schema/session-id"
import type { Database } from "./database/database.js"
import { IosReviewTable } from "./ios-review/sql.js"
import { SessionTable } from "./session/sql.js"
import { compare } from "./ios-review/verification.js"
import { sourceMap } from "./ios-simulator-source.js"

import { ReviewError } from "./ios-review/error.js"
import { reviewEvidence } from "./ios-review/evidence.js"
import { captureTarget } from "./ios-review/capture.js"
export { ReviewError } from "./ios-review/error.js"
const invalid = (message: string) => new ReviewError({ message })
const conflict = (message: string) => new ReviewError({ message, conflict: true })
type Author = "developer" | "agent"

const editable = (row: IosReview.Comment) => row.status !== "RESOLVED"
const normal = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ")

export function update(
  row: IosReview.Comment,
  action: Exclude<IosReview.Action, { type: "verify" }>,
  author: Author,
  at: string,
): IosReview.Comment | undefined {
  if (author === "agent" && ["approve", "delete", "edit", "reopen"].includes(action.type))
    throw invalid("This action requires the reviewing developer.")
  const next = { ...row, revision: row.revision + 1 }
  if (action.type === "reply") {
    if (row.replies.length >= 100) throw invalid("Review thread reply limit reached.")
    return { ...next, replies: [...row.replies, { author, text: action.text, at }] }
  }
  if (action.type === "reopen") {
    if (row.status !== "RESOLVED") throw invalid("Only a resolved conversation can be reopened.")
    return { ...next, status: "REOPENED" }
  }
  if (action.type === "delete") return
  if (!editable(row)) throw invalid("Reopen this resolved conversation before changing it.")
  if (action.type === "edit") return { ...next, note: action.note }
  if (action.type === "approve") return { ...next, status: "RESOLVED" }
  if (action.type === "attempt") {
    if (row.attempts.length >= 5)
      throw invalid("Five correction attempts have been used. Ask the developer to review the evidence.")
    const last = row.attempts.at(-1)
    if (last && !last.failure && row.status !== "REOPENED")
      throw invalid("Finish the current attempt before starting another.")
    if (
      row.attempts.filter((attempt) => attempt.failure && normal(attempt.strategy) === normal(action.strategy))
        .length >= 2
    )
      throw invalid("This strategy failed twice. Use a different corrective strategy.")
    return { ...next, status: "IN_PROGRESS", attempts: [...row.attempts, { strategy: action.strategy, at }] }
  }
  if (!row.attempts.length || row.attempts.at(-1)?.failure) throw invalid("Start a correction attempt first.")
  if (action.type === "failure")
    return {
      ...next,
      status: "FAILED",
      attempts: [...row.attempts.slice(0, -1), { ...row.attempts.at(-1)!, failure: action.reason }],
    }
  return { ...next, status: action.status }
}

function sameDraft(existing: IosReview.Comment, input: IosReview.Draft) {
  const { revision, status, createdAt, attempts, replies, verification, history, ...draft } = existing
  return isDeepStrictEqual(draft, input)
}

export function makeReview(db: Database.Interface["db"]) {
  const where = (sessionID: SessionID, id: string) =>
    and(eq(IosReviewTable.session_id, sessionID), eq(IosReviewTable.comment_id, id))
  const list = Effect.fn("IosReview.list")(function* (sessionID: SessionID) {
    const rows = yield* db
      .select({ data: IosReviewTable.data })
      .from(IosReviewTable)
      .where(eq(IosReviewTable.session_id, sessionID))
      .orderBy(asc(IosReviewTable.comment_id))
      .all()
      .pipe(Effect.orDie)
    return { comments: rows.map((row) => row.data).sort((a, b) => a.createdAt.localeCompare(b.createdAt)) }
  })
  const get = Effect.fn("IosReview.get")(function* (sessionID: SessionID, id: string) {
    const row = yield* db
      .select({ data: IosReviewTable.data })
      .from(IosReviewTable)
      .where(where(sessionID, id))
      .get()
      .pipe(Effect.orDie)
    if (!row) return yield* invalid("Review comment was not found in this session.")
    return row.data
  })
  const submit = Effect.fn("IosReview.submit")(function* (sessionID: SessionID, drafts: readonly IosReview.Draft[]) {
    if (new Set(drafts.map((d) => d.id)).size !== drafts.length)
      return yield* invalid("Each comment in a review batch must have a distinct ID.")
    const now = new Date().toISOString()
    yield* db
      .transaction((tx) =>
        Effect.gen(function* () {
          for (const draft of drafts) {
            const row: IosReview.Comment = {
              ...draft,
              revision: 1,
              status: "OPEN",
              createdAt: now,
              replies: [],
              attempts: [],
            }
            const added = yield* tx
              .insert(IosReviewTable)
              .values({ session_id: sessionID, comment_id: draft.id, revision: 1, data: row })
              .onConflictDoNothing()
              .returning({ id: IosReviewTable.comment_id })
              .get()
              .pipe(Effect.orDie)
            if (added) continue
            const existing = yield* tx
              .select({ data: IosReviewTable.data })
              .from(IosReviewTable)
              .where(where(sessionID, draft.id))
              .get()
              .pipe(Effect.orDie)
            if (!existing || !sameDraft(existing.data, draft))
              return yield* conflict("This review ID belongs to a different comment. Refresh the review.")
          }
          const size = yield* tx
            .select({ count: count() })
            .from(IosReviewTable)
            .where(eq(IosReviewTable.session_id, sessionID))
            .get()
            .pipe(Effect.orDie)
          if (size && size.count > IosReview.maxSessionComments)
            return yield* invalid(`A session can contain up to ${IosReview.maxSessionComments} visual review comments.`)
        }),
      )
      .pipe(Effect.catchIf((error) => !(error instanceof ReviewError), Effect.die))
    return yield* list(sessionID)
  })
  // The live delivery transaction owns the session placement, available slots and message insert together.
  const submitComposerDrafts = Effect.fn("IosReview.submitComposerDrafts")(function* (
    sessionID: SessionID,
    drafts: readonly IosReview.Draft[],
  ) {
    const rows = yield* db
      .select({ id: IosReviewTable.comment_id })
      .from(SessionTable)
      .leftJoin(IosReviewTable, eq(IosReviewTable.session_id, SessionTable.id))
      .where(and(eq(SessionTable.id, sessionID), isNull(SessionTable.workspace_id)))
      .all()
      .pipe(Effect.orDie)
    if (!rows.length) return
    const existing = new Set(rows.flatMap((row) => (row.id === null ? [] : [row.id])))
    const available = IosReview.maxSessionComments - existing.size
    if (available <= 0) return
    const fresh = drafts.filter((draft) => !existing.has(draft.id)).slice(0, available)
    if (fresh.length) yield* submit(sessionID, fresh).pipe(Effect.orDie)
  })
  const mutate = Effect.fn("IosReview.mutate")(function* (
    sessionID: SessionID,
    directory: string,
    input: { id: string; revision: number; action: IosReview.Action },
    author: Author,
  ) {
    const row = yield* get(sessionID, input.id)
    if (row.revision !== input.revision)
      return yield* conflict("The review changed. Read its latest revision and retry.")
    const now = new Date()
    const action = input.action
    const next =
      action.type === "verify"
        ? yield* verify(row, directory, now)
        : yield* Effect.try({
            try: () => update(row, action, author, now.toISOString()),
            catch: (e) => (e instanceof ReviewError ? e : invalid("Invalid review operation.")),
          })
    const current = and(where(sessionID, row.id), eq(IosReviewTable.revision, row.revision))
    const changed = next
      ? yield* db
          .update(IosReviewTable)
          .set({ revision: next.revision, data: next })
          .where(current)
          .returning({ id: IosReviewTable.comment_id })
          .get()
          .pipe(Effect.orDie)
      : yield* db
          .delete(IosReviewTable)
          .where(current)
          .returning({ id: IosReviewTable.comment_id })
          .get()
          .pipe(Effect.orDie)
    if (!changed) return yield* conflict("Another reviewer changed the same comment. Refresh and retry.")
    return yield* list(sessionID)
  })
  const evidence = reviewEvidence(db)
  const capture = Effect.fn("IosReview.capture")(function* (
    sessionID: SessionID,
    directory: string,
    input: typeof IosReview.Capture.Type,
  ) {
    const row = yield* get(sessionID, input.id)
    if (row.revision !== input.revision) return yield* conflict("Read the latest revision before capturing evidence.")
    const { image, capturedAt, buildId, runtimeSessionId } = yield* captureTarget(row, directory, input.kind)
    return yield* evidence.attach(sessionID, { ...input, image }, { capturedAt, buildId, runtimeSessionId })
  })
  return { list, get, submit, submitComposerDrafts, mutate, capture, ...evidence }
}

const verify = Effect.fn("IosReview.verify")(function* (row: IosReview.Comment, directory: string, now: Date) {
  if (!editable(row)) return yield* invalid("Reopen this resolved conversation before verifying again.")
  const unavailable = (reason: string): IosReview.Observation => ({
    at: now.toISOString(),
    outcome: "unavailable",
    reason,
  })
  const view = row.viewHierarchy?.kind === "sdk" ? row.viewHierarchy : undefined
  const verification =
    row.bundleId && (view ? row.bundleId === view.bundleId : row.identifier) && row.expected
      ? yield* sourceMap(directory, {
          bundleId: row.bundleId,
          udid: row.udid,
          ...(view ? IosReview.nativeSelector(view) : { identifier: row.identifier }),
          ...(row.peer && { peerIdentifier: row.peer.identifier }),
          capture: "fresh",
        }).pipe(
          Effect.map((result) => compare(row, result, new Date(), true)),
          Effect.catch((cause) => Effect.succeed(unavailable(cause.message))),
        )
      : unavailable(
          "A stable identifier, instrumented application and measurable acceptance criterion are needed for automated verification.",
        )
  const status = {
    passed: "AWAITING_REVIEW",
    unavailable: "CANNOT_VERIFY",
    failed: "FAILED",
    outdated: "OUTDATED",
  } as const
  const last = row.attempts.at(-1)
  const attempts =
    verification.outcome === "failed" && last && !last.failure
      ? [...row.attempts.slice(0, -1), { ...last, failure: verification.reason }]
      : row.attempts
  const history = [...(row.history ?? []), verification].slice(-12)
  return { ...row, revision: row.revision + 1, status: status[verification.outcome], verification, history, attempts }
})
