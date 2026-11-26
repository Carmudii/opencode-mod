import { expect, spyOn, test } from "bun:test"
import {
  CodeRenderable,
  MarkdownRenderable,
  SyntaxStyle,
  TextAttributes,
  TextBuffer,
  TextTableRenderable,
  type MarkdownOptions,
  type Renderable,
} from "@opentui/core"
import { ManualClock, MockTreeSitterClient, setRendererCapabilities, TestRecorder } from "@opentui/core/testing"
import { testRender, useRenderer } from "@opentui/solid"
import { batch, createSignal, onCleanup, Show } from "solid-js"
import { createPacedText } from "../src/util/paced-text"
import { createPacedMarkdown } from "../src/util/paced-markdown"

async function fixture(
  parts = 1,
  initial: string[] = [],
  delayed = false,
  realtime = false,
  formatted = false,
  baseline?: string[],
) {
  const clock = new ManualClock()
  const client = delayed ? new MockTreeSitterClient() : new MockTreeSitterClient({ autoResolveTimeout: 0 })
  const signals = Array.from({ length: parts }, (_, index) => createSignal(initial[index] ?? ""))
  const mounted = Array.from({ length: parts }, () => createSignal(true))
  const [enabled, setEnabled] = createSignal(true)
  const [live, setLive] = createSignal(true)
  const [conceal, setConceal] = createSignal(true)
  const [alternateTheme, setAlternateTheme] = createSignal(false)
  const [renderNode, setRenderNode] = createSignal<MarkdownOptions["renderNode"]>()
  const nodes: MarkdownRenderable[] = []
  function Part(props: { index: number }) {
    const renderer = useRenderer()
    const syntax = SyntaxStyle.fromStyles(
      { default: { fg: "#ffffff" }, "markup.strong": { bold: true } },
      renderer.nativeScene,
    )
    const alternateSyntax = SyntaxStyle.fromStyles(
      { default: { fg: "#ff0000" }, "markup.strong": { bold: true } },
      renderer.nativeScene,
    )
    onCleanup(() => {
      syntax.destroy()
      alternateSyntax.destroy()
    })
    const input = {
      initial: baseline?.[props.index],
      text: signals[props.index]![0],
      live,
      enabled,
      renderable: () => nodes[props.index],
      renderOptions: () => [conceal(), renderNode(), alternateTheme()],
    }
    const projected = formatted ? createPacedMarkdown(input) : undefined
    const display = projected ?? createPacedText(input)
    return (
      <markdown
        ref={(node) => {
          nodes[props.index] = node
          projected?.ref(node)
        }}
        content={display.shown()}
        conceal={conceal()}
        renderNode={renderNode()}
        streaming={display.streaming()}
        syntaxStyle={alternateTheme() ? alternateSyntax : syntax}
        internalBlockMode="top-level"
        treeSitterClient={client}
      />
    )
  }
  const output = await testRender(
    () => (
      <box>
        {signals.map((_, index) => (
          <Show when={mounted[index]![0]()}>
            <Part index={index} />
          </Show>
        ))}
      </box>
    ),
    {
      width: 100,
      height: 30,
      clock: realtime ? undefined : clock,
      targetFps: 120,
      maxFps: 120,
    },
  )
  output.renderer.pause()
  await output.renderOnce()
  const recorder = new TestRecorder(output.renderer)
  recorder.rec()
  return {
    ...output,
    recorder,
    client,
    signals,
    mounted,
    nodes,
    setLive,
    setEnabled,
    setConceal,
    setAlternateTheme,
    setRenderNode,
    async step(ms = 16) {
      clock.advance(ms)
      await output.renderOnce()
    },
    async [Symbol.asyncDispose]() {
      recorder.stop()
      output.renderer.destroy()
      await output.renderer.closed
      await client.destroy()
    },
  }
}

test.each([false, true])(
  "large live backlogs advance one visible character per native frame (formatted=%s)",
  async (formatted) => {
    await using output = await fixture(1, [], false, false, formatted)
    const target = "abcdefghijklmnopqrstuvwxyz".repeat(500)
    output.signals[0]![1](target)
    for (let i = 0; i < 120; i++) await output.step(i === 60 ? 60_000 : 16)
    const counts = output.recorder.recordedFrames.map((entry) => entry.frame.replace(/\s/g, "").length)
    expect(counts).toEqual(Array.from({ length: 120 }, (_, i) => i + 1))
    expect(output.signals[0]![0]()).toBe(target)
  },
)

