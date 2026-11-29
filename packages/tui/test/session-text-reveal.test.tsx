import { expect, test } from "bun:test"
import { MarkdownRenderable, type Renderable } from "@opentui/core"
import type { SessionMessageInfo } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"
import { waitForHighlightedFrame } from "./fixture/frame"

test.each(["overlapping backlogs", "first chunk with completion"] as const)(
  "production TextParts share painted frames: %s",
  async (scenario) => {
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
    const frames: string[] = []
    const rendered = (node: MarkdownRenderable) => {
      if (!node.visible) return ""
      return output
        .captureCharFrame()
        .split("\n")
        .slice(node.screenY, node.screenY + node.height)
        .map((line) => line.slice(node.screenX, node.screenX + node.width).trim())
        .join("")
    }
    const record = () => {
      frames.push(
        markdown(output.renderer.root)
          .filter((node) => !previous.includes(node))
          .map(rendered)
          .join(""),
      )
    }
    output.renderer.on("frame", record)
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
    if (scenario === "first chunk with completion")
      output.events.emit({
        id: "evt_atomic_step_end",
        type: "session.step.ended",
        created: 5,
        location: { directory },
        durable: { aggregateID: session.id, seq: 2, version: 1 },
        data: {
          sessionID: session.id,
          assistantMessageID: "msg_new",
          finish: "stop",
          cost: 0,
          tokens: session.tokens,
        },
      })
    // Network delivery is asynchronous; wait for the real row mount, not a number of frames.
    const deadline = Date.now() + 5_000
    while (markdown(output.renderer.root).length === previous.length) {
      if (Date.now() > deadline) throw new Error("The live TextPart did not mount")
      await Bun.sleep(1)
    }
    const part = markdown(output.renderer.root).find((node) => !previous.includes(node))!
    // A requested layout frame may finish during asynchronous delivery even after pausing the loop.
    expect(rendered(part).length).toBeLessThanOrEqual(1)
    for (let i = 0; i < 2; i++) {
      const shown = rendered(part).length
      await output.renderOnce()
      expect(rendered(part)).toBe("abcdefghijklmnopqrst".slice(0, shown + 1))
    }
    if (scenario === "first chunk with completion") {
      for (let i = 0; i < 20; i++) await output.renderOnce()
      output.renderer.off("frame", record)
      const counts = frames.map((frame) => frame.length)
      expect(counts.every((count, i) => count - (counts[i - 1] ?? 0) <= 1)).toBe(true)
      expect(frames.at(-1)).toBe("abcdefghijklmnopqrst")
      expect(part.streaming).toBe(false)
      expect(output.renderer.liveRequestCount).toBe(0)
      expect(previous.map((node) => node.content)).toContain(history)
      return
    }
    output.events.emit({
      id: "evt_text_end",
      type: "session.text.ended",
      created: 5,
      location: { directory },
      durable: { aggregateID: session.id, seq: 2, version: 1 },
      data: { sessionID: session.id, assistantMessageID: "msg_new", ordinal: 0, text: "abcdefghijklmnopqrst" },
    })
    output.events.emit({
      id: "evt_second_start",
      type: "session.text.started",
      created: 6,
      location: { directory },
      durable: { aggregateID: session.id, seq: 3, version: 1 },
      data: { sessionID: session.id, assistantMessageID: "msg_new", ordinal: 1 },
    })
    output.events.emit({
      id: "evt_second_delta",
      type: "session.text.delta",
      created: 7,
      location: { directory },
      data: { sessionID: session.id, assistantMessageID: "msg_new", ordinal: 1, delta: "uvwxyz" },
    })
    const secondDeadline = Date.now() + 5_000
    while (markdown(output.renderer.root).length !== previous.length + 2) {
      if (Date.now() > secondDeadline) throw new Error("The second live TextPart did not mount")
      await Bun.sleep(1)
    }
    const second = markdown(output.renderer.root).find((node) => node !== part && !previous.includes(node))!
    expect(rendered(part).length).toBeLessThan(19)
    expect(rendered(second)).toBe("")
    for (let i = 0; i < 26; i++) await output.renderOnce()
    expect(rendered(part)).toBe("abcdefghijklmnopqrs")
    expect(rendered(second)).toBe("uvwxy")
    expect(part.content).toBe("abcdefghijklmnopqrst")
    expect(second.content).toBe("uvwxyz")
    expect(frames.at(-1)).toBe("abcdefghijklmnopqrsuvwxy")
    expect(output.renderer.liveRequestCount).toBe(0)
    output.events.emit({
      id: "evt_step_end",
      type: "session.step.ended",
      created: 8,
      location: { directory },
      durable: { aggregateID: session.id, seq: 4, version: 1 },
      data: {
        sessionID: session.id,
        assistantMessageID: "msg_new",
        finish: "stop",
        cost: 0,
        tokens: session.tokens,
      },
    })
    const completionDeadline = Date.now() + 5_000
    while (!output.renderer.liveRequestCount) {
      if (Date.now() > completionDeadline) throw new Error("The completion did not release the live tails")
      await Bun.sleep(1)
    }
    for (let i = 0; i < 3; i++) await output.renderOnce()
    output.renderer.off("frame", record)
    const counts = frames.map((frame) => frame.length)
    expect(counts.every((count, i) => count - (counts[i - 1] ?? 0) <= 1)).toBe(true)
    expect(frames.at(-1)).toBe("abcdefghijklmnopqrstuvwxyz")
    expect(part.streaming).toBe(false)
    expect(second.streaming).toBe(false)
    expect(output.renderer.liveRequestCount).toBe(0)
    expect(previous.map((node) => node.content)).toContain(history)
  },
)

function markdown(node: Renderable): MarkdownRenderable[] {
  return [...(node instanceof MarkdownRenderable ? [node] : []), ...node.getChildren().flatMap(markdown)]
}
