/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { ConfigProvider } from "../../src/config"
import { EMPTY_SESSION_TAB_STATUS, SessionTabs, type SessionTabsController } from "../../src/component/session-tabs"
import { ThemeProvider, useTheme } from "../../src/context/theme"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

for (const mode of ["dark", "light"] as const) {
  test(`horizontal tabs paint a continuous raised strip with distinct states in ${mode} mode`, async () => {
    await using tmp = await tmpdir()
    const [active, setActive] = createSignal("first")
    const [items, setItems] = createSignal([
      { sessionID: "first", title: "First" },
      { sessionID: "second", title: "Second" },
    ])
    const controller = {
      tabs: items,
      current: active,
      select: setActive,
      close() {},
      move() {},
      add() {},
      status: () => EMPTY_SESSION_TAB_STATUS,
    } satisfies SessionTabsController
    let theme!: ReturnType<typeof useTheme>
    function Scene() {
      theme = useTheme()
      return (
        <box width="100%" height="100%" flexDirection="column" backgroundColor={theme.background.base}>
          <SessionTabs controller={controller} orientation="horizontal" animations={false} />
          <box flexGrow={1} backgroundColor={theme.background.base}>
            <text>transcript</text>
          </box>
        </box>
      )
    }
    const app = await testRender(
      () => (
        <TestTuiContexts paths={{ home: tmp.path, state: tmp.path }}>
          <ConfigProvider config={createTuiResolvedConfig({ tabs: { mode: "on" } })}>
            <ThemeProvider mode={mode} source={emptyThemeSource}>
              <Scene />
            </ThemeProvider>
          </ConfigProvider>
        </TestTuiContexts>
      ),
      { width: 100, height: 4 },
    )
    const backgrounds = (row: number) =>
      app.captureSpans().lines[row].spans.flatMap((span) => Array.from({ length: span.width }, () => span.bg.toInts()))

    try {
      app.renderer.start()
      await app.waitForFrame(
        (frame) => frame.includes("First") && frame.includes("Second") && frame.includes("transcript"),
      )
      const raised = theme.background.raised.base.toInts()
      const selected = theme.decrease(theme.background.raised.base).toInts()
      const transcript = theme.background.base.toInts()
      expect(raised).not.toEqual(transcript)
      expect(selected).not.toEqual(raised)
      expect(selected).not.toEqual(transcript)

      for (const width of [100, 46, 140]) {
        app.resize(width, 4)
        await app.waitForVisualIdle()
        const rows = app.captureCharFrame().split("\n")
        const strip = backgrounds(0)
        const first = rows[0].indexOf("First")
        const second = rows[0].indexOf("Second")
        const add = rows[0].indexOf("+")
        expect(app.captureSpans().cols).toBe(width)
        expect(strip).toHaveLength(width)
        expect(first).toBeGreaterThanOrEqual(0)
        expect(second).toBeGreaterThan(first)
        expect(add).toBeGreaterThan(second)
        expect(strip[first]).toEqual(selected)
        expect(strip[second]).toEqual(raised)
        // The plus sign, its padding, and the unused columns belong to the same bar.
        expect(strip.slice(add - 1, add + 2)).toEqual(Array.from({ length: 3 }, () => raised))
        expect(strip.slice(add + 2)).toEqual(Array.from({ length: width - add - 2 }, () => raised))
        if (width >= 100) expect(width - add - 2).toBeGreaterThan(0)
        expect(new Set(strip.map((color) => color.join(",")))).toEqual(new Set([raised.join(","), selected.join(",")]))
        expect(rows[1].trim()).toBe("transcript")
        expect(backgrounds(1)).toEqual(Array.from({ length: width }, () => transcript))
      }

      setActive("second")
      await app.renderOnce()
      const row = app.captureCharFrame().split("\n")[0]
      const first = row.indexOf("First")
      const second = row.indexOf("Second")
      const add = row.indexOf("+")
      expect(backgrounds(0)[first]).toEqual(raised)
      expect(backgrounds(0)[second]).toEqual(selected)

      await app.mockMouse.moveTo(first, 0)
      await app.renderOnce()
      const hovered = backgrounds(0)[first]
      expect(hovered).not.toEqual(raised)
      expect(hovered).not.toEqual(selected)
      expect(hovered).not.toEqual(transcript)
      expect(backgrounds(0)[second]).toEqual(selected)

      await app.mockMouse.moveTo(add, 0)
      await app.waitForVisualIdle()
      expect(backgrounds(0)[first]).toEqual(raised)
      expect(backgrounds(0)[add]).toEqual(hovered)

      await app.mockMouse.moveTo(0, 2)
      setItems([])
      await app.waitForVisualIdle()
      expect(app.captureCharFrame().split("\n")[0].slice(0, 3)).toBe(" + ")
      expect(backgrounds(0)).toEqual(Array.from({ length: 140 }, () => raised))
      expect(app.captureCharFrame().split("\n")[1].trim()).toBe("transcript")
    } finally {
      app.renderer.destroy()
      await app.renderer.closed
    }
  })
}
