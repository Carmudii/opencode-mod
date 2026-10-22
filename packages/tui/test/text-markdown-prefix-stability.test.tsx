import { afterAll, expect, mock, test } from "bun:test"
import {
  CodeRenderable,
  getTreeSitterClient,
  MarkdownRenderable,
  SyntaxStyle,
  TextAttributes,
  type Renderable,
} from "@opentui/core"
import { createTestRenderer, MockTreeSitterClient, setRendererCapabilities } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import type { SessionMessageAssistant, SessionMessageAssistantText } from "@opencode/client"
import { ConfigProvider } from "../src/config"
import { ThemeProvider, useThemes } from "../src/context/theme"
import { monoMarkdownRenderable } from "../src/mini/mono"
import { usePlugin } from "../src/plugin/context"
import { createMarkdownRenderer } from "../src/plugin/markdown"
import { createTimelineAnchors } from "../src/routes/session/anchors"
import { TextPart } from "../src/routes/session/message-parts"
import { context } from "../src/routes/session/render-context"
import { emptyThemeSource } from "./fixture/fixture"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

// Replace only the service-dependent plugin host. The production component,
// theme, native renderer and successful Tree-sitter worker are exercised below.
const originalUsePlugin = usePlugin
mock.module("../src/plugin/context", () => ({
  usePlugin: () => ({ markdown: createMarkdownRenderer(() => [{ fixture: () => null }]) }),
}))
afterAll(() => {
  mock.module("../src/plugin/context", () => ({ usePlugin: originalUsePlugin }))
})

const cases: {
  name: string
  content: string
  rendered: string
  styles: { text: string; group: string; attributes: number }[]
}[] = [
  {
    name: "bold control",
    content: "**Stable bold** plain",
    rendered: "Stable bold plain",
    styles: [{ text: "Stable bold", group: "markup.strong", attributes: TextAttributes.BOLD }],
  },
  {
    name: "completed block control",
    content: "**Stable bold**\n\nGrowing tail",
    rendered: "Stable bold\n\nGrowing tail",
    styles: [{ text: "Stable bold", group: "markup.strong", attributes: TextAttributes.BOLD }],
  },
  { name: "entity", content: "Stable &amp; entity plain", rendered: "Stable & entity plain", styles: [] },
  {
    name: "nested emphasis",
    content: "Stable **bold with *nested italic*** plain",
    rendered: "Stable bold with nested italic plain",
    styles: [
      { text: "nested italic", group: "markup.italic", attributes: TextAttributes.BOLD | TextAttributes.ITALIC },
    ],
  },
  {
    name: "strong inline code",
    content: "Stable **bold `inline code` more** plain",
    rendered: "Stable bold inline code more plain",
    styles: [{ text: "inline code", group: "markup.raw", attributes: TextAttributes.BOLD }],
  },
  {
    name: "padded inline code",
    content: "Stable ` padded code ` plain",
    rendered: "Stable padded code plain",
    styles: [{ text: "padded code", group: "markup.raw", attributes: 0 }],
  },
  {
    name: "escaped text",
    content: "**Stable** \\*escaped\\* plain",
    rendered: "Stable *escaped* plain",
    styles: [{ text: "Stable", group: "markup.strong", attributes: TextAttributes.BOLD }],
  },
  { name: "strikethrough control", content: "Stable ~~deleted~~ plain", rendered: "Stable deleted plain", styles: [] },
  {
    name: "heading",
    content: "## Stable heading plain",
    rendered: "Stable heading plain",
    styles: [{ text: "Stable heading", group: "markup.heading.2", attributes: TextAttributes.BOLD }],
  },
  {
    name: "hard break",
    content: "**Stable**\\\nsecond line plain",
    rendered: "Stable\nsecond line plain",
    styles: [{ text: "Stable", group: "markup.strong", attributes: TextAttributes.BOLD }],
  },
  {
    name: "entities outside code",
    content: "&lt; &#65; &#x1F642; `&amp;` &quot;quoted&quot; plain",
    rendered: '< A 🙂 &amp; "quoted" plain',
    styles: [{ text: "&amp;", group: "markup.raw", attributes: 0 }],
  },
  {
    name: "numeric C1 references",
    content: "&#128; &#x80; &#130; &#x9F; &#0; &#xD800; &#x110000; plain",
    rendered: "€ € ‚ Ÿ � � � plain",
    styles: [],
  },
]

