export * as IosProject from "./ios-project.js"

import { Schema } from "effect"
import { Session } from "./session.js"

const project = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))
const udid = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i))
const scheme = Schema.String.check(Schema.isPattern(/^[^-\s\x00-\x1f][^\x00-\x1f\x7f]{0,254}$/))
export const Command = Schema.Union([
  Schema.Struct({ action: Schema.Literal("discover") }),
  Schema.Struct({
    action: Schema.Literal("runtimeLogs"),
    udid,
    bundleId: Schema.String.check(Schema.isMaxLength(255), Schema.isPattern(/^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+$/i)),
  }),
  Schema.Struct({ action: Schema.Literal("schemes"), project }),
  Schema.Struct({ action: Schema.Literals(["boot", "shutdown"]), udid }),
  Schema.Struct({ action: Schema.Literals(["build", "test", "install"]), project, scheme, udid }),
  Schema.Struct({
    action: Schema.Literal("relaunch"),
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
})
export type Output = typeof Output.Type
