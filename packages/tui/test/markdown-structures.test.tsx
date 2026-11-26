import { expect, test } from "bun:test"
import {
  BoxRenderable,
  CodeRenderable,
  MarkdownRenderable,
  SyntaxStyle,
  TextAttributes,
  type MarkdownOptions,
  type Renderable,
} from "@opentui/core"
import { createTestRenderer, ManualClock, setRendererCapabilities, TestRecorder } from "@opentui/core/testing"
import { testRender, useRenderer } from "@opentui/solid"
import { batch, createSignal, onCleanup } from "solid-js"
import { createPacedMarkdown } from "../src/util/paced-markdown"

async function fixture(content: string, width = 80, renderNode?: MarkdownOptions["renderNode"]) {
  const output = await createTestRenderer({ width, height: 30, consoleMode: "disabled" })
  const syntax = SyntaxStyle.fromStyles(
    {
      default: { fg: "#ffffff" },
      "markup.quote": { fg: "#8899aa" },
      "markup.strong": { bold: true },
      "markup.italic": { italic: true },
      "markup.link.label": { underline: true },
    },
    output.renderer.nativeScene,
  )
  const markdown = new MarkdownRenderable(output.renderer, {
    content,
    syntaxStyle: syntax,
    streaming: true,
    internalBlockMode: "top-level",
    renderNode,
  })
  output.renderer.root.add(markdown)
  return {
    ...output,
    markdown,
    frame: () =>
      output
        .captureCharFrame()
        .split("\n")
        .map((line) => line.trimEnd())
        .join("\n")
        .trimEnd(),
    async settle() {
      await output.renderOnce()
      await finish(markdown)
      await output.renderOnce()
    },
    async [Symbol.asyncDispose]() {
      output.renderer.destroy()
      await output.renderer.closed
      syntax.destroy()
    },
  }
}

test.each([40, 100].flatMap((width) => ["\n", "\n\n"].map((separator) => ({ width, separator }))))(
  "task state survives updates, completion and source toggles: %j",
  async ({ width, separator }) => {
    const source = ["- [ ] Pending", "- [x] Done", "- Plain"].join(separator)
    await using output = await fixture(source, width)
    await output.settle()
    const lines = () => output.frame().split("\n").filter(Boolean)
    expect(lines()).toEqual(["- [ ] Pending", "- [x] Done", "- Plain"])
    const changed = ["- [x] Pending", "- [ ] Done", "- Plain"].join(separator)
    output.markdown.content = changed
    await output.settle()
    expect(lines()).toEqual(["- [x] Pending", "- [ ] Done", "- Plain"])
    output.markdown.streaming = false
    for (const conceal of [false, true]) {
      output.markdown.conceal = conceal
      await output.settle()
      expect(lines()).toEqual(["- [x] Pending", "- [ ] Done", "- Plain"])
      expect(output.markdown.content).toBe(changed)
    }
  },
)

test("ordered and nested tasks preserve numbering, state and source spelling", async () => {
  const source = "9. [ ] Outer\n   - [x] Inner\n10. [X] Final"
  await using output = await fixture(source)
  for (const conceal of [true, false, true]) {
    output.markdown.conceal = conceal
    await output.settle()
    expect(
      output
        .frame()
        .split("\n")
        .map((line) => line.trim()),
    ).toEqual(["9. [ ] Outer", "- [x] Inner", conceal ? "10. [x] Final" : "10. [X] Final"])
    expect(output.markdown.content).toBe(source)
  }
})

test.each([40, 100])("nested quotes retain structure and inline styles across updates at width %s", async (width) => {
  const source = "> **Outer**\n>\n> > *Inner*"
  await using output = await fixture(source, width)
  await output.settle()
  expect(output.frame()).toContain("│ Outer")
  expect(output.frame()).toContain("│ │ Inner")
  expect(output.frame()).not.toContain(">")
  const quote = output.markdown.getChildren()[0]
  const nested = quote?.getChildren().find((child) => child instanceof BoxRenderable)
  expect(nested).toBeDefined()
  if (!nested) throw new Error("Expected a nested quote renderable")
  const spans = output.captureSpans().lines.flatMap((line) => line.spans)
  expect(spans.find((span) => span.text.includes("Outer"))!.attributes & TextAttributes.BOLD).toBeTruthy()
  expect(spans.find((span) => span.text.includes("Inner"))!.attributes & TextAttributes.ITALIC).toBeTruthy()
  output.markdown.content = source + " tail"
  await output.settle()
  expect(output.frame()).toContain("│ │ Inner tail")
  expect(output.markdown.getChildren()[0]).toBe(quote)
  expect(quote?.getChildren()).toContain(nested)
  output.markdown.streaming = false
  output.markdown.conceal = false
  await output.settle()
  expect(output.frame()).toContain("> *Inner* tail")
  output.markdown.conceal = true
  await output.settle()
  expect(output.frame()).toContain("│ │ Inner tail")
  expect(output.frame()).not.toContain(">")
  expect(output.markdown.content).toBe(source + " tail")
})