test.each([false, true])(
  "a running 120 FPS renderer does not merge reveal frames (formatted=%s)",
  async (formatted) => {
    await using output = await fixture(1, [], false, true, formatted)
    output.signals[0]![1]("abcdefghijklmnopqrstuvwxyz".repeat(100))
    output.renderer.start()
    await output.waitFor(() => (output.recorder.recordedFrames.at(-1)?.frame.replace(/\s/g, "").length ?? 0) >= 120, {
      maxPasses: 150,
    })
    output.renderer.pause()
    await output.waitFor(() => !output.renderer.getSchedulerState().isRendering)
    const counts = output.recorder.recordedFrames.map((entry) => entry.frame.replace(/\s/g, "").length)
    expect(counts.at(-1)).toBeGreaterThanOrEqual(120)
    expect(counts.every((count, i) => count - (counts[i - 1] ?? 0) <= 1)).toBe(true)
  },
)

test("simultaneous live parts share one visible character per native frame", async () => {
  await using output = await fixture(2)
  batch(() => {
    output.signals[0]![1]("abcdefghij")
    output.signals[1]![1]("klmnopqrst")
    output.setLive(false)
  })
  for (let i = 0; i < 20; i++) await output.step()
  const counts = output.recorder.recordedFrames.map((entry) => entry.frame.replace(/\s/g, "").length)
  expect(counts).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
  expect(output.nodes.map((node) => node.content)).toEqual(["abcdefghij", "klmnopqrst"])
  expect(output.recorder.recordedFrames[9]!.frame.trim()).toBe("abcdefghij")
  expect(output.renderer.liveRequestCount).toBe(0)
})

test("held live tails retain their order without scheduling idle frames", async () => {
  await using output = await fixture(2)
  batch(() => {
    output.signals[0]![1]("a")
    output.signals[1]![1]("b")
  })
  expect(output.renderer.liveRequestCount).toBe(0)
  output.setLive(false)
  await output.step()
  expect(output.captureCharFrame().trim()).toBe("a")
  await output.step()
  expect(output.captureCharFrame().replace(/\s/g, "")).toBe("ab")
  expect(output.renderer.liveRequestCount).toBe(0)
})

test("disposing the first queued part releases the next and replacement does not revive its attempt", async () => {
  await using output = await fixture(2)
  batch(() => {
    output.signals[0]![1]("abcdefghij")
    output.signals[1]![1]("klmnopqrst")
  })
  await output.step()
  expect(output.captureCharFrame().trim()).toBe("a")
  output.mounted[0]![1](false)
  await output.step()
  expect(output.captureCharFrame().trim()).toBe("k")
  output.signals[1]![1]("replacement")
  await output.step()
  expect(output.captureCharFrame().trim()).toBe("replacement")
  output.signals[1]![1]("replacementXYZ")
  await output.step()
  expect(output.captureCharFrame().trim()).toBe("replacementX")
  output.setEnabled(false)
  await output.step()
  expect(output.captureCharFrame().trim()).toBe("replacementXYZ")
  expect(output.renderer.liveRequestCount).toBe(0)
  // The recorder is the only remaining frame listener.
  expect(output.renderer.listenerCount("frame")).toBe(1)
})

test("a delayed fence and its final character acknowledge paint before the next part", async () => {
  await using output = await fixture(2, ["```ts\nseed"], true)
  const code = output.nodes[0]!.getChildren()[0]
  if (!(code instanceof CodeRenderable)) throw new Error("Expected fenced code")
  output.client.resolveAllHighlightOnce()
  await code.highlightingDone
  await output.step()
  output.recorder.clear()
  batch(() => {
    output.signals[0]![1]("```ts\nseedab")
    output.signals[1]![1]("xy")
    output.setLive(false)
  })
  for (let i = 0; i < 12; i++) {
    if (i % 3 === 2) {
      output.client.resolveAllHighlightOnce()
      await code.highlightingDone
    }
    await output.step()
  }
  const counts = output.recorder.recordedFrames.map((entry) => entry.frame.replace(/\s/g, "").length - 4)
  expect(counts.every((count, i) => count - (counts[i - 1] ?? 0) <= 1)).toBe(true)
  expect([...new Set(counts)]).toEqual([0, 1, 2, 3, 4])
  expect(output.captureCharFrame().replace(/\s/g, "")).toBe("seedabxy")
  expect(output.renderer.liveRequestCount).toBe(0)
})

