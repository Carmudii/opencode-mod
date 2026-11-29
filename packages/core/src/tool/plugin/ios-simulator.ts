export * as IosSimulatorTools from "./ios-simulator.js"

import { IosSimulator } from "@opencode/schema/ios-simulator"
import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import {
  capabilities,
  system,
  selectDevice,
  simulatorAction,
  simulatorDevices,
  simulatorSnapshot,
} from "../../ios-simulator.js"
import { lookupSourceCandidates } from "../../ios-source-candidate-lookup.js"
import {
  viewScene,
  selectedViewLayer,
  viewScenePermission,
  sourceMap,
  sourceMapPermission,
  sourceTargets,
  sourceTargetsPermission,
} from "../../ios-simulator-source.js"
import type { Session } from "@opencode/schema/session"
import { Permission } from "../../permission.js"

const failure = (error: { message: string }) => new ToolFailure({ message: error.message })

export const Plugin = {
  id: "opencode.tool.ios-simulator",
  effect: Effect.fn(function* (ctx: Context) {
    const permission = yield* Permission.Service
    const sourceDirectory = Effect.fn(function* (sessionID: Session.ID) {
      const session = yield* ctx.session
        .get({ sessionID })
        .pipe(
          Effect.mapError(
            (cause) => new ToolFailure({ message: "Unable to resolve the invoking session", error: cause }),
          ),
        )
      if (session.location.workspaceID)
        return yield* new ToolFailure({ message: "Source mapping requires a local session" })
      return session.location.directory
    })
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name: "ios_ui_source_candidates",
          description:
            "Search the invoking session’s local source files for literal accessibility or constraint identifier declarations. Even a unique result is a candidate. An incomplete scan cannot establish uniqueness.",
          options: { codemode: false },
          input: IosSimulator.SourceCandidatesInput,
          output: IosSimulator.SourceCandidatesOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              const directory = yield* sourceDirectory(context.sessionID)
              const output = yield* lookupSourceCandidates(
                directory,
                input.identifier,
                Permission.invocation(context),
              ).pipe(Effect.provideService(Permission.Service, permission))
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError(failure)),
        }),
      )
      .pipe(Effect.orDie)
    if (process.platform !== "darwin") return
    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "ios_simulator_view_layer",
          description:
            "Inspect one native layer previously selected in the view debugger by its exact runtime session, build, instance and slash-separated path. Returns its geometry, flags and up to 16 child identities.",
          options: { codemode: false },
          input: IosSimulator.ViewLayerInput,
          output: IosSimulator.ViewLayerOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                ...viewScenePermission(input),
                action: "ios_simulator_view_layer",
                ...Permission.invocation(context),
              })
              const directory = yield* sourceDirectory(context.sessionID)
              const scene = yield* viewScene(directory, input, false)
              const output = yield* Effect.try({
                try: () => selectedViewLayer(scene, input),
                catch: (cause) =>
                  new ToolFailure({ message: cause instanceof Error ? cause.message : "Invalid layer selection" }),
              })
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "ios_simulator_source_map",
          description:
            "Locate an exported runtime accessibility identifier in this session's project. Use the existing shell tool to build and install edits, ios_simulator_system to relaunch, then inspect the device again to verify.",
          options: { codemode: false },
          input: IosSimulator.SourceMapInput,
          output: IosSimulator.SourceMapOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                ...sourceMapPermission(input),
                ...Permission.invocation(context),
              })
              const directory = yield* sourceDirectory(context.sessionID)
              const output = yield* sourceMap(directory, input)
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "ios_simulator_source_targets",
          description:
            "Find simulator component instances registered to a range of project Swift source. For a previous selection, supply the SHA-256 recorded when selecting its lines. A mismatch rejects the request. Without sha256 the lines refer to the current workspace file. selectionBasis is matchedFileHash or currentWorkspace respectively. Lines are 1-based and inclusive, optional UTF-16 columns are 1-based with an exclusive end.",
          options: { codemode: false },
          input: IosSimulator.SourceTargetsInput,
          output: IosSimulator.SourceTargetsOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                ...sourceTargetsPermission(input),
                ...Permission.invocation(context),
              })
              const directory = yield* sourceDirectory(context.sessionID)
              const output = yield* sourceTargets(directory, input)
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "ios_simulator_devices",
          description: "List booted iOS simulator names and UDIDs on this Mac.",
          options: { codemode: false },
          input: Schema.Struct({}),
          output: Schema.Struct({ devices: Schema.Array(Schema.Struct({ name: Schema.String, udid: Schema.String })) }),
          execute: (_, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "ios_simulator_devices",
                resources: ["booted"],
                save: ["*"],
                metadata: {},
                ...Permission.invocation(context),
              })
              const output = yield* simulatorDevices()
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "ios_simulator_inspect",
          description:
            "Capture a PNG and the accessibility hierarchy in screen points. Specify the UDID when multiple devices are booted.",
          options: { codemode: false },
          input: Schema.Struct({ udid: Schema.optionalKey(Schema.String) }),
          output: Schema.String,
          execute: (input, context) =>
            Effect.gen(function* () {
              const udid = yield* selectDevice(input.udid)
              yield* permission.assert({
                action: "ios_simulator_inspect",
                resources: [udid],
                save: ["*"],
                metadata: { udid },
                ...Permission.invocation(context),
              })
              const { image, hierarchy, width, height, runtime } = yield* simulatorSnapshot(udid)
              const output = JSON.stringify({ udid, width, height, hierarchy, runtime })
              return {
                output,
                content: [
                  { type: "text" as const, text: output },
                  { type: "file" as const, uri: image, mime: "image/png", name: "simulator.png" },
                ],
              }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "ios_simulator_capabilities",
          description: "List supported system commands for the selected simulator.",
          options: { codemode: false },
          input: Schema.Struct({ udid: Schema.String }),
          output: Schema.Struct({ capabilities: Schema.Record(Schema.String, Schema.Boolean) }),
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "ios_simulator_capabilities",
                resources: [input.udid],
                save: ["*"],
                metadata: input,
                ...Permission.invocation(context),
              })
              const output = yield* capabilities(input.udid)
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "ios_simulator_system",
          description:
            "Run a supported system command on the selected simulator. Use ios_simulator_capabilities to check availability.",
          options: { codemode: false },
          input: IosSimulator.SystemInput,
          output: IosSimulator.SystemOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "ios_simulator_system",
                resources: [input.udid + "/" + input.command.action],
                save: ["*"],
                metadata: input,
                ...Permission.invocation(context),
              })
              const output = yield* system(input)
              return { output, content: JSON.stringify(output) }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "ios_simulator_action",
          description:
            "Control the selected iOS simulator. Coordinates are integer screen points. Inspect it afterward to see the result.",
          options: { codemode: false },
          input: IosSimulator.ActionInput,
          output: Schema.Struct({ ok: Schema.Literal(true) }),
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: "ios_simulator_action",
                resources: [input.udid + "/" + input.action.type],
                save: ["*"],
                metadata: input,
                ...Permission.invocation(context),
              })
              const output = yield* simulatorAction(input)
              return { output, content: "Simulator action completed." }
            }).pipe(Effect.mapError(failure)),
        })
      })
      .pipe(Effect.orDie)
  }),
}