test.each(cases)("TextPart keeps correct stable prefix during successful highlighting: $name", async (sample) => {
  const width = 100
  const [message, setMessage] = createStore<SessionMessageAssistant>({
    type: "assistant",
    id: "prefix-fixture",
    agent: "build",
    model: { providerID: "fixture", id: "fixture" },
    time: { created: 0 },
    content: [{ type: "text", text: sample.content }],
  })
  const config = createTuiResolvedConfig({ animations: false, theme: { name: "opencode" } })
  const [mode, setMode] = createSignal<"rendered" | "source">("rendered")
  let themes: ReturnType<typeof useThemes> | undefined
  function Fixture() {
    themes = useThemes()
    return <TextPart last={true} part={message.content[0] as SessionMessageAssistantText} message={message} />
  }
  const output = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={config}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <context.Provider
              value={{
                width,
                terminal: { width, height: 24 },
                sessionID: message.id,
                anchors: createTimelineAnchors(),
                groupExpanded: () => true,
                setGroupExpanded: () => {},
                thinkingMode: () => "show",
                markdownMode: mode,
                groupExploration: () => false,
                diffWrapMode: () => "word",
                models: () => [],
                messageIndex: () => undefined,
                legacyTurns: () => false,
                config,
                mutatePending: async () => false,
                pendingDelivery: () => undefined,
              }}
            >
              <Fixture />
            </context.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width, height: 24, remote: true, targetFps: 120 },
  )
  const cells = () =>
    output.captureSpans().lines.flatMap((line) =>
      line.spans.flatMap((span) =>
        Array.from(span.text).map((text) => ({
          text,
          attributes: span.attributes,
          fg: span.fg?.toInts(),
          bg: span.bg?.toInts(),
        })),
      ),
    )
  function assertText(text: string) {
    const expected = text.split("\n")
    expect(
      output
        .captureCharFrame()
        .split("\n")
        .slice(0, expected.length)
        .map((line) => line.slice(3).trimEnd()),
    ).toEqual(expected)
  }
  function assertStyles() {
    const frame = cells()
    const text = frame.map((cell) => cell.text).join("")
    for (const style of sample.styles) {
      const index = text.indexOf(style.text)
      expect(index).toBeGreaterThanOrEqual(0)
      const start = Array.from(text.slice(0, index)).length
      const foreground = themes?.currentSyntax().getStyle(style.group)?.fg?.toInts()
      if (!foreground) throw new Error(`Missing foreground for ${style.group}`)
      for (const cell of frame.slice(start, start + Array.from(style.text).length)) {
        expect(cell.attributes).toBe(style.attributes)
        expect(cell.fg).toEqual(foreground)
      }
    }
  }
  async function settle() {
    // Providers mount asynchronously; establish an actually highlighted prefix.
    for (let n = 0; n < 3; n++) {
      await output.renderOnce()
      await finish(output.renderer.root)
    }
    await output.renderOnce()
  }
  try {
    await settle()
    assertText(sample.rendered)
    assertStyles()
    const markdown = findMarkdown(output.renderer.root)
    expect(markdown).toBeDefined()
    const blocks = markdown?.getChildren()
    const length = Array.from(sample.rendered.split("\n")[0]).length + 3
    const prefix = cells().slice(0, length)
    for (const suffix of ["x", "xy", "xyz"]) {
      await Bun.sleep(1)
      setMessage("content", 0, { text: sample.content + suffix })
      await output.renderOnce()
      assertText(sample.rendered + suffix)
      assertStyles()
      expect(cells().slice(0, length)).toEqual(prefix)
      await finish(output.renderer.root)
      await output.renderOnce()
      assertText(sample.rendered + suffix)
      assertStyles()
      expect(cells().slice(0, length)).toEqual(prefix)
      expect(findMarkdown(output.renderer.root)).toBe(markdown)
      expect(markdown?.getChildren()).toEqual(blocks)
    }
    setMessage("time", "completed", 1000)
    await settle()
    assertText(sample.rendered + "xyz")
    assertStyles()
    setMode("source")
    await settle()
    assertText(sample.content + "xyz")
    setMode("rendered")
    await settle()
    assertText(sample.rendered + "xyz")
    assertStyles()
    if (sample.name === "heading") {
      const previous = cells()[3].fg
      expect(themes?.setMode("light", false)).toBe(true)
      await settle()
      assertText(sample.rendered + "xyz")
      assertStyles()
      expect(cells()[3].fg).not.toEqual(previous)
    }
  } finally {
    output.renderer.destroy()
    await output.renderer.closed
  }
})

