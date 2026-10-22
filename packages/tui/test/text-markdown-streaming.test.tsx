import { afterAll, expect, mock, test } from "bun:test"
import { CodeRenderable, MarkdownRenderable, TextAttributes, type Renderable } from "@opentui/core"
import { MockTreeSitterClient } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import type { SessionMessageAssistant, SessionMessageAssistantText } from "@opencode/client"
import { ConfigProvider } from "../src/config"
import { ThemeProvider, useThemes } from "../src/context/theme"
import { usePlugin } from "../src/plugin/context"
import { createMarkdownRenderer } from "../src/plugin/markdown"
import { createTimelineAnchors } from "../src/routes/session/anchors"
import { TextPart } from "../src/routes/session/message-parts"
import { context } from "../src/routes/session/render-context"
import { emptyThemeSource } from "./fixture/fixture"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

// Avoid the service-dependent plugin host; retain the production Markdown plugin renderer.
const originalUsePlugin = usePlugin
mock.module("../src/plugin/context", () => ({
  usePlugin: () => ({ markdown: createMarkdownRenderer(() => [{ fixture: () => null }]) }),
}))
afterAll(() => {
  mock.module("../src/plugin/context", () => ({ usePlugin: originalUsePlugin }))
})

// Actual reported text, including the leading and inter-paragraph blank lines.
const exact = [
  "",
  "",
  "Kode final sudah konsisten. Ringkasan perubahan sambil nunggu build:",
  "",
  "**Pendekatan lama (yang bikin bar lari ke atas):** window di-frame manual `y = screenHeight - 90` — saat fold/unfold, `screen.bounds` dan coordinate-space window di-update UIKit tidak bersamaan, jadi frame terakhir kehitung pakai tinggi layar lama → bar nyangkut di tengah.",
  "",
  "**Pendekatan baru:**",
  "- Window sekarang **full-scene tanpa frame manual** + punya `rootViewController` → UIKit otomatis menjaga ukurannya ikut scene, persis seperti main window (fold/unfold/rotasi di-handle sistem)",
  "- `proTabBarView` di-pin `leading/trailing/bottom` + `height = 90` di dalam host → selalu nempel bottom scene",
  "- `TabBarWindowPassthroughView` override `hitTest` supaya tap di luar bar tembus ke window di bawahnya (sebelumnya aman karena window kecil; sekarang full-screen harus eksplisit)",
  "- `tabBarHeight` di `navigateToManageMenu` pakai konstanta `bottomBarHeight` (sebelumnya baca `tabBarWindow?.frame.height` yang sekarang jadi full-screen)",
  "- Helper `tabBarWindowFrame`/`layoutTabBarWindow` dihapus — tidak ada lagi frame manual",
  "- Kelas host & passthrough ditaruh di extension (`// MARK: - Tab Bar Window Host`) sesuai konvensi nested-types-must-be-in-extension",
  "",
  "Build verifikasi `StockModule` sedang jalan di background — hasilnya saya laporkan begitu selesai. Setelah itu tolong dites lagi di iPhone Duo: buka Pro tab, fold ↔ unfold beberapa kali, terus cek tap di area atas bar masih normal (bukan ketangkep window overlay).",
].join("\n")

