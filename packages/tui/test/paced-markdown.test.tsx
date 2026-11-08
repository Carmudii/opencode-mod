import { expect, spyOn, test } from "bun:test"
import { CodeRenderable, MarkdownRenderable, ScrollBoxRenderable, SyntaxStyle } from "@opentui/core"
import { ManualClock, MockTreeSitterClient } from "@opentui/core/testing"
import { testRender, useRenderer } from "@opentui/solid"
import { batch, createSignal, onCleanup, Show } from "solid-js"
import { createPacedText } from "../src/util/paced-text"

async function fixture(initial = "", enabled = true, delayed = false) {
  const clock = new ManualClock()
  const client = delayed ? new MockTreeSitterClient() : new MockTreeSitterClient({ autoResolveTimeout: 0 })
  const [content, setContent] = createSignal(initial)
  const [live, setLive] = createSignal(true)
  const [animations, setAnimations] = createSignal(enabled)
  const [mounted, setMounted] = createSignal(true)
  let markdown: MarkdownRenderable
  let scroll: ScrollBoxRenderable
  function Fixture() {
    const renderer = useRenderer()
    const syntax = SyntaxStyle.fromStyles({ default: { fg: "#ffffff" } }, renderer.nativeScene)
    onCleanup(() => syntax.destroy())
    const display = createPacedText({ text: content, live, enabled: animations, renderable: () => markdown })
    return (
      <scrollbox ref={(node) => (scroll = node)} height={8} stickyScroll stickyStart="bottom">
        <markdown
          ref={(node) => (markdown = node)}
          content={display.shown()}
          streaming={display.streaming()}
          syntaxStyle={syntax}
          internalBlockMode="top-level"
          treeSitterClient={client}
        />
      </scrollbox>
    )
  }
  const output = await testRender(
    () => <Show when={mounted()}><Fixture /></Show>,
    { width: 40, height: 10, clock },
  )
  output.renderer.pause()
  await output.renderOnce()
  return {
    ...output,
    content,
    client,
    setContent,
    setLive,
    setAnimations,
    setMounted,
    markdown: () => markdown!,
    scroll: () => scroll!,
    async step(ms = 16) {
      clock.setTime(clock.now() + ms)
      await output.renderOnce()
    },
    async [Symbol.asyncDispose]() {
      output.renderer.destroy()
      await output.renderer.closed
      await client.destroy()
    },
  }
}

test("a received burst reveals at most one grapheme in a renderer frame", async () => {
  await using output = await fixture()
  output.setContent("abcdefghijklmnopqrst")
  await output.step()
  expect(output.markdown().content).toBe("a")
  expect(output.captureCharFrame().trim()).toBe("a")
  expect(output.content()).toBe("abcdefghijklmnopqrst")
  await output.step(60_000)
  expect(output.markdown().content).toBe("ab")
  expect(output.renderer.liveRequestCount).toBe(1)
})

test("completion drains the visible tail without replacing its Markdown node", async () => {
  await using output = await fixture()
  const markdown = output.markdown()
  output.setContent("abcde")
  await output.step()
  output.setLive(false)
  expect(markdown.content).toBe("a")
  expect(markdown.streaming).toBe(true)
  for (const prefix of ["ab", "abc", "abcd", "abcde"]) {
    await output.step()
    expect(markdown.content).toBe(prefix)
    expect(output.markdown()).toBe(markdown)
  }
  expect(markdown.streaming).toBe(false)
  expect(output.renderer.liveRequestCount).toBe(0)
})

test("a final delta batched with completion still drains frame by frame", async () => {
  await using output = await fixture()
  batch(() => {
    output.setContent("abc")
    output.setLive(false)
  })
  expect(output.markdown().content).toBe("")
  for (const prefix of ["a", "ab", "abc"]) {
    await output.step()
    expect(output.markdown().content).toBe(prefix)
  }
  expect(output.markdown().streaming).toBe(false)
})

test("history is immediate and replacing text cancels an armed frame", async () => {
  await using output = await fixture("Existing history")
  expect(output.markdown().content).toBe("Existing history")
  expect(output.renderer.liveRequestCount).toBe(0)
  output.setContent("Existing history with a new tail")
  await output.step()
  output.setContent("Replacement")
  expect(output.markdown().content).toBe("Replacement")
  expect(output.renderer.liveRequestCount).toBe(0)
  await output.step()
  expect(output.markdown().content).toBe("Replacement")
})

