import { expect, test } from "bun:test"
import { BoxRenderable, CodeRenderable, MarkdownRenderable, ScrollBoxRenderable, TextareaRenderable, type Renderable } from "@opentui/core"
import { Edge } from "@opentui/core/yoga"
import type { SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

const session = {
  id: "ses_card_geometry",
  title: "Synthetic card geometry",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

type Options = { width: number; scrollbar: boolean; sidebar: "auto" | "hide"; overflow: boolean; patch?: boolean; write?: boolean }

function walk(node: Renderable): Renderable[] {
  return [node, ...node.getChildren().flatMap(walk)]
}

function leftBorder(node: Renderable): BoxRenderable {
  if (node instanceof BoxRenderable && Array.isArray(node.border) && node.border.includes("left")) return node
  if (!node.parent) throw new Error(`No left-border card above ${node.id}`)
  return leftBorder(node.parent)
}

function rect(node: Renderable) {
  return {
    id: node.id,
    type: node.constructor.name,
    x: node.x,
    y: node.y,
    width: node.width,
    height: node.height,
    right: node.x + node.width,
    paddingLeft: node.getPadding(Edge.Left).value || 0,
    paddingRight: node.getPadding(Edge.Right).value || 0,
    // 0.6.6 owns Yoga nodes natively; group 3 is NativeStyleGroup.Border.
    borderLeft: node.ctx.nativeScene.getStyle(node, 3, 0, Edge.Left).value,
    visible: node.visible,
    layout: node.getLayout(),
  }
}

// OpenTUI 0.8 scroll parts expose native geometry rather than Renderable children/styles.
function geometry(node: { x: number; y: number; width: number; height: number }) {
  return { x: node.x, y: node.y, width: node.width, height: node.height, right: node.x + node.width }
}

async function launch(options: Options) {
  const messages: SessionMessageInfo[] = [
    { type: "user", id: "msg_short_user", text: "Short user marker", time: { created: 0 } },
    { type: "user", id: "msg_long_user", text: `Long user marker ${"U".repeat(240)}`, time: { created: 1 } },
    {
      type: "assistant",
      id: "msg_assistant",
      agent: "build",
      model: { providerID: "fixture", id: "fixture" },
      finish: "stop",
      time: { created: 2, completed: 2002 },
      content: [
        {
          type: "reasoning",
          text: "**Reasoning marker**\n\nReasoning body marker.",
          time: { created: 2, completed: 1002 },
        },
        {
          type: "tool",
          id: "call_shell",
          name: "shell",
          time: { created: 1002, ran: 1003, completed: 1502 },
          state: {
            status: "completed",
            input: { command: `printf shell-command-marker-${"C".repeat(200)}` },
            content: [{ type: "text", text: `${"O".repeat(240)}\nshell-output-marker` }],
            metadata: {},
          },
        },
        { type: "text", text: `**Assistant marker**\n\nAssistant body ${"A".repeat(240)}` },
        ...(options.patch
          ? [{
              type: "tool" as const,
              id: "call_patch",
              name: "patch",
              time: { created: 1503, ran: 1504, completed: 1600 },
              state: {
                status: "completed" as const,
                input: {},
                content: [{ type: "text", text: "Patch complete" }],
                metadata: { applied: [{ type: "add", resource: `${"long-directory/".repeat(20)}final-marker.ts` }] },
              },
            } satisfies SessionMessageAssistantTool]
          : []),
        ...(options.write
          ? [{
              type: "tool" as const,
              id: "call_write",
              name: "write",
              time: { created: 1601, ran: 1602, completed: 1700 },
              state: {
                status: "completed" as const,
                input: { path: "/tmp/card-script.txt", content: `code-line-marker\n${"Z".repeat(180)}\nlast-code-line` },
                content: [{ type: "text", text: "Write complete" }],
                metadata: {},
              },
            } satisfies SessionMessageAssistantTool]
          : []),
        ...(options.overflow
          ? [{ type: "text" as const, text: Array.from({ length: 80 }, (_, i) => `Trailing line ${i}`).join("\n") }]
          : []),
      ],
    },
  ]
  const setup = await createAppFixture({
    width: options.width,
    height: 64,
    args: { sessionID: session.id },
    config: {
      animations: false,
      tabs: { mode: "off" },
      session: {
        scrollbar: options.scrollbar,
        sidebar: options.sidebar,
        grouping: "none",
        thinking: "show",
        markdown: "rendered",
      },
    },
    fetch: (url, request) => {
      // The upstream goal footer reads through RPC, which uses POST even for queries.
      if (url.pathname === "/api/rpc/opencode.goal/get") return
      if (request.method !== "GET") throw new Error(`Unexpected mutation: ${request.method} ${url.pathname}`)
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: messages.toReversed(), cursor: {} })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
    },
  })
  return setup
}