test("an offscreen highlight parks without starving another visible part or polling", async () => {
  await using output = await fixture(2, ["```ts\nseed"], true)
  const code = output.nodes[0]!.getChildren()[0]
  if (!(code instanceof CodeRenderable)) throw new Error("Expected fenced code")
  output.client.resolveAllHighlightOnce()
  await code.highlightingDone
  await output.step()
  code.visible = false
  batch(() => {
    output.signals[0]![1]("```ts\nseedab")
    output.signals[1]![1]("xyz")
  })
  for (let i = 0; i < 4; i++) await output.step()
  expect(output.nodes[1]!.content).toBe("xy")
  expect(output.captureCharFrame().trim()).toBe("xy")
  expect(code.content).toBe("seeda")
  expect(output.renderer.liveRequestCount).toBe(0)
  await output.step(60_000)
  expect(code.content).toBe("seeda")
  expect(output.renderer.liveRequestCount).toBe(0)
})

test("a received Markdown burst does not flash its concealed delimiters", async () => {
  await using output = await fixture(1, [], false, false, true)
  batch(() => {
    output.signals[0]![1]("**abcdefghij**")
    output.setLive(false)
  })
  for (let i = 0; i < 14; i++) await output.step()
  const frames = output.recorder.recordedFrames.map((entry) => entry.frame.trim())
  expect(frames.every((frame) => !frame.includes("*"))).toBe(true)
  expect(frames.slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, i) => "abcdefghij".slice(0, i + 1)))
  expect(output.nodes[0]!.content).toBe("**abcdefghij**")
  expect(output.captureSpans().lines[0]!.spans.find((span) => span.text.startsWith("abcdefghij"))?.attributes).toBe(
    TextAttributes.BOLD,
  )
})

for (const { name, source, expected } of [
  { name: "fallback link URL", source: "[link](https://example.com)", expected: "link(https://example.com)" },
  { name: "ordered list markers", source: "9. **Alpha**\n10. Beta", expected: "9.Alpha10.Beta" },
  { name: "entity and inline code", source: "A &amp; `code`", expected: "A&code" },
  { name: "language fence", source: "```ts\nconst a = 1\n```", expected: "consta=1" },
  { name: "table cells", source: "| A | B |\n| - | - |\n| x | y |", expected: "ABxy" },
])
  test(`rendered ${name} keeps every native text increment within one character`, async () => {
    await using output = await fixture(1, [], false, false, true)
    batch(() => {
      output.signals[0]![1](source)
      output.setLive(false)
    })
    for (let i = 0; i < source.length * 3; i++) {
      await output.step()
      await Promise.all(
        codes(output.nodes[0]!)
          .filter((code) => code.isHighlighting)
          .map((code) => code.highlightingDone),
      )
    }
    const frames = output.recorder.recordedFrames.map((entry) => entry.frame.replace(/[\s┌┐└┘├┤┬┴┼─│]/g, ""))
    const counts = frames.map((frame) => frame.length)
    expect(frames.at(-1)).toBe(expected)
    expect(frames.every((frame) => expected.startsWith(frame))).toBe(true)
    expect(counts.every((count, i) => count - (counts[i - 1] ?? 0) <= 1)).toBe(true)
    expect(output.nodes[0]!.content).toBe(source)
    expect(output.renderer.liveRequestCount).toBe(0)
  })

function codes(node: Renderable): CodeRenderable[] {
  return [...(node instanceof CodeRenderable ? [node] : []), ...node.getChildren().flatMap(codes)]
}

