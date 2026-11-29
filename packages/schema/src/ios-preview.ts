export * as IosPreview from "./ios-preview.js"
import { Schema } from "effect"
import { Session } from "./session.js"

const id = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i))
const leaseSeconds = Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 })))
export const Command = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("apply"),
    targetId: id,
    field: Schema.Literal("constant"),
    value: Schema.Number.check(Schema.isBetween({ minimum: -10000, maximum: 10000 })),
    leaseSeconds,
  }),
  Schema.Struct({
    action: Schema.Literal("apply"),
    targetId: id,
    field: Schema.Literal("priority"),
    value: Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
    leaseSeconds,
  }),
  Schema.Struct({
    action: Schema.Literal("apply"),
    targetId: id,
    field: Schema.Literal("alpha"),
    value: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
    leaseSeconds,
  }),
  Schema.Struct({
    action: Schema.Literal("apply"),
    targetId: id,
    field: Schema.Literals(["isHidden", "isEnabled"]),
    value: Schema.Boolean,
    leaseSeconds,
  }),
  Schema.Struct({ action: Schema.Literal("undo"), editId: id }),
  Schema.Struct({ action: Schema.Literal("reset") }),
])
export const Target = Schema.Struct({
  udid: id,
  bundleId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+$/)),
  buildId: id,
  runtimeSessionId: id,
  command: Command,
})
export const Input = Schema.Struct({ sessionID: Session.ID, ...Target.fields })
export const Output = Schema.Struct({ nonce: id, previewActive: Schema.Boolean, editId: Schema.optionalKey(id) })
export type Target = typeof Target.Type
export type Output = typeof Output.Type
