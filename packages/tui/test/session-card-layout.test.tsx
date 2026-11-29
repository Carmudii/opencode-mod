import {
  BoxRenderable,
  MarkdownRenderable,
  ScrollBoxRenderable,
  TextareaRenderable,
  type Renderable,
} from "@opentui/core"
import type { SessionMessageInfo } from "@opencode/client"
import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json } from "./fixture/tui-client"

function descendants(node: Renderable): Renderable[] {
  return [node, ...node.getChildren().flatMap(descendants)]
}

function card(node: Renderable): BoxRenderable {
  if (node instanceof BoxRenderable && Array.isArray(node.border) && node.border.includes("left")) return node
  if (!node.parent) throw new Error("Missing session card border")
  return card(node.parent)
}

test.each([false, true])(
  "transcript cards and the composer share gutters on resize, scrollbar %s",
  async (scrollbar) => {
    const session = {
      id: "ses_card_geometry",
      title: "Card geometry",
      projectID: "proj_test",
      location: { directory },
      time: { created: 0, updated: 1 },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    const messages: SessionMessageInfo[] = [
      { type: "user", id: "msg_geometry", text: "User card", time: { created: 0 } },
      {
        type: "assistant",
        id: "msg_answer",
        agent: "build",
        model: { providerID: "fixture", id: "fixture" },
        time: { created: 1, completed: 2 },
        content: [{ type: "text", text: "**Assistant reply**" }],
      },
    ]
    await using app = await createAppFixture({
      width: 80,
      height: 36,
      args: { sessionID: session.id },
      config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide", scrollbar } },
      fetch(url) {
        if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
        if (url.pathname === `/api/session/${session.id}/message`)
          return json({ data: messages.toReversed(), cursor: {} })
        if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      },
    })
    await app.ready
    await waitForHighlightedFrame(app, (frame) => frame.includes("Assistant reply") && frame.includes("User card"))
    for (const width of [80, 40, 44, 156]) {
      app.resize(width, 36)
      await app.waitForVisualIdle()
      const all = descendants(app.renderer.root)
      const pane = app.renderer.root.findDescendantById("session-pane")!
      const user = all.find((r) => "plainText" in r && r.plainText === "User card")!
      const prompt = all.find((r) => r instanceof TextareaRenderable)!
      const markdown = all.find((r) => r instanceof MarkdownRenderable && r.content === "**Assistant reply**")!
      const scroll = all.find((r) => r instanceof ScrollBoxRenderable)!
      const gutter = width < 44 ? 1 : 2
      const right = pane.x + pane.width - gutter
      for (const node of [card(user), card(prompt)]) {
        expect(node.x).toBe(pane.x + gutter)
        expect(node.x + node.width).toBe(right)
      }
      expect(markdown.x).toBe(card(user).x + 3)
      expect(markdown.x + markdown.width).toBe(right - 2)
      expect(scroll.verticalScrollBar.visible).toBe(scrollbar)
      if (scrollbar) expect(scroll.verticalScrollBar.x).toBe(right)
    }
  },
)