function nodes(setup: Awaited<ReturnType<typeof launch>>) {
  const all = walk(setup.renderer.root)
  const scroll = all.find((node): node is ScrollBoxRenderable => node instanceof ScrollBoxRenderable)
  const prompt = all.find((node): node is TextareaRenderable => node instanceof TextareaRenderable)
  const text = (marker: string) => {
    const node = all.find((node) => "plainText" in node && typeof node.plainText === "string" && node.plainText.includes(marker))
    if (!node) throw new Error(`Missing text: ${marker}`)
    return node
  }
  const markdown = all.find((node): node is MarkdownRenderable => node instanceof MarkdownRenderable && node.content.startsWith("**Assistant marker**"))
  if (!scroll || !prompt || !markdown) throw new Error("Missing transcript, prompt, or Markdown")
  return {
    scroll,
    prompt,
    composer: leftBorder(prompt),
    short: text("Short user marker"),
    long: text("Long user marker"),
    command: text("printf shell-command-marker"),
    output: text("shell-output-marker"),
    markdown,
  }
}

async function settle(setup: Awaited<ReturnType<typeof launch>>) {
  await setup.waitForFrame((frame) => frame.includes("Assistant marker") || frame.includes("Trailing line"), { maxPasses: 100 })
  setup.mockInput.pressKey("g", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("Short user marker"), { maxPasses: 100 })
  await setup.waitForVisualIdle({ quietFrames: 3, maxFrames: 100 })
}

async function measure(setup: Awaited<ReturnType<typeof launch>>, options: Options, label: string) {
  const found = nodes(setup)
  const result = {
    ...options,
    pane: rect(setup.renderer.root.findDescendantById("session-pane")!),
    scroll: rect(found.scroll),
    viewport: geometry(found.scroll.viewport),
    content: geometry(found.scroll.content),
    scrollbar: {
      ...geometry(found.scroll.verticalScrollBar),
      visible: found.scroll.verticalScrollBar.visible,
      track: found.scroll._scrollState().bars[1].track,
    },
    scrollHeight: found.scroll.scrollHeight,
    scrollTop: found.scroll.scrollTop,
    composer: rect(found.composer),
    prompt: rect(found.prompt),
    shortCard: rect(leftBorder(found.short)),
    shortText: rect(found.short),
    longCard: rect(leftBorder(found.long)),
    longText: rect(found.long),
    toolCard: rect(leftBorder(found.command)),
    command: rect(found.command),
    output: rect(found.output),
    markdown: rect(found.markdown),
    markdownConcealed: found.markdown.conceal,
    shortParent: rect(found.short.parent!),
    commandParent: rect(found.command.parent!),
  }
  if (process.env.CARD_LAYOUT_ARTIFACTS) {
    const base = `${process.env.CARD_LAYOUT_ARTIFACTS}/${label}`
    const frame = setup.captureCharFrame()
    const spans = setup.captureSpans()
    await Bun.write(`${base}.json`, JSON.stringify(result, null, 2))
    await Bun.write(`${base}.txt`, frame)
    await Bun.write(`${base}.spans.json`, JSON.stringify(spans, null, 2))
    const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    const rows = spans.lines.flatMap((line, y) => {
      let x = 0
      return line.spans.map((span) => {
        const offset = x
        x += span.width
        const background = span.bg.toInts()
        const foreground = span.fg.toInts()
        return `<rect x="${offset * 8}" y="${y * 16}" width="${span.width * 8}" height="16" fill="rgb(${background.slice(0, 3).join(",")})"/><text x="${offset * 8}" y="${y * 16 + 12}" fill="rgb(${foreground.slice(0, 3).join(",")})">${escape(span.text)}</text>`
      })
    })
    await Bun.write(`${base}.svg`, `<svg xmlns="http://www.w3.org/2000/svg" width="${spans.cols * 8}" height="${spans.rows * 16}" font-family="monospace" font-size="13" xml:space="preserve">${rows.join("")}</svg>`)
  }
  const gutter = options.width < 44 ? 1 : 2
  const right = result.pane.right - gutter
  expect(result.shortCard.x).toBe(result.pane.x + gutter)
  for (const card of [result.shortCard, result.longCard, result.toolCard, result.composer]) {
    expect(card.right).toBe(right)
    expect(card.x).toBe(result.shortCard.x)
    expect(card.borderLeft).toBe(1)
  }
  for (const item of [result.shortText, result.longText, result.command, result.output, result.markdown]) {
    expect(item.x).toBe(result.shortCard.x + 3)
    expect(item.right).toBe(right - 2)
  }
  expect(found.markdown.conceal).toBe(true)
  expect(found.markdown.streaming).toBe(false)
  expect(result.scrollbar.visible).toBe(options.scrollbar)
  // Native retains track geometry when hidden; the visible flag controls painting.
  expect(result.scrollbar.track.width).toBe(1)
  const frame = setup.captureCharFrame().split("\n")
  expect(frame.join("\n")).toContain("Assistant marker")
  expect(frame.join("\n")).not.toContain("**Assistant marker**")
  expect(frame.join("\n")).toContain("Reasoning marker")
  expect(frame.join("\n")).toContain("Thought: 1.0s")
  for (const card of [result.shortCard, result.longCard, result.toolCard]) {
    for (let y = Math.max(card.y, result.viewport.y); y < Math.min(card.y + card.height, result.viewport.y + result.viewport.height); y++) {
      expect(frame[y].slice(card.right - 2, card.right)).toBe("  ")
    }
  }
  expect(result.scrollHeight > result.viewport.height).toBe(options.overflow)
  return result
}

