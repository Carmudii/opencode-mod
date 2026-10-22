import { expect, test } from "bun:test"
import { CodeRenderable, MarkdownRenderable, TextAttributes, type Renderable, type RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { batch, createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import type { SessionMessageAssistant } from "@opencode/client"
import { ConfigProvider } from "../src/config"
import { ThemeProvider, useTheme } from "../src/context/theme"
import { createTimelineAnchors } from "../src/routes/session/anchors"
import { SessionGroupView } from "../src/routes/session/group-view"
import type { SessionGroup } from "../src/routes/session/grouping/session"
import { context } from "../src/routes/session/render-context"
import { emptyThemeSource } from "./fixture/fixture"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

// Preserve the reported content, including absent blank lines and Unicode punctuation.
const exact = [
  "Kode final sudah konsisten. Ringkasan perubahan sambil nunggu build:",
  "**Pendekatan lama (yang bikin bar lari ke atas):** window di-frame manual `y = screenHeight - 90` — saat fold/unfold, `screen.bounds` dan coordinate-space window di-update UIKit tidak bersamaan, jadi frame terakhir kehitung pakai tinggi layar lama → bar nyangkut di tengah.",
  "**Pendekatan baru:**",
  "- Window sekarang **full-scene tanpa frame manual** + punya `rootViewController` → UIKit otomatis menjaga ukurannya ikut scene, persis seperti main window (fold/unfold/rotasi di-handle sistem)",
  "- `proTabBarView` di-pin `leading/trailing/bottom` + `height = 90` di dalam host → selalu nempel bottom scene",
  "- `TabBarWindowPassthroughView` override `hitTest` supaya tap di luar bar tembus ke window di bawahnya (sebelumnya aman karena window kecil; sekarang full-screen harus eksplisit)",
  "- `tabBarHeight` di `navigateToManageMenu` pakai konstanta `bottomBarHeight` (sebelumnya baca `tabBarWindow?.frame.height` yang sekarang jadi full-screen)",
  "- Helper `tabBarWindowFrame`/`layoutTabBarWindow` dihapus — tidak ada lagi frame manual",
  "- Kelas host & passthrough ditaruh di extension (`// MARK: - Tab Bar Window Host`) sesuai konvensi nested-types-must-be-in-extension",
  "Build verifikasi `StockModule` sedang jalan di background — hasilnya saya laporkan begitu selesai. Setelah itu tolong dites lagi di iPhone Duo: buka Pro tab, fold ↔ unfold beberapa kali, terus cek tap di area atas bar masih normal (bukan ketangkep window overlay).",
].join("\n")

for (const width of [28, 100]) {
  for (const mode of ["default", "rendered", "source"] as const) {
    test.each(width === 100 && mode === "default" ? ["live", "character", "completed"] : ["live", "completed"])(`grouped reasoning exact Markdown width=${width} mode=${mode}: %s`, async (state) => {
      const [message, setMessage] = createStore<SessionMessageAssistant>({
        type: "assistant", id: "reasoning-fixture", agent: "build",
        model: { providerID: "fixture", id: "fixture" },
        time: { created: 0, ...(state === "completed" ? { completed: 1000 } : {}) },
        content: [{ type: "reasoning", text: state === "completed" ? exact : exact.split("\n")[0], time: { created: 0 } }],
      })
      const [row, setRow] = createStore<SessionGroup>({
        type: "group", kind: "reasoning", size: 1, completed: state === "completed",
        children: [{type: "entry", size: 1, entry: {type: "part", ref: {messageID: message.id, partID: "reasoning:0"}}}],
      })
      const config = createTuiResolvedConfig({ animations: false, theme: { name: "opencode", mode: "dark" }, ...(mode === "default" ? {} : { session: { markdown: mode } }) })
      const [markdownMode, setMarkdownMode] = createSignal(config.session?.markdown ?? "rendered")
      let foreground: RGBA | undefined
      function Fixture() {
        foreground = useTheme().text.muted
        return <SessionGroupView row={row} message={() => message} entry={() => <text>UNEXPECTED_NORMAL_ENTRY</text>} images={() => null} />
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
                    thinkingMode: () => "hide",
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

      try {
        output.renderer.start()
        await output.waitForFrame((frame) => frame.includes("Kode final"))
        if (state === "character") {
          for (let n = 1; n <= exact.length; n++) {
            setMessage("content", 0, { text: exact.slice(0, n) })
            await output.renderOnce()
          }
        }
        if (state === "live") {
          const lines = exact.split("\n")
          for (let n = 2; n <= lines.length; n++) {
            setMessage("content", 0, { text: lines.slice(0, n).join("\n") })
            await output.renderOnce()
            const latest = lines[n - 1].replace(/[`*\s]/g, "").slice(-16)
            expect(output.captureCharFrame().replace(/[\s┃│]/g, "")).toContain(latest)
            // Settled delimiters must be concealed immediately, without waiting for a parser worker.
            if (mode !== "source") {
              expect(output.captureCharFrame()).not.toContain("**")
              expect(output.captureCharFrame()).not.toContain("`")
            }
          }
        }
        await output.renderOnce()
        await finishHighlighting(output.renderer.root)
        await output.renderOnce()
        assertFrame()
        if (state !== "completed") {
          batch(() => {
            setMessage("time", "completed", 1000)
            setRow("completed", true)
          })
          await output.renderOnce()
          await finishHighlighting(output.renderer.root)
          await output.renderOnce()
          assertFrame()
        }
        const markdown = findMarkdown(output.renderer.root)
        expect(markdown).toBeDefined()
        expect(markdown?.streaming).toBe(false)
        for (const next of ["source", "rendered"] as const) {
          setMarkdownMode(next)
          await output.renderOnce()
          await finishHighlighting(output.renderer.root)
          await output.renderOnce()
          assertFrame()
        }
      } finally {
        output.renderer.destroy()
        await output.renderer.closed
      }
      function assertFrame() {
        const frame = output.captureCharFrame()
        expect(frame).not.toContain("UNEXPECTED_NORMAL_ENTRY")
        expect(frame).toContain("Kode final")
        expect(frame).toContain("overlay).")
        if (markdownMode() === "source") {
          expect(frame).toContain("**Pendekatan")
          expect(frame).toContain("`screen.bounds`")
          return
        }
        expect(frame).not.toContain("**")
        expect(frame).not.toContain("`")
        const spans = output.captureSpans().lines.flatMap((line) => line.spans)
        expect(spans.some((span) => span.text.includes("Pendekatan") && (span.attributes & TextAttributes.BOLD) !== 0)).toBe(true)
        expect(spans.find((span) => span.text.includes("Pendekatan"))?.fg?.toInts()).toEqual(foreground?.toInts())
      }
    })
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