test("a held Unicode tail resumes on new input and completion without polling", async () => {
  await using output = await fixture()
  output.setContent("A👩")
  await output.step()
  expect(output.markdown().content).toBe("A")
  expect(output.renderer.liveRequestCount).toBe(0)
  output.setContent("A👩\u200d💻e")
  expect(output.renderer.liveRequestCount).toBe(1)
  await output.step()
  expect(output.markdown().content).toBe("A👩\u200d💻")
  output.setContent("A👩\u200d💻e\u0301")
  expect(output.renderer.liveRequestCount).toBe(0)
  output.setLive(false)
  expect(output.renderer.liveRequestCount).toBe(1)
  await output.step()
  expect(output.markdown().content).toBe("A👩\u200d💻e\u0301")
  expect(output.renderer.liveRequestCount).toBe(0)
})

test("disabling animations publishes immediately and unmount cancels the next tick", async () => {
  await using output = await fixture("", false)
  output.setContent("Immediate")
  expect(output.markdown().content).toBe("Immediate")
  expect(output.renderer.liveRequestCount).toBe(0)
  output.setAnimations(true)
  output.setContent("Immediate pending")
  expect(output.renderer.liveRequestCount).toBe(1)
  output.setAnimations(false)
  expect(output.markdown().content).toBe("Immediate pending")
  expect(output.renderer.liveRequestCount).toBe(0)
  output.setAnimations(true)
  output.setContent("Immediate pending more")
  expect(output.renderer.liveRequestCount).toBe(1)
  output.setMounted(false)
  expect(output.renderer.liveRequestCount).toBe(0)
  await output.step(60_000)
  expect(output.renderer.root.getChildren()).toHaveLength(0)
})

test("reveal retains native bottom-follow and a scrolled-up viewport", async () => {
  await using output = await fixture(Array.from({ length: 20 }, (_, i) => `Line ${i}`).join("\n\n"))
  const scroll = output.scroll()
  expect(scroll.scrollTop).toBeGreaterThan(0)
  output.setContent(output.content() + "\n\nMore text")
  await output.step()
  await output.step()
  expect(scroll.scrollTop).toBe(scroll.scrollHeight - scroll.viewport.height)
  scroll.scrollTo(2)
  const before = scroll.scrollTop
  const anchor = output.markdown().getChildren().find((node) => node.y + node.height > scroll.viewport.y)
  expect(anchor).toBeDefined()
  if (!anchor) throw new Error("Expected a visible history block")
  const y = anchor.y
  output.setLive(false)
  for (let i = 0; i < 10; i++) {
    await output.step()
    expect(scroll.scrollTop).toBe(before)
    expect(anchor.y).toBe(y)
  }
})

test("delayed fence highlighting cannot coalesce several visible reveal steps", async () => {
  await using output = await fixture("```ts\nseed", true, true)
  const code = output.markdown().getChildren()[0]
  if (!(code instanceof CodeRenderable)) throw new Error("Expected fenced code")
  output.client.resolveAllHighlightOnce()
  await code.highlightingDone
  await output.step()
  expect(output.captureCharFrame()).toContain("seed")
  output.setContent("```ts\nseedabcdef")
  await output.step()
  expect(code.content).toBe("seeda")
  await output.step(60_000)
  await output.step()
  expect(code.content).toBe("seeda")
  output.client.resolveAllHighlightOnce()
  await code.highlightingDone
  expect(code.plainText).toBe("seeda")
  await output.step()
  expect(output.captureCharFrame().trim()).toBe("seeda")
  await output.step()
  expect(code.content).toBe("seedab")
  await output.step()
  expect(code.isHighlighting).toBe(true)
  const pending = code.highlightingDone
  output.setMounted(false)
  output.client.resolveAllHighlightOnce()
  await pending
  expect(output.renderer.liveRequestCount).toBe(0)
  expect(output.renderer.listenerCount("frame")).toBe(0)
})

test("an offscreen fence waits for scrolling without requesting frames repeatedly", async () => {
  const history = Array.from({ length: 20 }, (_, i) => `Line ${i}`).join("\n\n") + "\n\n```ts\nseed"
  await using output = await fixture(history)
  const code = output.markdown().getChildren().at(-1)
  if (!(code instanceof CodeRenderable)) throw new Error("Expected fenced code")
  await code.highlightingDone
  await output.step()
  output.scroll().scrollTo(0)
  await output.step()
  expect(code.screenY).toBeGreaterThan(output.scroll().viewport.y + output.scroll().viewport.height)
  using requests = spyOn(code, "requestRender")
  output.setContent(history + "xyz")
  await output.step()
  const count = requests.mock.calls.length
  await output.step()
  await output.step()
  expect(requests.mock.calls).toHaveLength(count)
  expect(output.renderer.liveRequestCount).toBe(0)
})
