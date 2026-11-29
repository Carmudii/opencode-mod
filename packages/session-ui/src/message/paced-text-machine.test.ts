import { expect, test } from "bun:test"
import { createPacedTextState, transitionPacedText } from "./paced-text-machine"

test("a short live delta enters paced reveal", () => {
  const state = transitionPacedText(createPacedTextState(""), { type: "sync", text: "abc", live: true })
  expect(state.status).toBe("pacing")
})
