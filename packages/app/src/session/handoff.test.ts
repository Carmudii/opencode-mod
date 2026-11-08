import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createSessionMessageHandoffs, type SessionMessageHandoff } from "./handoff"

test("a discarded private composer cannot repopulate its optimistic prompt", () => {
  const value: SessionMessageHandoff = {
    message: { id: "msg_private", type: "user", text: "private draft", time: { created: 1 } },
    selection: { agent: "build", model: { providerID: "fixture", id: "model" } },
  }
  const scope = createRoot((dispose) => {
    const handoffs = createSessionMessageHandoffs({
      sdk: {
        connection: { status: () => "connected", attempt: () => 0, error: () => undefined },
        event: {
          on: () => () => {},
          listen: () => () => {},
          location: () => ({ on: () => () => {}, listen: () => () => {} }),
        },
      },
      // SAFETY: this case disposes before any send settles; no data synchronization method may run.
      data: { session: {} } as Parameters<typeof createSessionMessageHandoffs>[0]["data"],
    })
    return { handoffs, dispose }
  })
  const handoff = scope.handoffs.forSession("ses_private")
  scope.dispose()
  handoff.set(value)
  expect(scope.handoffs.get("ses_private")).toBeUndefined()
})
