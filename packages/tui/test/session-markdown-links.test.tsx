import { expect, spyOn, test } from "bun:test"
import { createTestRenderer, setRendererCapabilities } from "@opentui/core/testing"
import type { SessionMessageInfo } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"
import { waitForHighlightedFrame } from "./fixture/frame"

test.each([
  { hyperlinks: false, streaming: false, thinking: false },
  { hyperlinks: true, streaming: false, thinking: false },
  { hyperlinks: false, streaming: true, thinking: false },
  { hyperlinks: true, streaming: true, thinking: false },
  { hyperlinks: false, streaming: false, thinking: true },
  { hyperlinks: true, streaming: false, thinking: true },
  { hyperlinks: false, streaming: true, thinking: true },
  { hyperlinks: true, streaming: true, thinking: true },
])(
  "transcript links open the browser with native hyperlinks=$hyperlinks streaming=$streaming thinking=$thinking",
  async ({ hyperlinks, streaming, thinking }) => {
    const open = await import("@opencode/util/open")
    using opened = spyOn(open, "openUrl").mockResolvedValue(undefined as never)
    const session = {
      id: "ses_markdown_links",
      title: "Link fixture",
      projectID: "proj_test",
      location: { directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 0, updated: 0 },
    }
    const links = [
      { label: "DocsLabel", url: "https://example.com/docs?mode=cli#intro" },
      { label: "https://example.com/plain", url: "https://example.com/plain" },
      { label: "http://127.0.0.1:3000/status", url: "http://127.0.0.1:3000/status" },
      { label: "ReferenceLabel", url: "https://example.com/guide" },
      { label: "TableLabel", url: "https://example.com/table" },
    ]
    const source = [
      `[DocsLabel](${links[0]!.url})`,
      links[1]!.url,
      `<${links[2]!.url}>`,
      `[ReferenceLabel][guide]`,
      `[guide]: ${links[3]!.url}`,
      `| Link |\n| --- |\n| [TableLabel](${links[4]!.url}) |`,
    ].join("\n\n")
    const messages: SessionMessageInfo[] = [
      { type: "user", id: "msg_prompt", text: "Fixture prompt", time: { created: 0 } },
      {
        type: "assistant",
        id: "msg_links",
        agent: "build",
        model: { providerID: "fixture", id: "fixture" },
        time: { created: 1, ...(streaming ? {} : { completed: 2 }) },
        content: thinking
          ? [{ type: "reasoning", text: source, time: { created: 1, ...(streaming ? {} : { completed: 2 }) } }]
          : [{ type: "text", text: source }],
      },
    ]
    const setup = await createTestRenderer({ width: 100, height: 45, kittyKeyboard: true })
    await setup.renderer.setupTerminal()
    setRendererCapabilities(setup.renderer, { hyperlinks })
    await using output = await createAppFixture({
      setup,
      args: { sessionID: session.id },
      config: {
        animations: streaming,
        tabs: { mode: "off" },
        session: { markdown: "rendered", verbosity: "high", thinking: "show", grouping: "none" },
      },
      fetch: (url) => {
        if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
        if (url.pathname === `/api/session/${session.id}/message`)
          return json({ data: messages.toReversed(), cursor: {} })
        if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      },
    })
    await output.ready
    await waitForHighlightedFrame(output, (frame) => links.every((link) => frame.includes(link.label)))
    expect(output.captureCharFrame()).not.toContain("[DocsLabel]")
    for (const link of links) {
      const rows = output.captureCharFrame().split("\n")
      const y = rows.findIndex((row) => row.includes(link.label))
      const x = rows[y]!.indexOf(link.label) + 1
      expect(output.renderer.getLinkAt(x, y)).toBe(link.url)
      await output.mockMouse.click(x, y)
      expect(opened).toHaveBeenLastCalledWith(link.url)
    }
    expect(opened).toHaveBeenCalledTimes(links.length)
  },
)
