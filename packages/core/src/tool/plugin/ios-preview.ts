export * as IosPreviewTools from "./ios-preview.js"
import { IosPreview } from "@opencode/schema/ios-preview"
import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { previewPermission, preview } from "../../ios-preview.js"
import { Permission } from "../../permission.js"

export const Plugin = {
  id: "opencode.tool.ios-preview",
  effect: Effect.fn(function* (ctx: Context) {
    if (process.platform !== "darwin") return
    const permission = yield* Permission.Service
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name: "ios_preview",
          description:
            "Apply a temporary UIKit preview to a live instance or constraint in an explicitly enabled simulator app, undo the most recent edit by ID, or reset this session’s previews. Read buildId, runtimeSessionId and targetId from the inspector mapping.",
          options: { codemode: false },
          input: IosPreview.Target,
          output: IosPreview.Output,
          execute: (target, context) =>
            Effect.gen(function* () {
              const session = yield* ctx.session
                .get({ sessionID: context.sessionID })
                .pipe(
                  Effect.mapError(
                    (cause) => new ToolFailure({ message: "Unable to resolve invoking session", error: cause }),
                  ),
                )
              if (session.location.workspaceID)
                return yield* new ToolFailure({ message: "Preview requires a local session" })
              yield* permission.assert({ ...Permission.invocation(context), ...previewPermission(target) })
              const output = yield* preview(context.sessionID, target)
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError((error) => new ToolFailure({ message: error.message }))),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
