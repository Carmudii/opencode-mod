import { expect, test } from "bun:test"
import { Option } from "effect"
import { checkpointBytes, decodePersistentFrame, persistentInput } from "./persistent-protocol"

test("encodes explicit control separately from terminal input", () => {
  expect([...persistentInput(120, 40)]).toEqual([0, 0, 120, 0, 40])
  expect([...persistentInput(80, 24, "ls\n")]).toEqual([1, 0, 80, 0, 24, 108, 115, 10])
  expect([...checkpointBytes("aGVsbG8=")]).toEqual([104, 101, 108, 108, 111])
})

test("decodes role changes and rejects malformed terminal frames", () => {
  expect(Option.getOrNull(decodePersistentFrame('{"type":"controller_changed","attachmentID":"observer"}'))).toEqual({
    type: "controller_changed",
    attachmentID: "observer",
  })
  expect(Option.isNone(decodePersistentFrame('{"type":"resized","cols":"invalid","rows":24}'))).toBe(true)
  expect(Option.isNone(decodePersistentFrame("not json"))).toBe(true)
})