for (const mode of ["rendered", "source"] as const) {
  for (const state of ["streaming", "completed"] as const) {
    test.each(["empty", "error", "warning", "rejection", "unconcealed"] as const)(
      `TextPart retains current ${mode} content after delayed highlighting failure (${state}): %s`,
      async (failure) => {
        const width = 100
        const [message, setMessage] = createStore<SessionMessageAssistant>({
          type: "assistant",
          id: "reasoning-fixture",
          agent: "build",
          model: { providerID: "fixture", id: "fixture" },
          time: { created: 0, ...(state === "completed" ? { completed: 1000 } : {}) },
          content: [{ type: "text", text: exact }],
        })
        const part = () => message.content[0] as SessionMessageAssistantText
        const config = createTuiResolvedConfig({
          animations: false,
          theme: { name: "opencode" },
          session: { markdown: mode },
        })
        const [markdownMode, setMarkdownMode] = createSignal<"source" | "rendered">(mode)
        let themes: ReturnType<typeof useThemes> | undefined
        function Fixture() {
          themes = useThemes()
          return <TextPart last={true} part={part()} message={message} />
        }
        const output = await testRender(
          () => (
            <TestTuiContexts>
              <ConfigProvider config={config}>
                <ThemeProvider mode="dark" source={emptyThemeSource}>
                  <context.Provider
                    value={{
                      width,
                      terminal: { width, height: 180 },
                      sessionID: "reasoning-fixture",
                      anchors: createTimelineAnchors(),
                      groupExpanded: () => true,
                      setGroupExpanded: () => {},
                      thinkingMode: () => "show",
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
          { width, height: 180, remote: true },
        )

        const client = new MockTreeSitterClient()
        client.setMockResult(
          failure === "error"
            ? { error: "fixture parser failed" }
            : failure === "warning"
              ? { warning: "fixture parser unavailable" }
              : failure === "unconcealed"
                ? { highlights: [[0, 4, "markup.strong"]] }
                : { highlights: [] },
        )
        if (failure === "rejection") {
          const highlight = client.highlightOnce.bind(client)
          client.highlightOnce = async (content, filetype) => {
            await highlight(content, filetype)
            throw new Error("fixture worker rejected")
          }
        }
        try {
          output.renderer.start()
          await output.waitForFrame((frame) => frame.includes("overlay)."))
          await finishHighlighting(output.renderer.root)
          await output.renderOnce()
          if (mode === "rendered") assertRendered()
          // A fallback must render the latest snapshot, not retain an older successful buffer.
          setMessage("content", 0, { text: exact + "\n\n**Fresh tail** `updated`" })
          if (state === "streaming") setMessage("time", "completed", 1000)
          await output.renderOnce()
          const markdown = findMarkdown(output.renderer.root)
          expect(markdown).toBeDefined()
          expect(markdown?.streaming).toBe(false)
          replaceClient(output.renderer.root)
          // Completion can leave an older highlight loop active; wait for its mock-backed rerun.
          await output.waitForFrame(() => client.isHighlighting(), { maxPasses: 20 })
          expect(client.isHighlighting()).toBe(true)
          expect(output.captureCharFrame()).toContain("Fresh tail")
          if (mode === "rendered") assertRendered()
          // Release the delayed worker responses only after the correctly formatted preview was observed.
          for (let n = 0; n < 5; n++) {
            client.resolveAllHighlightOnce()
            await Bun.sleep(1)
            await output.renderOnce()
          }
          await finishHighlighting(output.renderer.root)
          await output.renderOnce()
          expect(output.captureCharFrame()).toContain("overlay).")
          expect(output.captureCharFrame()).toContain("Fresh tail")
          expect(output.captureCharFrame()).toContain("updated")
          if (mode === "rendered") assertRendered()
          if (mode === "source") {
            expect(output.captureCharFrame()).toContain("**Pendekatan lama")
            expect(output.captureCharFrame()).toContain("**Fresh tail** `updated`")
          }
          if (mode === "rendered" && state === "completed" && failure === "empty") {
            setMarkdownMode("source")
            await settleFault()
            expect(output.captureCharFrame()).toContain("**Fresh tail** `updated`")
            setMarkdownMode("rendered")
            await settleFault()
            assertRendered()
            const foreground = () => output.captureSpans().lines.flatMap((line) => line.spans)
              .find((span) => span.text.includes("Kode final"))?.fg?.toInts()
            const previous = foreground()
            expect(themes?.setMode("light", false)).toBe(true)
            await settleFault()
            expect(themes?.mode()).toBe("light")
            assertRendered()
            expect(foreground()).not.toEqual(previous)
            setMessage("content", 0, { text: "Plain replacement content." })
            await settleFault()
            expect(output.captureCharFrame()).toContain("Plain replacement content.")
            expect(output.captureCharFrame()).not.toContain("Pendekatan")
            expect(output.captureCharFrame()).not.toContain("Fresh tail")
          }
        } finally {
          output.renderer.destroy()
          await output.renderer.closed
          await client.destroy()
        }
        async function settleFault() {
          await output.renderOnce()
          replaceClient(output.renderer.root)
          await output.waitForFrame(() => client.isHighlighting(), { maxPasses: 20 })
          for (let n = 0; n < 5; n++) {
            client.resolveAllHighlightOnce()
            await Bun.sleep(1)
            await output.renderOnce()
          }
          await finishHighlighting(output.renderer.root)
          await output.renderOnce()
        }
        function replaceClient(node: Renderable) {
          if (node instanceof CodeRenderable) {
            node.treeSitterClient = client
            // The client setter invalidates highlights but does not schedule a repaint.
            node.requestRender()
          }
          node.getChildren().forEach(replaceClient)
        }
        function assertRendered() {
          const frame = output.captureCharFrame()
          expect(frame).not.toContain("**")
          expect(frame).not.toContain("`")
          const spans = output.captureSpans().lines.flatMap((line) => line.spans)
          expect(spans.some((span) => span.text.includes("Pendekatan") && (span.attributes & TextAttributes.BOLD) !== 0)).toBe(true)
        }
      },
    )
  }
}

async function finishHighlighting(renderable: Renderable): Promise<void> {
  if (renderable instanceof CodeRenderable) await renderable.highlightingDone
  await Promise.all(renderable.getChildren().map(finishHighlighting))
}

function findMarkdown(renderable: Renderable): MarkdownRenderable | undefined {
  if (renderable instanceof MarkdownRenderable) return renderable
  return renderable.getChildren().map(findMarkdown).find(Boolean)
}