test("parsed Markdown retains chunk hooks, hyperlinks and mini ASCII", async () => {
  const output = await createTestRenderer({ width: 100, height: 12, remote: true })
  const client = getTreeSitterClient()
  const highlight = client.highlightOnce
  let highlights = 0
  client.highlightOnce = function (content, filetype) {
    highlights++
    return highlight.call(this, content, filetype)
  }
  const syntax = SyntaxStyle.fromStyles(
    { default: { fg: "#ffffff" }, "markup.strong": { bold: true } },
    output.renderer.nativeScene,
  )
  const markdown = new MarkdownRenderable(output.renderer, {
    content: "[Docs](https://example.com) **Café** → &amp; `x`",
    syntaxStyle: syntax,
    streaming: true,
    internalBlockMode: "top-level",
    treeSitterClient: client,
  })
  monoMarkdownRenderable(markdown)
  output.renderer.root.add(markdown)
  const child = markdown.getChildren()[0]
  if (!(child instanceof CodeRenderable)) throw new Error("Expected Markdown code child")
  const chunks = child.onChunks
  let transformations = 0
  let linked = false
  child.onChunks = async (result, context) => {
    transformations++
    const transformed = (await chunks?.(result, context)) ?? result
    linked = transformed.some((chunk) => chunk.text === "Docs" && chunk.link?.url === "https://example.com")
    return transformed
  }
  try {
    for (const suffix of ["", " y"]) {
      markdown.content = "[Docs](https://example.com) **Café** → &amp; `x`" + suffix
      await output.renderOnce()
      expect(child.plainText).toBe("Docs (https://example.com) Caf? -> & x" + suffix)
      await finish(markdown)
      await output.renderOnce()
      expect(child.plainText).toBe("Docs (https://example.com) Caf? -> & x" + suffix)
      expect(linked).toBe(true)
    }
    expect(highlights).toBeGreaterThanOrEqual(2)
    expect(transformations).toBeGreaterThanOrEqual(2)
  } finally {
    client.highlightOnce = highlight
    output.renderer.destroy()
    await output.renderer.closed
    syntax.destroy()
  }
})

test.each([
  { label: "direct", content: "[`inline`](https://example.com)", attributes: TextAttributes.UNDERLINE },
  {
    label: "nested",
    content: "[**`inline`**](https://example.com)",
    attributes: TextAttributes.BOLD | TextAttributes.UNDERLINE,
  },
])("code-span links preserve metadata and inherited attributes: $label", async (sample) => {
  const output = await createTestRenderer({ width: 60, height: 8, remote: true })
  setRendererCapabilities(output.renderer, { hyperlinks: true })
  const syntax = SyntaxStyle.fromStyles(
    {
      default: { fg: "#ffffff" },
      "markup.raw": { fg: "#00ff00" },
      "markup.strong": { bold: true },
      "markup.link.label": { underline: true },
    },
    output.renderer.nativeScene,
  )
  const markdown = new MarkdownRenderable(output.renderer, {
    content: sample.content,
    syntaxStyle: syntax,
    streaming: true,
    internalBlockMode: "top-level",
  })
  output.renderer.root.add(markdown)
  const child = markdown.getChildren()[0]
  if (!(child instanceof CodeRenderable)) throw new Error("Expected Markdown code child")
  const chunks = child.onChunks
  const seen: { url?: string; attributes?: number }[] = []
  let transformations = 0
  child.onChunks = async (result, context) => {
    transformations++
    const code = result.find((chunk) => chunk.text === "inline")
    seen.push({ url: code?.link?.url, attributes: code?.attributes })
    return (await chunks?.(result, context)) ?? result
  }
  const assertFrame = (suffix: string) => {
    expect(child.plainText).toBe("inline" + suffix)
    for (let x = 0; x < 6; x++) expect(output.renderer.getLinkAt(x, 0)).toBe("https://example.com")
    const span = output.captureSpans().lines[0].spans[0]
    expect(span.text).toBe("inline")
    expect(span.fg.toInts()).toEqual([0, 255, 0, 255])
    expect(span.attributes).toBe(sample.attributes)
  }
  try {
    for (const suffix of ["", " tail"]) {
      markdown.content = sample.content + suffix
      await output.renderOnce()
      assertFrame(suffix)
      await finish(markdown)
      await output.renderOnce()
      assertFrame(suffix)
      expect(seen.at(-1)).toEqual({ url: "https://example.com", attributes: sample.attributes })
    }
    expect(transformations).toBeGreaterThanOrEqual(2)
  } finally {
    output.renderer.destroy()
    await output.renderer.closed
    syntax.destroy()
  }
})