test("a plugin default renderer keeps three quote levels and empty quote lines", async () => {
  const source = "> Outer\n>\n> > Middle\n> >\n> > > Deep"
  let defaults = 0
  await using output = await fixture(source, 80, (token, context) => {
    if (token.type !== "blockquote") return
    defaults++
    return context.defaultRender()
  })
  await output.settle()
  expect(defaults).toBeGreaterThan(0)
  expect(output.frame()).toContain("│ │ │ Deep")
  expect(output.frame()).not.toContain(">")
  output.markdown.content = ">\n> >\n> > > Deep"
  await output.settle()
  expect(output.frame()).toContain("│ │ │ Deep")
  expect(output.frame()).not.toContain("Outer")
})

test.each([true, false])("quoted references survive capability changes while streaming=%s", async (streaming) => {
  const href = "https://example.com/docs"
  const source = `> Quote [Docs][guide]\n>\n> > Nested [Docs][guide]\n\n[guide]: ${href}`
  await using output = await fixture(source)
  output.markdown.streaming = streaming
  const children = output.markdown.getChildren()
  for (const hyperlinks of [false, true, false]) {
    output.renderer.emit("capabilities", setRendererCapabilities(output.renderer, { hyperlinks }))
    await output.settle()
    const label = hyperlinks ? "Docs" : `Docs (${href})`
    expect(output.frame()).toBe(`│ Quote ${label}\n│\n│ │ Nested ${label}`)
    const rows = output.frame().split("\n")
    for (const y of [0, 2]) {
      expect(output.renderer.getLinkAt(rows[y]!.indexOf("Docs"), y)).toBe(href)
      const span = output.captureSpans().lines[y]?.spans.find((span) => span.text.includes("Docs"))
      expect((span?.attributes ?? 0) & TextAttributes.UNDERLINE).toBeTruthy()
    }
    const quote = output.captureSpans().lines[0]?.spans.find((span) => span.text.includes("Quote"))
    expect(quote?.fg.toInts()).toEqual([136, 153, 170, 255])
    expect(output.markdown.content).toBe(source)
    expect(output.markdown.getChildren()).toEqual(children)
  }
})

test("task markers and nested quotes keep their paced budget through theme and capability refreshes", async () => {
  const clock = new ManualClock()
  const [content, setContent] = createSignal("")
  const [live, setLive] = createSignal(true)
  const [theme, setTheme] = createSignal(false)
  let markdown: MarkdownRenderable | undefined
  const output = await testRender(
    () => {
      const renderer = useRenderer()
      const styles = ["#ffffff", "#ff0000"].map((fg) =>
        SyntaxStyle.fromStyles({ default: { fg } }, renderer.nativeScene),
      )
      onCleanup(() => styles.forEach((style) => style.destroy()))
      const paced = createPacedMarkdown({ text: content, live, enabled: () => true, renderOptions: theme })
      return (
        <markdown
          ref={(node) => {
            markdown = node
            paced.ref(node)
          }}
          content={paced.shown()}
          streaming={paced.streaming()}
          syntaxStyle={styles[theme() ? 1 : 0]!}
          internalBlockMode="top-level"
        />
      )
    },
    { width: 80, height: 20, clock },
  )
  output.renderer.pause()
  await output.renderOnce()
  const recorder = new TestRecorder(output.renderer)
  recorder.rec()
  const source = "- [x] Task\n\n> Outer\n>\n> > Inner"
  try {
    batch(() => {
      setContent(source)
      setLive(false)
    })
    for (let frame = 0; frame < 60; frame++) {
      if (frame === 8) setTheme(true)
      if (frame === 9)
        output.renderer.emit("capabilities", setRendererCapabilities(output.renderer, { hyperlinks: true }))
      clock.advance(16)
      await output.renderOnce()
      await finish(output.renderer.root)
    }
    const frames = recorder.recordedFrames.map((entry) => entry.frame.replace(/[\s│]/g, ""))
    const expected = "-[x]TaskOuterInner"
    expect(frames.at(-1)).toBe(expected)
    expect(frames.every((frame) => expected.startsWith(frame))).toBe(true)
    expect(frames.every((frame, i) => frame.length - (frames[i - 1]?.length ?? 0) <= 1)).toBe(true)
    expect(markdown?.content).toBe(source)
    expect(output.renderer.liveRequestCount).toBe(0)
  } finally {
    recorder.stop()
    output.renderer.destroy()
    await output.renderer.closed
  }
})

async function finish(node: Renderable): Promise<void> {
  if (node instanceof CodeRenderable) await node.highlightingDone
  await Promise.all(node.getChildren().map(finish))
}
