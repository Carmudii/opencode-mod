import { expect, test } from "bun:test"
import { CodeRenderable, MarkdownRenderable, SyntaxStyle, type Renderable } from "@opentui/core"
import {
  createTestRenderer,
  ManualClock,
  MockTreeSitterClient,
  setRendererCapabilities,
  TestRecorder,
} from "@opentui/core/testing"
import { testRender, useRenderer } from "@opentui/solid"
import { batch, createSignal, onCleanup } from "solid-js"
import { createPacedMarkdown } from "../src/util/paced-markdown"

const href = "https://example.com/docs"
const content = `[LongLabel](${href})`

async function finish(node: Renderable): Promise<void> {
  if (node instanceof CodeRenderable) await node.highlightingDone
  await Promise.all(node.getChildren().map(finish))
}

async function completed(hyperlinks: boolean) {
  const output = await createTestRenderer({ width: 80, height: 8 })
  output.renderer.pause()
  setRendererCapabilities(output.renderer, { hyperlinks })
  const syntax = SyntaxStyle.fromStyles({ default: { fg: "#ffffff" } }, output.renderer.nativeScene)
  const node = new MarkdownRenderable(output.renderer, {
    content,
    syntaxStyle: syntax,
    streaming: false,
    internalBlockMode: "top-level",
  })
  output.renderer.root.add(node)
  return {
    ...output,
    node,
    async settle() {
      await output.renderOnce()
      await finish(node)
      await output.renderOnce()
    },
    async [Symbol.asyncDispose]() {
      await output.dispose()
      syntax.destroy()
    },
  }
}

test.each([false, true])("completed links refresh after capability changes from %s", async (hyperlinks) => {
  await using output = await completed(hyperlinks)
  await output.settle()
  expect(output.captureCharFrame().trim()).toBe(hyperlinks ? "LongLabel" : `LongLabel (${href})`)
  const children = output.node.getChildren()
  output.renderer.emit("capabilities", setRendererCapabilities(output.renderer, { hyperlinks: !hyperlinks }))
  await output.settle()
  expect(output.captureCharFrame().trim()).toBe(hyperlinks ? `LongLabel (${href})` : "LongLabel")
  expect(output.node.content).toBe(content)
  expect(output.node.getChildren()).toEqual(children)
  for (let x = 0; x < 9; x++) expect(output.renderer.getLinkAt(x, 0)).toBe(href)
})

async function paced(hyperlinks: boolean, delayed: boolean) {
  const clock = new ManualClock()
  const client = delayed ? new MockTreeSitterClient() : new MockTreeSitterClient({ autoResolveTimeout: 0 })
  const [text, setText] = createSignal("")
  const [live, setLive] = createSignal(true)
  let node: MarkdownRenderable | undefined
  function Part() {
    const renderer = useRenderer()
    setRendererCapabilities(renderer, { hyperlinks })
    const syntax = SyntaxStyle.fromStyles({ default: { fg: "#ffffff" } }, renderer.nativeScene)
    onCleanup(() => syntax.destroy())
    const display = createPacedMarkdown({ text, live, enabled: () => true })
    return (
      <markdown
        ref={(value) => {
          node = value
          display.ref(value)
        }}
        content={display.shown()}
        streaming={display.streaming()}
        syntaxStyle={syntax}
        internalBlockMode="top-level"
        treeSitterClient={client}
      />
    )
  }
  const output = await testRender(() => <Part />, { width: 80, height: 8, clock, targetFps: 120, maxFps: 120 })
  output.renderer.pause()
  await output.renderOnce()
  const recorder = new TestRecorder(output.renderer)
  recorder.rec()
  return {
    ...output,
    recorder,
    node: () => node,
    begin() {
      batch(() => {
        setText(content)
        setLive(false)
      })
    },
    async step() {
      clock.advance(16)
      await output.renderOnce()
      if (!delayed && node) await finish(node)
    },
    async [Symbol.asyncDispose]() {
      recorder.stop()
      output.renderer.destroy()
      await output.renderer.closed
      await client.destroy()
    },
  }
}

for (const hyperlinks of [false, true]) {
  test.each([false, true])(
    `capability changes from ${hyperlinks} preserve active pacing (pending highlight=%s)`,
    async (delayed) => {
      await using output = await paced(hyperlinks, delayed)
      output.begin()
      for (let i = 0; i < 4; i++) await output.step()
      const node = output.node()
      const child = node?.getChildren()[0]
      if (!(child instanceof CodeRenderable)) throw new Error("Expected Markdown code child")
      expect(output.captureCharFrame().trim()).toBe("Long")
      expect(node?.streaming).toBe(true)
      if (delayed) expect(child.isHighlighting).toBe(true)
      const projection = child.onDisplayChunks
      output.renderer.emit("capabilities", setRendererCapabilities(output.renderer, { hyperlinks: !hyperlinks }))
      const expected = hyperlinks ? `LongLabel (${href})` : "LongLabel"
      for (let i = 0; i < expected.length; i++) {
        await output.step()
        expect(output.renderer.getLinkAt(0, 0)).toBe(href)
      }
      const frames = output.recorder.recordedFrames.map((entry) => entry.frame.replace(/\s/g, ""))
      const target = expected.replace(/\s/g, "")
      expect(frames.slice(0, 4)).toEqual(["L", "Lo", "Lon", "Long"])
      expect(frames.every((frame) => target.startsWith(frame))).toBe(true)
      expect(frames.every((frame, i) => frame.length - (frames[i - 1]?.length ?? 0) <= 1)).toBe(true)
      expect(frames.at(-1)).toBe(target)
      expect(node?.content).toBe(content)
      expect(child.onDisplayChunks).toBe(projection)
    },
  )
}

test("capability refresh preserves custom highlight and chunk handlers", async () => {
  await using output = await completed(false)
  const child = output.node.getChildren()[0]
  if (!(child instanceof CodeRenderable)) throw new Error("Expected Markdown code child")
  const onHighlight: NonNullable<CodeRenderable["onHighlight"]> = (highlights) => highlights
  const onChunks: NonNullable<CodeRenderable["onChunks"]> = () => [
    { __isChunk: true, text: "custom", link: { url: href } },
  ]
  child.onHighlight = onHighlight
  child.onChunks = onChunks
  await output.settle()
  expect(output.captureCharFrame().trim()).toBe("custom")
  output.renderer.emit("capabilities", setRendererCapabilities(output.renderer, { hyperlinks: true }))
  await output.settle()
  expect(child.onHighlight).toBe(onHighlight)
  expect(child.onChunks).toBe(onChunks)
  expect(output.captureCharFrame().trim()).toBe("custom")
  expect(output.renderer.getLinkAt(0, 0)).toBe(href)
  expect(output.node.content).toBe(content)
})
