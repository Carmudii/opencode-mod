export * as IosReviewTools from "./ios-review.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { IosReview } from "@opencode/schema/ios-review"
import { Effect, Schema } from "effect"
import { Database } from "../../database/database.js"
import { makeReview } from "../../ios-review.js"
import { capturePermission } from "../../ios-review/capture.js"
import { Permission } from "../../permission.js"

const failure = (cause: { message: string }) => new ToolFailure({ message: cause.message })
const summary = Schema.Struct({
  id: Schema.String,
  revision: Schema.Int,
  status: IosReview.Status,
  title: Schema.String,
  target: Schema.String,
})
const summaries = (rows: readonly IosReview.Comment[]) =>
  rows.map(({ id, revision, status, title, target }) => ({ id, revision, status, title, target }))
const view = IosReview.Mutation.fields
const agents = Schema.Union([
  Schema.Struct({ type: Schema.tag("reply"), text: Schema.NonEmptyString.check(Schema.isMaxLength(8192)) }),
  Schema.Struct({ type: Schema.tag("attempt"), strategy: Schema.NonEmptyString.check(Schema.isMaxLength(1024)) }),
  Schema.Struct({ type: Schema.tag("progress"), status: Schema.Literals(["BUILDING", "FIX_PROPOSED", "VERIFYING"]) }),
  Schema.Struct({ type: Schema.tag("failure"), reason: Schema.NonEmptyString.check(Schema.isMaxLength(8192)) }),
])

export const Plugin = {
  id: "opencode.tool.ios-review",
  effect: Effect.fn(function* (ctx: Context) {
    if (process.platform !== "darwin" || ctx.location.workspaceID) return
    const database = yield* Database.Service
    const permission = yield* Permission.Service
    const reviews = makeReview(database.db)
    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "ios_review_list",
          description:
            "List submitted simulator review threads for this session. Read individual comments to get the selected runtime and source evidence.",
          options: { codemode: false },
          input: Schema.Struct({ unresolved: Schema.optionalKey(Schema.Boolean) }),
          output: Schema.Struct({ comments: Schema.Array(summary) }),
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "ios_review_list",
                resources: [context.sessionID],
                save: ["*"],
                metadata: {},
                ...Permission.invocation(context),
              })
              const result = yield* reviews.list(context.sessionID)
              const output = {
                comments: summaries(result.comments.filter((row) => !input.unresolved || row.status !== "RESOLVED")),
              }
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "ios_review_get",
          description:
            "Read a single reviewed target with instruction, captured context, source evidence, attempts and replies. Validate current code and its source mapping before editing.",
          options: { codemode: false },
          input: Schema.Struct({ id: view.id }),
          output: IosReview.Comment,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "ios_review_get",
                resources: [context.sessionID + "/" + input.id],
                save: ["*"],
                metadata: input,
                ...Permission.invocation(context),
              })
              const output = yield* reviews.get(context.sessionID, input.id)
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "ios_review_update",
          description:
            "Start a bounded correction attempt, report progress/failure, or reply to the reviewing developer. Read the latest revision before updates. Use existing editing and build tools between status changes.",
          options: { codemode: false },
          input: Schema.Struct({ id: view.id, revision: view.revision, action: agents }),
          output: summary,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "ios_review_update",
                resources: [context.sessionID + "/" + input.id],
                save: ["*"],
                metadata: { action: input.action.type },
                ...Permission.invocation(context),
              })
              const result = yield* reviews.mutate(context.sessionID, ctx.location.directory, input, "agent")
              const output = summaries(result.comments).find((row) => row.id === input.id)!
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "ios_review_evidence",
          description:
            "Open one selected review screenshot or annotation as an image. For text-only models use ios_review_get to read the measurements.",
          options: { codemode: false },
          input: IosReview.EvidenceKey,
          output: IosReview.EvidenceKey,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "ios_review_evidence",
                resources: [context.sessionID + "/" + input.id],
                save: ["*"],
                metadata: input,
                ...Permission.invocation(context),
              })
              const attachment = yield* reviews.evidence(context.sessionID, input)
              return {
                output: input,
                content: [
                  { type: "file" as const, uri: attachment.image, mime: "image/png", name: input.kind + ".png" },
                ],
              }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "ios_review_attach_evidence",
          description:
            "Capture and attach a current image of the reviewed component from the selected app. Applies only to uniquely identified runtime elements.",
          options: { codemode: false },
          input: Schema.Struct({ id: view.id, revision: view.revision, kind: Schema.Literals(["before", "after"]) }),
          output: IosReview.EvidenceKey,
          execute: (input, context) =>
            Effect.gen(function* () {
              const row = yield* reviews.get(context.sessionID, input.id)
              yield* permission.assert({
                ...capturePermission(context.sessionID, row),
                save: ["*"],
                ...Permission.invocation(context),
              })
              const output = yield* reviews.capture(context.sessionID, ctx.location.directory, input)
              return { output, content: "Saved the selected component screenshot to the review." }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "ios_visual_verify_comment",
          description:
            "Remeasure one submitted visual review criterion on its selected simulator using the opt-in app inspection SDK. Successful verification awaits developer approval.",
          options: { codemode: false },
          input: Schema.Struct({ id: view.id, revision: view.revision }),
          output: IosReview.Comment,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "ios_visual_verify_comment",
                resources: [context.sessionID + "/" + input.id],
                save: ["*"],
                metadata: input,
                ...Permission.invocation(context),
              })
              const result = yield* reviews.mutate(
                context.sessionID,
                ctx.location.directory,
                { ...input, action: { type: "verify" } },
                "agent",
              )
              const output = result.comments.find((row) => row.id === input.id)!
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError(failure)),
        })
      })
      .pipe(Effect.orDie)
  }),
}
