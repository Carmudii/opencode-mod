export * as IosProject from "./ios-project.js"

import { Schema } from "effect"
import { optional } from "./schema.js"
import { Session } from "./session.js"

const project = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))
const udid = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i))
const scheme = Schema.String.check(Schema.isPattern(/^[^-\s\x00-\x1f][^\x00-\x1f\x7f]{0,254}$/))
const bundleId = Schema.String.check(
  Schema.isMaxLength(255),
  Schema.isPattern(/^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+$/i),
)
const identity = Schema.NonEmptyString.check(Schema.isMaxLength(256))
export const InspectorState = Schema.Literals([
  "app-missing",
  "sdk-missing",
  "installed",
  "active",
  "unknown",
]).annotate({
  identifier: "IosProject.InspectorState",
})
export type InspectorState = typeof InspectorState.Type
export const Command = Schema.Union([
  Schema.Struct({ action: Schema.Literal("discover") }),
  Schema.Struct({ action: Schema.Literal("inspectorStatus"), udid }),
  Schema.Struct({
    action: Schema.Literal("runtimeLogs"),
    udid,
    bundleId,
  }),
  Schema.Struct({ action: Schema.Literal("schemes"), project }),
  Schema.Struct({ action: Schema.Literals(["boot", "shutdown"]), udid }),
  Schema.Struct({ action: Schema.Literal("test"), project, scheme, udid }),
  Schema.Struct({
    action: Schema.Literals(["build", "install", "relaunch"]),
    project,
    scheme,
    udid,
    inspect: Schema.optionalKey(Schema.Boolean),
  }),
])
export type Command = typeof Command.Type
export const Input = Schema.Struct({ sessionID: Session.ID, command: Command })
export const Output = Schema.Struct({
  log: Schema.String,
  projects: Schema.optionalKey(Schema.Array(Schema.String)),
  schemes: Schema.optionalKey(Schema.Array(Schema.String)),
  devices: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ udid: Schema.String, name: Schema.String, state: Schema.String, runtime: Schema.String }),
    ),
  ),
  bundleId: Schema.optionalKey(Schema.String),
  inspector: optional(
    Schema.Struct({
      project,
      scheme,
      bundleId,
      sdk: optional(Schema.Boolean),
      state: optional(InspectorState),
      buildId: optional(identity),
      runtimeSessionId: optional(identity),
      targetFPS: optional(Schema.Literals([30, 60])),
    }),
  ),
})
export type Output = typeof Output.Type
