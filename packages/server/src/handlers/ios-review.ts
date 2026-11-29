import { Database } from "@opencode/core/database/database"
import { Instance } from "@opencode/core/instance/service"
import { capturePermission } from "@opencode/core/ios-review/capture"
import { Permission } from "@opencode/core/permission"
import { makeReview, type ReviewError } from "@opencode/core/ios-review"
import { Session } from "@opencode/core/session"
import { ConflictError, InvalidRequestError } from "@opencode/protocol/errors"
import type { IosReview } from "@opencode/schema/ios-review"
import { Effect } from "effect"
import { missingSession } from "./session-error"

const failure = (error: ReviewError) =>
  error.conflict
    ? new ConflictError({ message: error.message, resource: "simulator review" })
    : new InvalidRequestError({ message: error.message })

export const makeIosReview = Effect.gen(function* () {
  const database = yield* Database.Service
  const sessions = yield* Session.Service
  const instances = yield* Instance.Service
  const reviews = makeReview(database.db)
  const local = Effect.fn(function* (sessionID: Session.ID) {
    const session = yield* sessions.get(sessionID).pipe(Effect.mapError(missingSession))
    if (session.location.workspaceID)
      return yield* new InvalidRequestError({ message: "This simulator belongs to a different workspace host." })
    return session
  })
  return {
    list: Effect.fn(function* ({ sessionID }: { sessionID: Session.ID }) {
      yield* local(sessionID)
      return yield* reviews.list(sessionID)
    }),
    submit: Effect.fn(function* (input: { sessionID: Session.ID } & typeof IosReview.Submit.Type) {
      yield* local(input.sessionID)
      return yield* reviews.submit(input.sessionID, input.comments).pipe(Effect.mapError(failure))
    }),
    evidence: Effect.fn(function* (input: { sessionID: Session.ID } & typeof IosReview.EvidenceKey.Type) {
      yield* local(input.sessionID)
      return yield* reviews.evidence(input.sessionID, input).pipe(Effect.mapError(failure))
    }),
    attach: Effect.fn(function* (input: { sessionID: Session.ID } & typeof IosReview.Attach.Type) {
      yield* local(input.sessionID)
      return yield* reviews.attach(input.sessionID, input).pipe(Effect.mapError(failure))
    }),
    capture: Effect.fn(function* (input: { sessionID: Session.ID } & typeof IosReview.Capture.Type) {
      const session = yield* local(input.sessionID)
      const row = yield* reviews.get(input.sessionID, input.id).pipe(Effect.mapError(failure))
      yield* Permission.Service.use((permission) =>
        permission.assert({ sessionID: input.sessionID, ...capturePermission(input.sessionID, row) }),
      ).pipe(
        instances.provide(session),
        Effect.mapError((error) => new InvalidRequestError({ message: error.message })),
      )
      return yield* reviews.capture(input.sessionID, session.location.directory, input).pipe(Effect.mapError(failure))
    }),
    mutate: Effect.fn(function* (input: { sessionID: Session.ID } & typeof IosReview.Mutation.Type) {
      const session = yield* local(input.sessionID)
      return yield* reviews
        .mutate(input.sessionID, session.location.directory, input, "developer")
        .pipe(Effect.mapError(failure))
    }),
  }
})
