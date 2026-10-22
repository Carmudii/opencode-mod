import { expect, test } from "bun:test"
import { CodeRenderable, MarkdownRenderable, SyntaxStyle } from "@opentui/core"
import { createTestRenderer, MockTreeSitterClient } from "@opentui/core/testing"
import { monoMarkdownRenderable } from "../src/mini/mono"

test.each([false, true])("mono preserves current parsed previews and source (streaming=%s)", async (streaming) => {
  const out = await createTestRenderer({ width: 80, height: 12, consoleMode: "disabled" })
  const client = new MockTreeSitterClient({ autoResolveTimeout: 0 })
  client.setMockResult({ error: "parser unavailable" })
  const syntax = SyntaxStyle.fromStyles({ default: { fg: "#ffffff" } }, out.renderer.nativeScene)
  try {
    const source = "**Café** → `first`"
    const markdown = new MarkdownRenderable(out.renderer, {
      content: source,
      streaming,
      internalBlockMode: "top-level",
      syntaxStyle: syntax,
      treeSitterClient: client,
    })
    monoMarkdownRenderable(markdown)
    out.renderer.root.add(markdown)
    const child = markdown.getChildren()[0]
    if (!(child instanceof CodeRenderable)) throw new Error("Expected Markdown Code child")
    expect(child.content).toBe(source)
    expect(child.plainText).toBe("Caf? -> first")
    child.content = source
    expect(child.plainText).toBe("Caf? -> first")
    await out.renderOnce()
    await child.highlightingDone
    expect(child.plainText).toBe("Caf? -> first")

    markdown.content = "**Next** → `second`"
    markdown.streaming = false
    expect(child.content).toBe("**Next** → `second`")
    expect(child.plainText).toBe("Next -> second")
    await out.renderOnce()
    await child.highlightingDone
    expect(child.plainText).toBe("Next -> second")

    // A direct content assignment has no newly parsed preview to reuse.
    child.content = "Changed plaintext → café"
    expect(child.content).toBe("Changed plaintext → café")
    expect(child.plainText).toBe("Changed plaintext -> caf?")
    await out.renderOnce()
    await child.highlightingDone
    expect(child.plainText).toBe("Changed plaintext -> caf?")
    expect(child.isHighlighting).toBe(false)
  } finally {
    out.renderer.destroy()
    await out.renderer.closed
    await client.destroy()
    syntax.destroy()
  }
})

test("mono keeps fenced code ASCII after changed content and rejected highlighting", async () => {
  const out = await createTestRenderer({ width: 80, height: 12, consoleMode: "disabled" })
  const client = new MockTreeSitterClient({ autoResolveTimeout: 0 })
  client.highlightOnce = async () => {
    throw new Error("parser unavailable")
  }
  const syntax = SyntaxStyle.fromStyles({ default: { fg: "#ffffff" } }, out.renderer.nativeScene)
  try {
    const markdown = new MarkdownRenderable(out.renderer, {
      content: "```ts\nCafé → first\n```",
      syntaxStyle: syntax,
      treeSitterClient: client,
    })
    monoMarkdownRenderable(markdown)
    out.renderer.root.add(markdown)
    const child = markdown.getChildren()[0]
    if (!(child instanceof CodeRenderable)) throw new Error("Expected fenced Code child")
    expect(child.plainText).toBe("Caf? -> first")
    child.content = "Next → café"
    await out.renderOnce()
    await child.highlightingDone
    expect(child.content).toBe("Next -> caf?")
    expect(child.plainText).toBe("Next -> caf?")
  } finally {
    out.renderer.destroy()
    await out.renderer.closed
    await client.destroy()
    syntax.destroy()
  }
})
