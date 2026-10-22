import { expect, test } from "bun:test"
import { createSessionMessageHandoff, getSessionMessageHandoff, clearSessionMessageHandoff } from "./handoff"
import type { SessionMessageHandoff } from "./handoff"

test("a discarded private composer cannot repopulate its optimistic prompt", () => {
  const key = `private-${crypto.randomUUID()}\u0000session`

  const value: SessionMessageHandoff = {
    message: { id: "msg_private", type: "user", text: "private draft", time: { created: 1 } },
    selection: { agent: "build", model: { providerID: "fixture", id: "model" } },
  }

  const event = { on: () => () => {} }
  const handoff = createSessionMessageHandoff(key, "ses_private", event, () => false)

  try {
    handoff.set(value)
    expect(getSessionMessageHandoff(key)).toBeUndefined()
  } finally {
    clearSessionMessageHandoff(key, value.message.id)
  }
})
