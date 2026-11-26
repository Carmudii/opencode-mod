import { expect, spyOn, test } from "bun:test"
import { CodeRenderable, StyledText, SyntaxStyle, bold, link, type CodeOptions } from "@opentui/core"
import { createTestRenderer, MockTreeSitterClient } from "@opentui/core/testing"

async function fixture(input: Pick<CodeOptions, "content" | "filetype" | "initialStyledText" | "onChunks">) {
  const output = await createTestRenderer({ width: 40, height: 8 })
  output.renderer.pause()
  const client = new MockTreeSitterClient()
  const highlight = spyOn(client, "highlightOnce")
  const syntax = SyntaxStyle.fromStyles({ default: { fg: "#ffffff" } }, output.renderer.nativeScene)
  let count = 1
  const snapshots: { content: string; text: string }[] = []
  const code = new CodeRenderable(output.renderer, {
    ...input,
    syntaxStyle: syntax,
    treeSitterClient: client,
    streaming: true,
    onDisplayChunks(chunks, context) {
      snapshots.push({ content: context.content, text: chunks.map((chunk) => chunk.text).join("") })
      let remaining = count
      return chunks.flatMap((chunk) => {
        const text = chunk.text.slice(0, Math.max(0, remaining))
        remaining -= chunk.text.length
        return text ? [{ ...chunk, text }] : []
      })
    },
  })
  output.renderer.root.add(code)
  return {
    ...output,
    client,
    code,
    highlight,
    snapshots,
    reveal(value: number) {
      count = value
      code.refreshDisplay()
    },
    async [Symbol.asyncDispose]() {
      highlight.mockRestore()
      code.destroy()
      syntax.destroy()
      await output.dispose()
      await client.destroy()
    },
  }
}

test("display projection covers the first preview and parser-error fallback without replacing canonical chunks", async () => {
  await using output = await fixture({
    content: "**abcd**",
    filetype: "markdown",
    initialStyledText: new StyledText([bold("abcd")]),
  })
  output.client.setMockResult({ error: "Parser unavailable" })
  await output.renderOnce()
  expect(output.captureCharFrame().trim()).toBe("a")
  expect(output.highlight).toHaveBeenCalledTimes(1)
  output.reveal(2)
  await output.renderOnce()
  expect(output.captureCharFrame().trim()).toBe("ab")
  expect(output.highlight).toHaveBeenCalledTimes(1)
  output.client.resolveAllHighlightOnce()
  await output.code.highlightingDone
  await output.renderOnce()
  expect(output.captureCharFrame().trim()).toBe("ab")
  expect(output.snapshots.every((value) => value.content === "**abcd**" && value.text === "abcd")).toBe(true)
  output.code.onDisplayChunks = undefined
  await output.renderOnce()
  expect(output.captureCharFrame().trim()).toBe("abcd")
  expect(output.code.content).toBe("**abcd**")
  expect(output.highlight).toHaveBeenCalledTimes(1)
})

test("plain content updates and no-language rendering retain the display limit and matching source revision", async () => {
  await using output = await fixture({ content: "abcd" })
  await output.renderOnce()
  expect(output.captureCharFrame().trim()).toBe("a")
  output.code.content = "WXYZ"
  await output.renderOnce()
  expect(output.captureCharFrame().trim()).toBe("W")
  expect(output.snapshots.at(-1)).toEqual({ content: "WXYZ", text: "WXYZ" })
  output.reveal(3)
  await output.renderOnce()
  expect(output.captureCharFrame().trim()).toBe("WXY")
  expect(output.highlight).not.toHaveBeenCalled()
})

test("successful chunk transforms stay canonical while repeated reveal frames do not restart highlighting", async () => {
  const href = "https://example.com/docs"
  const transformed = [bold("abcdef"), link(href)(" link")]
  const onChunks: NonNullable<CodeOptions["onChunks"]> = () => transformed
  await using output = await fixture({ content: "abcdef", filetype: "typescript", onChunks })
  await output.renderOnce()
  output.client.resolveAllHighlightOnce()
  await output.code.highlightingDone
  output.reveal(4)
  await output.renderOnce()
  expect(output.captureCharFrame().trim()).toBe("abcd")
  expect(output.snapshots.at(-1)).toEqual({ content: "abcdef", text: "abcdef link" })
  expect(output.code.onChunks).toBe(onChunks)
  expect(transformed).toEqual([bold("abcdef"), link(href)(" link")])
  output.reveal(7)
  await output.renderOnce()
  expect(output.highlight).toHaveBeenCalledTimes(1)
})
