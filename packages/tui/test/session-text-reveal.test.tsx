import { expect, test } from "bun:test"
import { MarkdownRenderable, type Renderable } from "@opentui/core"
import type { SessionMessageInfo } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"
import { waitForHighlightedFrame } from "./fixture/frame"

test("production TextPart paces its first live chunk while loaded running history is immediate", async () => {
  const session = {
    id: "ses_first_chunk",
    title: "First chunk fixture",
    projectID: "proj_test",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const history = "Existing in-progress history"
  const messages: SessionMessageInfo[] = [
    { type: "user", id: "msg_prompt", text: "Fixture prompt", time: { created: 0 } },
    {
      type: "assistant",
      id: "msg_history",
      agent: "build",
      model: { providerID: "fixture", id: "fixture" },
      time: { created: 1 },
      content: [{ type: "text", text: history }],
    },
    {
      type: "assistant",
      id: "msg_new",
      agent: "build",
      model: { providerID: "fixture", id: "fixture" },
      time: { created: 2 },
      content: [],
    },
  ]
  await using output = await createAppFixture({
    width: 80,
    height: 24,
    args: { sessionID: session.id },
    config: { animations: true, tabs: { mode: "off" }, session: { markdown: "rendered", verbosity: "high" } },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({ data: messages.toReversed(), cursor: {} })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
    },
  })
  await output.ready
  await waitForHighlightedFrame(output, (frame) => frame.includes(history))
  output.renderer.pause()
  await output.waitFor(() => !output.renderer.getSchedulerState().isRendering)
  const previous = markdown(output.renderer.root)
  expect(previous.map((node) => node.content)).toContain(history)
  output.events.emit({
    id: "evt_text_start",
    type: "session.text.started",
    created: 3,
    location: { directory },
    durable: { aggregateID: session.id, seq: 1, version: 1 },
    data: { sessionID: session.id, assistantMessageID: "msg_new", ordinal: 0 },
  })
  output.events.emit({
    id: "evt_text_delta",
    type: "session.text.delta",
    created: 4,
    location: { directory },
    data: { sessionID: session.id, assistantMessageID: "msg_new", ordinal: 0, delta: "abcdefghijklmnopqrst" },
  })
  // Network delivery is asynchronous; wait for the real row mount, not a number of frames.
  const deadline = Date.now() + 5_000
  while (markdown(output.renderer.root).length === previous.length) {
    if (Date.now() > deadline) throw new Error("The live TextPart did not mount")
    await Bun.sleep(1)
  }
  const part = markdown(output.renderer.root).find((node) => !previous.includes(node))!
  // A requested layout frame may finish during asynchronous delivery even after pausing the loop.
  expect(part.content.length).toBeLessThanOrEqual(1)
  for (let i = 0; i < 2; i++) {
    const shown = part.content.length
    await output.renderOnce()
    expect(part.content).toBe("abcdefghijklmnopqrst".slice(0, shown + 1))
  }
  expect(previous.map((node) => node.content)).toContain(history)
})

function markdown(node: Renderable): MarkdownRenderable[] {
  return [...(node instanceof MarkdownRenderable ? [node] : []), ...node.getChildren().flatMap(markdown)]
}
