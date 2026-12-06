export * as IosSimulatorPointer from "./ios-simulator-pointer.js"
import { Schema } from "effect"

const id = Schema.String.check(Schema.isPattern(/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i))
const point = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 16383 }))
const size = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16384 }))

export const Input = Schema.Struct({
  udid: id,
  gesture: id,
  geometry: Schema.optionalKey(id),
  sequence: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 })),
  phase: Schema.Literals(["down", "scrollBegin", "move", "up", "cancel", "keepalive"]),
  x: point,
  y: point,
  scrollX: Schema.optionalKey(point),
  scrollY: Schema.optionalKey(point),
  width: size,
  height: size,
})
export type Input = typeof Input.Type
export const Output = Schema.Struct({ status: Schema.Literals(["accepted", "unavailable", "rejected"]) })
export type Output = typeof Output.Type