test.each([30, 200])("unchanged table cells do no work during suffix reveal (%s rows)", async (rows) => {
  const source = [
    "| Header | Value |",
    "| - | - |",
    ...Array.from({ length: rows }, (_, i) => `| row${i} | value |`),
  ].join("\n")
  await using output = await fixture(1, [source], true, false, true)
  output.signals[0]![1](source + "\n\n" + "x".repeat(40))
  await output.step()
  output.client.resolveAllHighlightOnce()
  await Promise.all(codes(output.nodes[0]!).map((code) => code.highlightingDone))
  await output.step()
  const table = output.nodes[0]!.getChildren().find((node) => node instanceof TextTableRenderable)
  if (!(table instanceof TextTableRenderable)) throw new Error("Expected table")
  const content = table.content
  const tail = codes(output.nodes[0]!)[0]!
  const shown = tail.plainText.length
  const encode = spyOn(output.renderer.nativeScene.resourceContext.renderLib, "encodeTextBufferStyledText")
  const create = spyOn(TextBuffer, "create")
  try {
    for (let i = 0; i < 32; i++) await output.step()
    expect(tail.plainText.length).toBe(shown + 32)
    expect({ encodes: encode.mock.calls.length, buffers: create.mock.calls.length }).toEqual({ encodes: 32, buffers: 0 })
    expect(table.content).toBe(content)
  } finally {
    encode.mockRestore()
    create.mockRestore()
  }
  output.mounted[0]![1](false)
  await output.step()
  expect(table.isDestroyed).toBe(true)
  expect(output.renderer.liveRequestCount).toBe(0)
  expect(output.renderer.listenerCount("capabilities")).toBe(0)
  // The recorder is the only remaining frame listener.
  expect(output.renderer.listenerCount("frame")).toBe(1)
})

test("cached table projections refresh source, styles and capabilities without stale cells", async () => {
  const source = "| Header | Value |\n| - | - |\n| Old | [Doc](https://example.com/old) |"
  await using output = await fixture(1, [source], true, false, true)
  output.renderer.emit("capabilities", setRendererCapabilities(output.renderer, { hyperlinks: true }))
  output.signals[0]![1](source + "\n\n" + "x".repeat(40))
  await output.step()
  const table = () => {
    const node = output.nodes[0]!.getChildren().find((node) => node instanceof TextTableRenderable)
    if (!(node instanceof TextTableRenderable)) throw new Error("Expected table")
    return node
  }
  const cells = () => table().content.flatMap((row) => row.flatMap((cell) => cell ?? []))
  expect(cells().find((chunk) => chunk.text === "Old")?.fg?.toInts()).toEqual([255, 255, 255, 255])
  output.setAlternateTheme(true)
  await output.step()
  expect(cells().find((chunk) => chunk.text === "Old")?.fg?.toInts()).toEqual([255, 0, 0, 255])
  output.signals[0]![1](source.replace("Old", "New").replace("/old", "/new") + "\n\n" + "x".repeat(40))
  await output.step()
  expect(cells().some((chunk) => chunk.text === "Old")).toBe(false)
  expect(cells().find((chunk) => chunk.text === "New")?.fg?.toInts()).toEqual([255, 0, 0, 255])
  expect(cells().find((chunk) => chunk.text === "Doc")?.link?.url).toBe("https://example.com/new")
  output.renderer.emit("capabilities", setRendererCapabilities(output.renderer, { hyperlinks: false }))
  await output.step()
  expect(cells().map((chunk) => chunk.text).join("")).toContain("https://example.com/new")
  expect(cells().map((chunk) => chunk.text).join("")).not.toContain("https://example.com/old")
  output.renderer.emit("capabilities", setRendererCapabilities(output.renderer, { hyperlinks: true }))
  await output.step()
  expect(cells().map((chunk) => chunk.text).join("")).not.toContain("https://")
  expect(cells().find((chunk) => chunk.text === "Doc")?.link?.url).toBe("https://example.com/new")
})

test("formatted history present before mounting stays immediate while its new suffix is paced", async () => {
  await using output = await fixture(1, ["**old**XYZ"], false, false, true, ["**old**"])
  expect(output.captureCharFrame().trim()).toMatch(/^oldX?$/)
  const before = output.captureCharFrame().trim().length
  await output.step()
  expect(output.captureCharFrame().trim().length).toBe(before + 1)
  output.setLive(false)
  for (let i = 0; i < 4; i++) await output.step()
  expect(output.captureCharFrame().trim()).toBe("oldXYZ")
})

test("rebuilding Markdown children for a plugin change retains the visible budget", async () => {
  await using output = await fixture(1, [], false, false, true)
  output.signals[0]![1]("**abcdefghij**")
  for (let i = 0; i < 3; i++) await output.step()
  expect(output.captureCharFrame().trim()).toBe("abc")
  output.setRenderNode(() => () => undefined)
  await output.step()
  expect(output.captureCharFrame().trim()).toBe("abcd")
})

