import { expect, test } from "bun:test"
import { CodeRenderable, MarkdownRenderable, SyntaxStyle, TextAttributes } from "@opentui/core"
import { createTestRenderer, MockTreeSitterClient } from "@opentui/core/testing"
import { monoMarkdownRenderable } from "../src/mini/mono"

const cases = [
  { source: "# Heading", rendered: "Heading" },
  { source: "__bold__", rendered: "bold" },
  { source: "``code ` tick``", rendered: "code ` tick" },
  { source: "\\*literal\\*", rendered: "*literal*" },
]

test.each(["empty", "error", "rejection", "mono"] as const)(
  "source previews retain exact syntax through delayed %s, completion, and mode changes",
  async (failure) => {
    const out = await createTestRenderer({ width: 80, height: 12, consoleMode: "disabled" })
    const client = new MockTreeSitterClient()
    client.setMockResult(failure === "error" ? { error: "parser unavailable" } : { highlights: [] })
    if (failure === "rejection") {
      const highlight = client.highlightOnce.bind(client)
      client.highlightOnce = async (content, filetype) => {
        await highlight(content, filetype)
        throw new Error("controlled delayed parser rejection")
      }
    }
    const syntax = SyntaxStyle.fromStyles({ default: { fg: "#ffffff" } }, out.renderer.nativeScene)
    try {
      for (const sample of cases) {
        const suffix = failure === "mono" ? " Café →" : ""
        const visibleSuffix = failure === "mono" ? " Caf? ->" : ""
        const source = sample.source + suffix
        const markdown = new MarkdownRenderable(out.renderer, {
          content: source,
          streaming: true,
          conceal: false,
          internalBlockMode: "top-level",
          syntaxStyle: syntax,
          treeSitterClient: client,
        })
        if (failure === "mono") monoMarkdownRenderable(markdown)
        out.renderer.root.add(markdown)
        const child = markdown.getChildren()[0]
        if (!(child instanceof CodeRenderable)) throw new Error("Expected Markdown Code child")
        expect(child.content).toBe(source)
        expect(child.plainText).toBe(sample.source + visibleSuffix)

        const check = async (expected: string) => {
          await out.renderOnce()
          expect(client.isHighlighting()).toBe(true)
          expect(child.plainText).toBe(expected)
          client.resolveAllHighlightOnce()
          await child.highlightingDone
          expect(child.plainText).toBe(expected)
          expect(child.content).toBe(source)
          expect(child.isHighlighting).toBe(false)
        }

        await check(sample.source + visibleSuffix)
        markdown.streaming = false
        await check(sample.source + visibleSuffix)
        markdown.conceal = true
        await check(sample.rendered + visibleSuffix)
        markdown.conceal = false
        await check(sample.source + visibleSuffix)
        markdown.destroyRecursively()
      }
    } finally {
      out.renderer.destroy()
      await out.renderer.closed
      await client.destroy()
      syntax.destroy()
    }
  },
)

test("a warning with usable highlights still applies parser styling", async () => {
  const out = await createTestRenderer({ width: 40, height: 8, consoleMode: "disabled" })
  const client = new MockTreeSitterClient()
  client.setMockResult({ warning: "nonfatal warning", highlights: [[0, 5, "markup.strong"]] })
  const syntax = SyntaxStyle.fromStyles(
    { default: { fg: "#ffffff" }, "markup.strong": { bold: true } },
    out.renderer.nativeScene,
  )
  try {
    const markdown = new MarkdownRenderable(out.renderer, {
      content: "plain",
      conceal: false,
      syntaxStyle: syntax,
      treeSitterClient: client,
    })
    out.renderer.root.add(markdown)
    const child = markdown.getChildren()[0]
    if (!(child instanceof CodeRenderable)) throw new Error("Expected Markdown Code child")
    await out.renderOnce()
    expect(client.isHighlighting()).toBe(true)
    const before = out.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes("plain"))
    expect((before?.attributes ?? 0) & TextAttributes.BOLD).toBe(0)
    client.resolveAllHighlightOnce()
    await child.highlightingDone
    await out.renderOnce()
    const after = out.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes("plain"))
    expect((after?.attributes ?? 0) & TextAttributes.BOLD).toBeTruthy()
    expect(child.plainText).toBe("plain")
  } finally {
    out.renderer.destroy()
    await out.renderer.closed
    await client.destroy()
    syntax.destroy()
  }
})
