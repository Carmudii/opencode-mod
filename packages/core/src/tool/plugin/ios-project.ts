export * as IosProjectTools from "./ios-project.js"
import { IosProject } from "@opencode/schema/ios-project"
import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import { effectiveProjectCommand, permissionFor, projectEffect } from "../../ios-project.js"
import { Permission } from "../../permission.js"

export const Plugin = {
  id: "opencode.tool.ios-project",
  effect: Effect.fn(function* (ctx: Context) {
    if (process.platform !== "darwin") return
    const permission = yield* Permission.Service
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name: "ios_project",
          description:
            "Discover local Xcode projects and available iOS simulators, list schemes, boot or shut down a simulator, or build, test, install or relaunch the selected scheme. Install and relaunch rebuild the app. On registered schemes, Build, Install and Relaunch use the project’s SDK default. Set inspect:false for a plain app, or inspect:true to build with the Inspector SDK and enable export on relaunch. On unregistered schemes inspect:true on Relaunch requests export from an app with an existing SDK integration. inspectorStatus reports the registered simulator app’s SDK state. runtimeLogs reads up to two minutes of unified logs for one live simulator app identified by udid and bundleId, including Auto Layout diagnostics. Xcode runs the project's own build steps.",
          options: { codemode: false },
          input: Schema.Struct({ command: IosProject.Command }),
          output: IosProject.Output,
          execute: ({ command }, context) =>
            Effect.gen(function* () {
              const session = yield* ctx.session
                .get({ sessionID: context.sessionID })
                .pipe(
                  Effect.mapError(
                    (cause) => new ToolFailure({ message: "Unable to resolve invoking session", error: cause }),
                  ),
                )
              if (session.location.workspaceID)
                return yield* new ToolFailure({ message: "Xcode requires a local session" })
              const directory = session.location.directory
              const effective = yield* effectiveProjectCommand(directory, command)
              yield* permission.assert({ ...Permission.invocation(context), ...permissionFor(directory, effective) })
              const output = yield* projectEffect(directory, effective)
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError((error) => new ToolFailure({ message: error.message }))),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
