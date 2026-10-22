import { Schema } from "effect"

const Size = Schema.Struct({ cols: Schema.Number, rows: Schema.Number })

const Frame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("attached"),
    inputProtocol: Schema.optional(Schema.Number),
    role: Schema.Literals(["observer", "controller"]),
    info: Schema.Struct({ size: Size }),
  }),
  Schema.Struct({ type: Schema.Literal("controller_changed"), attachmentID: Schema.optional(Schema.String) }),
  Schema.Struct({
    type: Schema.Literal("resized"),
    cols: Schema.Number,
    rows: Schema.Number,
    checkpoint: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("replay_complete") }),
  Schema.Struct({ type: Schema.Literal("exited") }),
])

export const decodePersistentFrame = Schema.decodeUnknownOption(Schema.fromJsonString(Frame))

/** Protocol 1: control (0) or input (1), two big-endian dimensions, then UTF-8 input. */
export function persistentInput(cols: number, rows: number, text?: string) {
  const input = text === undefined ? new Uint8Array() : new TextEncoder().encode(text)
  const frame = new Uint8Array(5 + input.length)
  const view = new DataView(frame.buffer)

  frame[0] = text === undefined ? 0 : 1
  view.setUint16(1, Math.min(65535, Math.max(1, cols)))
  view.setUint16(3, Math.min(65535, Math.max(1, rows)))
  frame.set(input, 5)

  return frame
}

export function checkpointBytes(checkpoint: string) {
  return Uint8Array.from(atob(checkpoint), (character) => character.charCodeAt(0))
}
