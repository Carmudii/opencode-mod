import { expect, test } from "bun:test"
import { CodeRenderable, MarkdownRenderable, SyntaxStyle, TextRenderable, type Renderable } from "@opentui/core"
import { createTestRenderer, setRendererCapabilities } from "@opentui/core/testing"

const url = "https://example.com/docs?mode=tui#guide"
const paragraphs = "\n\nSecond paragraph.\n\nThird paragraph.\n\nFourth paragraph."

async function finish(node: Renderable): Promise<void> {
  if (node instanceof CodeRenderable) await node.highlightingDone
  await Promise.all(node.getChildren().map(finish))
}

async function fixture(content: string, custom = false) {
  const output = await createTestRenderer({ width: 100, height: 30, remote: true })
  output.renderer.pause()
  setRendererCapabilities(output.renderer, { hyperlinks: true })
  const syntax = SyntaxStyle.fromStyles({ default: { fg: "#ffffff" } }, output.renderer.nativeScene)
  const markdown = new MarkdownRenderable(output.renderer, {
    content,
    syntaxStyle: syntax,
    streaming: true,
    conceal: true,
    internalBlockMode: custom ? "coalesced" : "top-level",
    renderNode: custom
      ? (token) => (token.type === "paragraph" ? new TextRenderable(output.renderer, { content: "CUSTOM" }) : undefined)
      : undefined,
  })
  output.renderer.root.add(markdown)
  return {
    ...output,
    markdown,
    async settle() {
      await output.renderOnce()
      await finish(markdown)
      await output.renderOnce()
    },
    link(label: string) {
      const rows = output.captureCharFrame().split("\n")
      const y = rows.findIndex((row) => row.includes(label))
      expect(y).toBeGreaterThanOrEqual(0)
      return output.renderer.getLinkAt(rows[y]!.indexOf(label), y)
    },
    async [Symbol.asyncDispose]() {
      await output.dispose()
      syntax.destroy()
    },
  }
}

test.each(["[Docs][guide]", "[guide][]", "[guide]"])(
  "late reference definition resolves earlier %s while streaming and after completion",
  async (reference) => {
    const initial = `See ${reference}.${paragraphs}`
    await using output = await fixture(initial)
    await output.settle()
    expect(output.captureCharFrame()).toContain(reference)
    const content = `${initial}\n\n[guide]: ${url}\n`
    output.markdown.content = content
    await output.settle()
    expect(output.captureCharFrame()).not.toContain(reference)
    expect(output.link(reference.includes("Docs") ? "Docs" : "guide")).toBe(url)
    expect(output.captureCharFrame()).not.toContain("[guide]:")
    output.markdown.streaming = false
    await output.settle()
    expect(output.link(reference.includes("Docs") ? "Docs" : "guide")).toBe(url)
    expect(output.markdown.content).toBe(content)
  },
)

test("new reference uses an earlier definition across stable blocks", async () => {
  const initial = `[guide]: ${url}\n\nOpening.${paragraphs}`
  await using output = await fixture(initial)
  await output.settle()
  output.markdown.content = `${initial}\n\nSee [Docs][guide].`
  await output.settle()
  expect(output.link("Docs")).toBe(url)
  expect(output.captureCharFrame()).not.toContain("[Docs]")
  expect(output.captureCharFrame()).not.toContain("[guide]:")
})

test("late definitions refresh list and table links whose source is unchanged", async () => {
  const initial = `- [ListDocs][guide]\n\n| Resource |\n| --- |\n| [TableDocs][guide] |${paragraphs}`
  await using output = await fixture(initial)
  await output.settle()
  output.markdown.content = `${initial}\n\n[guide]: ${url}\n`
  await output.settle()
  expect(output.link("ListDocs")).toBe(url)
  expect(output.link("TableDocs")).toBe(url)
})

test("changing or removing a definition invalidates resolved links", async () => {
  const initial = `See [Docs][guide].${paragraphs}`
  await using output = await fixture(`${initial}\n\n[guide]: ${url}\n`)
  await output.settle()
  expect(output.link("Docs")).toBe(url)
  output.markdown.content = `${initial}\n\n[guide]: https://example.com/revised\n`
  await output.settle()
  expect(output.link("Docs")).toBe("https://example.com/revised")
  output.markdown.content = initial
  await output.settle()
  expect(output.captureCharFrame()).toContain("[Docs][guide]")
  expect(output.link("Docs")).toBeNull()
})

test("definitions remain visible in source mode and hidden in rendered mode", async () => {
  const content = `[guide]: ${url}\n`
  await using output = await fixture(content)
  await output.settle()
  expect(output.captureCharFrame().trim()).toBe("")
  output.markdown.conceal = false
  await output.settle()
  expect(output.captureCharFrame()).toContain(content.trim())
  output.markdown.conceal = true
  await output.settle()
  expect(output.captureCharFrame().trim()).toBe("")
  expect(output.markdown.content).toBe(content)
})

test("a definition-shaped line in a code fence does not resolve a reference", async () => {
  const initial = `See [Docs][guide].${paragraphs}`
  await using output = await fixture(initial)
  await output.settle()
  output.markdown.content = `${initial}\n\n\`\`\`text\n[guide]: ${url}\n\`\`\``
  await output.settle()
  expect(output.captureCharFrame()).toContain("[Docs][guide]")
  expect(output.link("Docs")).toBeNull()
})

test("late reference updates preserve plugin-owned coalesced blocks", async () => {
  const initial = `See [Docs][guide].${paragraphs}`
  await using output = await fixture(initial, true)
  await output.settle()
  expect(output.captureCharFrame().trim().startsWith("CUSTOM")).toBe(true)
  output.markdown.content = `${initial}\n\n[guide]: ${url}\n`
  await output.settle()
  expect(output.captureCharFrame().trim().startsWith("CUSTOM")).toBe(true)
  expect(output.markdown.getChildren()[0]).toBeInstanceOf(TextRenderable)
})