test.each(["style", "conceal"] as const)("custom Markdown highlighting preserves returned %s", async (hook) => {
  const output = await createTestRenderer({ width: 50, height: 5, remote: true })
  const client = new MockTreeSitterClient({ autoResolveTimeout: 1 })
  client.setMockResult({ highlights: [[0, 12, "default"]] })
  const syntax = SyntaxStyle.fromStyles(
    {
      default: { fg: "#ffffff" },
      "review.warning": { fg: "#ff0000", bold: true, underline: true },
    },
    output.renderer.nativeScene,
  )
  const markdown = new MarkdownRenderable(output.renderer, {
    content: "Visible text",
    syntaxStyle: syntax,
    treeSitterClient: client,
    streaming: true,
    internalBlockMode: "top-level",
  })
  output.renderer.root.add(markdown)
  const child = markdown.getChildren()[0]
  if (!(child instanceof CodeRenderable)) throw new Error("Expected Markdown code child")
  let calls = 0
  child.onHighlight = async () => {
    calls++
    await Bun.sleep(1)
    return hook === "conceal" ? [[0, 7, "review.warning", { conceal: "[hidden]" }]] : [[0, 7, "review.warning"]]
  }
  try {
    await output.renderOnce()
    await finish(markdown)
    await output.renderOnce()
    expect(calls).toBe(1)
    expect(child.plainText).toBe(hook === "conceal" ? "[hidden] text" : "Visible text")
    const span = output.captureSpans().lines[0].spans[0]
    expect(span.text.trimEnd()).toBe(hook === "conceal" ? "[hidden] text" : "Visible")
    expect(span.fg.toInts()).toEqual(hook === "conceal" ? [255, 255, 255, 255] : [255, 0, 0, 255])
    expect(span.attributes).toBe(hook === "conceal" ? 0 : TextAttributes.BOLD | TextAttributes.UNDERLINE)
  } finally {
    output.renderer.destroy()
    await output.renderer.closed
    await client.destroy()
    syntax.destroy()
  }
})

test("image alt decodes entities once and retains links and source spelling", async () => {
  const output = await createTestRenderer({ width: 100, height: 8, remote: true })
  setRendererCapabilities(output.renderer, { hyperlinks: true })
  const syntax = SyntaxStyle.fromStyles(
    { default: { fg: "#ffffff" }, "markup.link.label": { underline: true } },
    output.renderer.nativeScene,
  )
  const markdown = new MarkdownRenderable(output.renderer, {
    content: "Before ![A &amp; B](https://example.com/image.png) after",
    syntaxStyle: syntax,
    streaming: true,
    internalBlockMode: "top-level",
  })
  output.renderer.root.add(markdown)
  try {
    for (const [source, rendered] of [
      ["&amp;", "&"],
      ["&amp;amp;", "&amp;"],
    ]) {
      const content = `Before ![A ${source} B](https://example.com/image.png) after`
      markdown.content = content
      const child = markdown.getChildren()[0]
      if (!(child instanceof CodeRenderable)) throw new Error("Expected Markdown code child")
      for (const suffix of ["", " tail"]) {
        markdown.content = content + suffix
        await output.renderOnce()
        expect(child.plainText).toBe(`Before A ${rendered} B after` + suffix)
        expect(output.renderer.getLinkAt(7, 0)).toBe("https://example.com/image.png")
        await finish(markdown)
        await output.renderOnce()
        expect(child.plainText).toBe(`Before A ${rendered} B after` + suffix)
        expect(output.renderer.getLinkAt(7, 0)).toBe("https://example.com/image.png")
      }
      markdown.conceal = false
      await output.renderOnce()
      expect(child.plainText).toBe(content + " tail")
      await finish(markdown)
      await output.renderOnce()
      expect(child.plainText).toBe(content + " tail")
      markdown.conceal = true
    }
  } finally {
    output.renderer.destroy()
    await output.renderer.closed
    syntax.destroy()
  }
})