for (const width of [40, 80, 160]) {
  for (const scrollbar of [false, true]) {
    for (const overflow of [false, true]) {
      const options: Options = { width, scrollbar, overflow, sidebar: width === 160 ? "auto" : "hide" }
      const label = `${width}-${options.sidebar}-bar${Number(scrollbar)}-overflow${Number(overflow)}`
      test(`session cards align with composer: ${label}`, async () => {
        await using setup = await launch(options)
        await settle(setup)
        await measure(setup, options, label)
      }, 20000)
    }
  }
}

test.each([false, true])("wide session without sidebar keeps card alignment, scrollbar %s", async (scrollbar) => {
  const options: Options = { width: 160, scrollbar, sidebar: "hide", overflow: false }
  await using setup = await launch(options)
  await settle(setup)
  await measure(setup, options, `160-hide-bar${Number(scrollbar)}`)
}, 20000)

test.each([false, true])("session card gutters survive narrow/wide resize, scrollbar %s", async (scrollbar) => {
  const options: Options = { width: 160, scrollbar, sidebar: "auto", overflow: false }
  await using setup = await launch(options)
  await settle(setup)
  await measure(setup, options, `resize-${Number(scrollbar)}-initial`)
  for (const width of [120, 121, 80, 44, 40, 160]) {
    setup.resize(width, 64)
    await setup.waitForVisualIdle({ quietFrames: 3, maxFrames: 100 })
    await measure(setup, { ...options, width }, `resize-${Number(scrollbar)}-${width}`)
  }
}, 20000)

test("the scrollbar remains clickable inside the right gutter", async () => {
  const options: Options = { width: 80, scrollbar: true, sidebar: "hide", overflow: true }
  await using setup = await launch(options)
  await settle(setup)
  const { scroll, composer } = nodes(setup)
  const bar = scroll.verticalScrollBar
  const before = scroll.scrollTop
  await setup.mockMouse.click(bar.x + bar.width - 1, bar.y + bar.height - 2)
  await setup.waitForVisualIdle()
  expect(scroll.scrollTop).toBeGreaterThan(before)
  expect(bar.x).toBe(composer.x + composer.width)
  expect(setup.captureCharFrame()).toContain("Trailing line")
}, 20000)

test.each([false, true])("patch cards preserve long filenames and right padding, scrollbar %s", async (scrollbar) => {
  await using setup = await launch({ width: 80, scrollbar, sidebar: "hide", overflow: false, patch: true })
  await setup.waitForFrame((frame) => frame.includes("final-marker.ts"), { maxPasses: 100 })
  await setup.waitForVisualIdle()
  const { composer } = nodes(setup)
  const right = composer.x + composer.width
  const rows = setup.captureCharFrame().split("\n").filter((row) => row.includes("final-marker.ts"))
  expect(rows).toHaveLength(2)
  for (const row of rows) expect(row.slice(right - 2, right)).toBe("  ")
}, 20000)

test.each([40, 156])("Write code cards align with shell cards and the composer at %s columns", async (width) => {
  await using setup = await launch({ width, scrollbar: true, sidebar: "auto", overflow: false, write: true })
  await setup.waitForFrame((frame) => frame.includes("code-line-marker"), { maxPasses: 100 })
  await setup.waitForVisualIdle()
  const { composer, command, scroll } = nodes(setup)
  const code = walk(setup.renderer.root).find(
    (node): node is CodeRenderable => node instanceof CodeRenderable && node.content.startsWith("code-line-marker"),
  )
  expect(code).toBeDefined()
  const card = leftBorder(code!)
  const right = card.x + card.width
  expect(card.x).toBe(composer.x)
  expect(card.width).toBe(composer.width)
  expect(card.width).toBe(leftBorder(command).width)
  expect(code!.x + code!.width).toBeLessThanOrEqual(right - 2)
  const rows = setup.captureCharFrame().split("\n")
  for (let y = Math.max(card.y, scroll.viewport.y); y < Math.min(card.y + card.height, scroll.viewport.y + scroll.viewport.height); y++) {
    expect(rows[y].slice(right - 2, right)).toBe("  ")
  }
}, 20000)
