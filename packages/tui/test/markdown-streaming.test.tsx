import { afterEach, expect, test } from "bun:test"
import { CodeRenderable, MarkdownRenderable, RGBA, SyntaxStyle, TextAttributes, type Renderable } from "@opentui/core"
import { createTestRenderer, MockTreeSitterClient } from "@opentui/core/testing"
import { testRender, useRenderer } from "@opentui/solid"
import { batch, createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import type { SessionMessageAssistant, SessionMessageAssistantReasoning } from "@opencode/client"
import { ConfigProvider } from "../src/config"
import { ThemeProvider, useTheme } from "../src/context/theme"
import type { ThinkingMode } from "../src/context/thinking"
import { createTimelineAnchors } from "../src/routes/session/anchors"
import { ReasoningPart } from "../src/routes/session/message-parts"
import { context } from "../src/routes/session/render-context"
import { generateThinkingSyntax } from "../src/routes/session/thinking-syntax"
import { emptyThemeSource } from "./fixture/fixture"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

const renderers: Awaited<ReturnType<typeof testRender>>["renderer"][] = []
const clients: MockTreeSitterClient[] = []
const styles: SyntaxStyle[] = []
const muted = RGBA.fromHex("#999999")

afterEach(async () => {
  await Promise.all(
    renderers.splice(0).map(async (renderer) => {
      renderer.destroy()
      await renderer.closed
    }),
  )
  await Promise.all(clients.splice(0).map((client) => client.destroy()))
  styles.splice(0).forEach((style) => style.destroy())
})

function createThinkingSyntax(renderer: Awaited<ReturnType<typeof testRender>>["renderer"]) {
  const syntax = SyntaxStyle.fromStyles(
    { default: { fg: "#ffffff" }, "markup.strong": { fg: "#ffffff", bold: true } },
    renderer.nativeScene,
  )
  const thinking = generateThinkingSyntax(syntax, muted, renderer.nativeScene)
  styles.push(syntax, thinking)
  return thinking
}

test.each(["completion-first", "content-first"])("applies final fence text in a Solid batch: %s", async (order) => {
  const [content, setContent] = createSignal("```text\ninitial")
  const [streaming, setStreaming] = createSignal(true)
  const output = await testRender(
    () => {
      const renderer = useRenderer()
      const syntaxStyle = SyntaxStyle.fromStyles({ default: { fg: "#ffffff" } }, renderer.nativeScene)
      renderers.push(renderer)
      styles.push(syntaxStyle)
      return (
        <markdown syntaxStyle={syntaxStyle} content={content()} streaming={streaming()} internalBlockMode="top-level" />
      )
    },
    { width: 80, height: 12, remote: true },
  )
  await output.renderOnce()

  batch(() => {
    if (order === "completion-first") setStreaming(false)
    setContent("```text\ninitial final\n```")
    if (order === "content-first") setStreaming(false)
  })
  await output.renderOnce()

  const markdown = output.renderer.root.getChildren()[0]
  expect(markdown).toBeInstanceOf(MarkdownRenderable)
  const block = markdown?.getChildren()[0]
  expect(block).toBeInstanceOf(CodeRenderable)
  if (!(block instanceof CodeRenderable)) throw new Error("Expected a code fence")
  expect(block.content).toBe("initial final")
  expect(markdown?.getChildren()).toHaveLength(1)
})

for (const width of [28, 100]) {
  test.each(["part", "message", "completed"])(
    `production ReasoningPart at width ${width}: %s completion`,
    async (completion) => {
      const [thinkingMode, setThinkingMode] = createSignal<ThinkingMode>("hide")
      const [markdownMode, setMarkdownMode] = createSignal<"source" | "rendered">("rendered")
      const [part, setPart] = createStore<SessionMessageAssistantReasoning>({
        type: "reasoning",
        text: completion === "completed" ? "**First** `code`\n\n```text\nfinal body\n```" : "**First**",
        time: { created: 0, ...(completion === "completed" ? { completed: 1000 } : {}) },
      })
      const [message, setMessage] = createStore<SessionMessageAssistant>({
        type: "assistant",
        id: "reasoning-fixture",
        agent: "build",
        model: { providerID: "fixture", id: "fixture" },
        time: { created: 0 },
        content: [part],
      })
      const config = createTuiResolvedConfig({ animations: false, theme: { name: "opencode", mode: "dark" } })
      let foreground: RGBA | undefined
      function Fixture() {
        foreground = useTheme().text.muted
        return <ReasoningPart last={true} part={part} message={message} />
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
                    sessionID: "reasoning-fixture",
                    anchors: createTimelineAnchors(),
                    groupExpanded: () => false,
                    setGroupExpanded: () => {},
                    thinkingMode,
                    markdownMode,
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
        { width, height: 24, remote: true },
      )
      renderers.push(output.renderer)
      output.renderer.start()
      await output.waitForFrame((frame) => frame.includes(completion === "completed" ? "Thought" : "Thinking"))
      expect(findMarkdown(output.renderer.root)).toBeUndefined()
      setThinkingMode("show")
      await output.renderOnce()
      const markdown = findMarkdown(output.renderer.root)
      if (!markdown) throw new Error("ReasoningPart did not mount native Markdown")
      expect(markdown.streaming).toBe(completion !== "completed")
      expect(markdown.fg?.toInts()).toEqual(foreground?.toInts())

      if (completion !== "completed") {
        for (const text of [
          "**First** `code`",
          "**First** `code`\n\n```text\nfinal",
          "**First** `code`\n\n```text\nfinal body\n```",
        ]) {
          setPart("text", text)
          await output.renderOnce()
          expect(output.captureCharFrame()).toContain("First code")
          expect(output.captureCharFrame()).not.toContain("**")
          expect(output.captureCharFrame()).not.toContain("`")
        }
        if (completion === "part") setPart("time", { created: 0, completed: 1000 })
        if (completion === "message") setMessage("time", "completed", 1000)
      }
      await output.renderOnce()
      expect(markdown.streaming).toBe(false)
      await finishHighlighting(markdown)
      await output.renderOnce()
      expect(output.captureCharFrame()).toContain("Thought")
      expect(output.captureCharFrame()).toContain("final body")
      expect(output.captureCharFrame()).not.toContain("**")
      expect(output.captureCharFrame()).not.toContain("`")
      const span = output
        .captureSpans()
        .lines.flatMap((line) => line.spans)
        .find((span) => span.text.includes("First"))
      expect((span?.attributes ?? 0) & TextAttributes.BOLD).toBeTruthy()
      expect(span?.fg?.toInts()).toEqual(foreground?.toInts())

      setMarkdownMode("source")
      await output.renderOnce()
      await finishHighlighting(markdown)
      await output.renderOnce()
      expect(output.captureCharFrame()).toContain("**First** `code`")
      setMarkdownMode("rendered")
      await output.renderOnce()
      await finishHighlighting(markdown)
      await output.renderOnce()
      expect(output.captureCharFrame()).not.toContain("**")

      setThinkingMode("hide")
      await output.renderOnce()
      expect(findMarkdown(output.renderer.root)).toBeUndefined()
      const header = output
        .captureCharFrame()
        .split("\n")
        .findIndex((line) => line.includes("Thought"))
      await output.mockMouse.click(5, header)
      await output.renderOnce()
      const expanded = findMarkdown(output.renderer.root)
      if (!expanded) throw new Error("Clicking the reasoning header did not expand Markdown")
      await finishHighlighting(expanded)
      await output.renderOnce()
      expect(output.captureCharFrame()).toContain("final body")
      await output.mockMouse.click(5, header)
      await output.renderOnce()
      expect(findMarkdown(output.renderer.root)).toBeUndefined()
    },
  )

  test.each([true, false])(
    `thinking previews update before highlighting at width ${width}, conceal=%s`,
    async (conceal) => {
      const client = new MockTreeSitterClient()
      clients.push(client)
      const output = await createTestRenderer({ width, height: 16, remote: true })
      renderers.push(output.renderer)
      const thinkingSyntax = createThinkingSyntax(output.renderer)
      // treeSitterClient is a constructor option, not a Markdown setter applied by Solid.
      const markdown = new MarkdownRenderable(output.renderer, {
        syntaxStyle: thinkingSyntax,
        treeSitterClient: client,
        content: "**First**",
        streaming: true,
        internalBlockMode: "top-level",
        conceal,
        fg: muted,
      })
      output.renderer.root.add(markdown)

      // Leave every highlight unresolved: only the synchronous Markdown preview can update the frame.
      for (const text of ["**First**", "**First** `code`", "**First** `code`\n\n**Newest**"]) {
        markdown.content = text
        await output.renderOnce()
        expect(client.isHighlighting()).toBe(true)
        const frame = output.captureCharFrame()
        expect(frame).toContain(conceal ? "First" : "**First**")
        if (text.includes("code")) expect(frame).toContain(conceal ? "code" : "`code`")
        if (text.includes("Newest")) expect(frame).toContain(conceal ? "Newest" : "**Newest**")
        if (conceal) {
          expect(frame).not.toContain("**")
          expect(frame).not.toContain("`")
        }
        const span = output
          .captureSpans()
          .lines.flatMap((line) => line.spans)
          .find((span) => span.text.includes("First"))
        expect((span?.attributes ?? 0) & TextAttributes.BOLD).toBeTruthy()
        expect(span?.fg?.toInts()).toEqual(muted.toInts())
      }
    },
  )

  test.each(["live", "completed"])(
    `Markdown preserves fences, tables, and formatting at width ${width}: %s`,
    async (state) => {
      const chunks = [
        " `code`\n\n```text\n",
        "initial",
        " final\n```\n\n",
        "| Key | Value |\n| --- | --- |\n",
        "| last | row |",
      ]
      const [content, setContent] = createSignal("**First**" + (state === "completed" ? chunks.join("") : ""))
      const [streaming, setStreaming] = createSignal(state === "live")
      const output = await testRender(
        () => {
          const thinkingSyntax = createThinkingSyntax(useRenderer())
          return (
            <markdown
              syntaxStyle={thinkingSyntax}
              content={content()}
              streaming={streaming()}
              internalBlockMode="top-level"
              tableOptions={{ style: "grid", cellPaddingX: 1 }}
              conceal={true}
              fg={muted}
            />
          )
        },
        { width, height: 24, remote: true },
      )
      renderers.push(output.renderer)
      if (state === "live") {
        for (const chunk of chunks) {
          setContent((text) => text + chunk)
          await output.renderOnce()
        }
      }
      setStreaming(false)
      await output.renderOnce()
      const markdown = output.renderer.root.getChildren()[0]
      if (!(markdown instanceof MarkdownRenderable)) throw new Error("Expected Markdown")
      expect(markdown.streaming).toBe(false)
      await finishHighlighting(markdown)
      await output.renderOnce()

      const frame = output.captureCharFrame()
      expect(frame).toContain("First")
      expect(frame).toContain("code")
      expect(frame).toContain("initial final")
      expect(frame).toContain("last")
      expect(frame).toContain("row")
      expect(frame).not.toContain("**")
      expect(frame).not.toContain("`")
      expect(frame).not.toContain("| --- |")

      // Switching to source and back must still work after completion without changing the content.
      markdown.conceal = false
      await output.renderOnce()
      await finishHighlighting(markdown)
      await output.renderOnce()
      expect(output.captureCharFrame()).toContain("**First** `code`")
      markdown.conceal = true
      await output.renderOnce()
      await finishHighlighting(markdown)
      await output.renderOnce()
      expect(output.captureCharFrame()).not.toContain("**")
      expect(output.captureCharFrame()).not.toContain("`")
    },
  )
}

async function finishHighlighting(renderable: Renderable): Promise<void> {
  if (renderable instanceof CodeRenderable) await renderable.highlightingDone
  await Promise.all(renderable.getChildren().map(finishHighlighting))
}

function findMarkdown(renderable: Renderable): MarkdownRenderable | undefined {
  if (renderable instanceof MarkdownRenderable) return renderable
  return renderable.getChildren().map(findMarkdown).find(Boolean)
}