test("late Markdown replies stay fenced while the latest preview is visible", async () => {
  const output = await createTestRenderer({ width: 60, height: 8, remote: true })
  const client = new MockTreeSitterClient()
  client.setMockResult({ highlights: [[0, 7, "markup.strong"]] })
  const syntax = SyntaxStyle.fromStyles(
    { default: { fg: "#ffffff" }, "markup.strong": { bold: true } },
    output.renderer.nativeScene,
  )
  const markdown = new MarkdownRenderable(output.renderer, {
    content: "**Old**",
    syntaxStyle: syntax,
    streaming: true,
    internalBlockMode: "top-level",
    treeSitterClient: client,
  })
  output.renderer.root.add(markdown)
  const child = markdown.getChildren()[0]
  if (!(child instanceof CodeRenderable)) throw new Error("Expected Markdown code child")
  const seen: string[] = []
  try {
    await output.renderOnce()
    expect(client.isHighlighting()).toBe(true)
    markdown.content = "**New** &amp; tail"
    const chunks = child.onChunks
    child.onChunks = async (result, context) => {
      seen.push(context.content)
      return (await chunks?.(result, context)) ?? result
    }
    await output.renderOnce()
    client.resolveHighlightOnce()
    await Bun.sleep(1)
    await output.renderOnce()
    expect(output.captureCharFrame()).toContain("New & tail")
    expect(output.captureCharFrame()).not.toContain("Old")
    expect(client.isHighlighting()).toBe(true)
    expect(seen).toEqual([])
    client.resolveAllHighlightOnce()
    await finish(markdown)
    await output.renderOnce()
    expect(output.captureCharFrame()).toContain("New & tail")
    expect(seen).toEqual(["**New** &amp; tail"])
  } finally {
    output.renderer.destroy()
    await output.renderer.closed
    await client.destroy()
    syntax.destroy()
  }
})

test("closing delimiters and entity semicolons still reinterpret unfinished Markdown", async () => {
  const output = await createTestRenderer({ width: 60, height: 8, remote: true })
  const syntax = SyntaxStyle.fromStyles(
    {
      default: { fg: "#ffffff" },
      "markup.strong": { bold: true },
      "markup.raw": { fg: "#00ff00" },
    },
    output.renderer.nativeScene,
  )
  const markdown = new MarkdownRenderable(output.renderer, {
    content: "**Ready",
    syntaxStyle: syntax,
    streaming: true,
    internalBlockMode: "top-level",
  })
  output.renderer.root.add(markdown)
  try {
    for (const [content, expected] of [
      ["**Ready", "**Ready"],
      ["**Ready**", "Ready"],
      ["`code", "`code"],
      ["`code`", "code"],
      ["A &amp", "A &amp"],
      ["A &amp;", "A &"],
    ]) {
      markdown.content = content
      await output.renderOnce()
      const child = markdown.getChildren()[0]
      if (!(child instanceof CodeRenderable)) throw new Error("Expected Markdown code child")
      expect(child.plainText).toBe(expected)
      await finish(markdown)
      await output.renderOnce()
      expect(child.plainText).toBe(expected)
      const span = output.captureSpans().lines[0].spans.find((span) => span.text.includes(expected))
      if (content === "**Ready**") expect(span?.attributes).toBe(TextAttributes.BOLD)
      if (content === "`code`") expect(span?.fg.toInts()).toEqual([0, 255, 0, 255])
    }
  } finally {
    output.renderer.destroy()
    await output.renderer.closed
    syntax.destroy()
  }
})

test("fenced JavaScript still uses successful worker syntax highlights", async () => {
  const output = await createTestRenderer({ width: 60, height: 8, remote: true })
  const syntax = SyntaxStyle.fromStyles(
    { default: { fg: "#ffffff" }, keyword: { fg: "#ff0000", bold: true } },
    output.renderer.nativeScene,
  )
  const markdown = new MarkdownRenderable(output.renderer, {
    content: "```javascript\nconst stable = 1\n```",
    syntaxStyle: syntax,
    streaming: true,
    internalBlockMode: "top-level",
  })
  output.renderer.root.add(markdown)
  const child = markdown.getChildren()[0]
  if (!(child instanceof CodeRenderable)) throw new Error("Expected fenced code")
  let highlighted = false
  child.onHighlight = (result) => {
    highlighted = result.some(([, , group]) => group === "keyword")
    return result
  }
  try {
    await output.renderOnce()
    await finish(markdown)
    await output.renderOnce()
    expect(highlighted).toBe(true)
    expect(child.filetype).toBe("javascript")
    expect(child.plainText).toBe("const stable = 1")
    const keyword = output
      .captureSpans()
      .lines.flatMap((line) => line.spans)
      .find((span) => span.text.includes("const"))
    expect(keyword?.fg.toInts()).toEqual([255, 0, 0, 255])
    expect(keyword?.attributes).toBe(TextAttributes.BOLD)
  } finally {
    output.renderer.destroy()
    await output.renderer.closed
    syntax.destroy()
  }
})

async function finish(node: Renderable): Promise<void> {
  if (node instanceof CodeRenderable) await node.highlightingDone
  await Promise.all(node.getChildren().map(finish))
}

function findMarkdown(node: Renderable): MarkdownRenderable | undefined {
  if (node instanceof MarkdownRenderable) return node
  return node.getChildren().map(findMarkdown).find(Boolean)
}