test("changing theme while a table drains never exposes its pending cells", async () => {
  await using output = await fixture(1, [], false, false, true)
  const source = "| Header | Value |\n| - | - |\n| abcdefghij | klmnopqrst |"
  batch(() => {
    output.signals[0]![1](source)
    output.setLive(false)
  })
  for (let i = 0; i < 4; i++) await output.step()
  output.setAlternateTheme(true)
  for (let i = 0; i < 40; i++) await output.step()
  const frames = output.recorder.recordedFrames.map((entry) => entry.frame.replace(/[\s┌┐└┘├┤┬┴┼─│]/g, ""))
  const counts = frames.map((frame) => frame.length)
  expect(counts.slice(0, 8)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  expect(counts.every((count, i) => count - (counts[i - 1] ?? 0) <= 1)).toBe(true)
  expect(frames.at(-1)).toBe("HeaderValueabcdefghijklmnopqrst")
  expect(output.nodes[0]!.content).toBe(source)
  expect(output.renderer.liveRequestCount).toBe(0)
})

test("capability changes while a link table drains preserve formatting and the visible budget", async () => {
  await using output = await fixture(1, [], false, false, true)
  const source = "| Header |\n| - |\n| [LongLabel](https://example.com/docs) |"
  batch(() => {
    output.signals[0]![1](source)
    output.setLive(false)
  })
  for (let i = 0; i < 4; i++) await output.step()
  output.renderer.emit("capabilities", setRendererCapabilities(output.renderer, { hyperlinks: true }))
  for (let i = 0; i < 70; i++) await output.step()
  const frames = output.recorder.recordedFrames.map((entry) => entry.frame.replace(/[\s┌┐└┘├┤┬┴┼─│]/g, ""))
  expect(frames.at(-1)).toBe("HeaderLongLabel")
  expect(frames.filter((frame) => !"HeaderLongLabel".startsWith(frame))).toEqual([])
  expect(frames.every((frame, i) => frame.length - (frames[i - 1]?.length ?? 0) <= 1)).toBe(true)
  expect(output.nodes[0]!.content).toBe(source)
  expect(output.renderer.liveRequestCount).toBe(0)
})

test("source-mode changes while draining preserve a bounded visible prefix", async () => {
  await using output = await fixture(1, [], false, false, true)
  output.signals[0]![1]("**abcdefghij**")
  for (let i = 0; i < 3; i++) await output.step()
  output.setConceal(false)
  await output.step()
  expect(output.captureCharFrame().trim().length).toBeLessThanOrEqual(4)
  expect(output.captureCharFrame().trim()).not.toBe("**abcdefghij**")
  for (let i = 0; i < 15; i++) {
    await output.step()
    await Promise.all(
      codes(output.nodes[0]!)
        .filter((code) => code.isHighlighting)
        .map((code) => code.highlightingDone),
    )
  }
  const counts = output.recorder.recordedFrames.map((frame) => frame.frame.trim().length)
  expect(counts.every((count, i) => count - (counts[i - 1] ?? 0) <= 1)).toBe(true)
  output.setLive(false)
  await output.step()
  expect(output.captureCharFrame().trim()).toBe("**abcdefghij**")
})

test("genuinely unfinished Markdown can reinterpret without dumping its pending tail", async () => {
  await using output = await fixture(1, [], false, false, true)
  output.signals[0]![1]("**abcdefgh")
  for (let i = 0; i < 3; i++) await output.step()
  expect(output.captureCharFrame().trim()).toBe("**a")
  output.signals[0]![1]("**abcdefgh**")
  await output.step()
  // The reinterpreted prefix gets its own paint acknowledgement before typing resumes.
  expect(output.captureCharFrame().trim()).toBe("abc")
  await output.step()
  expect(output.captureCharFrame().trim()).toBe("abcd")
  expect(output.nodes[0]!.content).toBe("**abcdefgh**")
  output.setEnabled(false)
  await output.step()
  expect(output.captureCharFrame().trim()).toBe("abcdefgh")
  expect(output.renderer.liveRequestCount).toBe(0)
})
