/** @jsxImportSource @opentui/solid */
import { InputRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { Schema } from "effect"
import path from "node:path"
import { onMount } from "solid-js"
import { DialogConfig } from "../src/component/dialog-config"
import { DialogExperiments } from "../src/component/dialog-experiments"
import { ConfigProvider, Info, type Interface } from "../src/config"
import { Keymap } from "../src/context/keymap"
import { ThemeProvider } from "../src/context/theme"
import { DialogProvider, useDialog } from "../src/ui/dialog"
import { ToastProvider } from "../src/ui/toast"
import { emptyThemeSource, tmpdir } from "./fixture/fixture"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

async function renderSettings(root: string, service: Interface, screen: "settings" | "experiments", setting = "Auto-background commands") {
  const config = createTuiResolvedConfig(await service.get())

  function OpenDialog() {
    const dialog = useDialog()
    onMount(() =>
      dialog.replace(() =>
        screen === "settings" ? <DialogConfig current="experimental.auto_background" /> : <DialogExperiments />,
      ),
    )
    return null
  }

  const app = await testRender(
    () => (
      <TestTuiContexts directory={root} paths={{ home: root, state: root, worktree: root }}>
        <ConfigProvider config={config} service={service}>
          <Keymap.Provider>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <ToastProvider>
                <DialogProvider>
                  <OpenDialog />
                </DialogProvider>
              </ToastProvider>
            </ThemeProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 100, height: 36, kittyKeyboard: true },
  )
  app.renderer.start()
  try {
    await app.waitForFrame((frame) => frame.includes(setting))
    await app.waitFor(() => app.renderer.currentFocusedEditor instanceof InputRenderable)
    await app.mockInput.typeText(setting)
    await app.renderOnce()
    return app
  } catch (error) {
    app.renderer.destroy()
    throw error
  }
}

test.each([undefined, { other_experiment: true }])(
  "Settings and Experiments persist auto-background without replacing unrelated config (%j)",
  async (experimental) => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "cli.json")
    const initial: Info = {
      theme: { name: "opencode", mode: "dark" },
      session: { markdown: "rendered", verbosity: "high", permissions: "prompt" },
      plugins: ["./plugins/rendering"],
      animations: true,
      ...(experimental ? { experimental } : {}),
    }
    await Bun.write(file, JSON.stringify(initial))
    // The real dialogs provide the mutation; this host fixture persists it to disk.
    const service: Interface = {
      path: file,
      get: async () => Schema.decodeUnknownSync(Info)(await Bun.file(file).json()),
      update: async (update) => {
        const draft = await service.get()
        update(draft)
        await Bun.write(file, JSON.stringify(draft))
        return draft
      },
    }

    const settings = await renderSettings(tmp.path, service, "settings")
    try {
      expect(settings.captureCharFrame()).toContain("Settings")
      expect(settings.captureCharFrame()).toContain("Session")
      expect(settings.captureCharFrame()).toMatch(/Auto-background commands[^\n]*\boff\b/)
      settings.mockInput.pressArrow("right")
      await settings.waitForFrame((frame) => /Auto-background commands[^\n]*\bon\b/.test(frame))
      expect(await Bun.file(file).json()).toEqual({
        ...initial,
        experimental: { ...experimental, auto_background: true },
      })
      settings.mockInput.pressArrow("left")
      await settings.waitForFrame((frame) => /Auto-background commands[^\n]*\boff\b/.test(frame))
      expect(await Bun.file(file).json()).toEqual({
        ...initial,
        experimental: { ...experimental, auto_background: false },
      })
      settings.mockInput.pressEnter()
      await settings.waitForFrame((frame) => /Auto-background commands[^\n]*\bon\b/.test(frame))
    } finally {
      settings.renderer.destroy()
    }

    // A new provider must restore the saved value, including in the other native menu.
    const experiments = await renderSettings(tmp.path, service, "experiments")
    try {
      expect(experiments.captureCharFrame()).toContain("Experiments")
      expect(experiments.captureCharFrame()).toMatch(/Auto-background commands[^\n]*\bon\b/)
      experiments.mockInput.pressEnter()
      await experiments.waitForFrame((frame) => /Auto-background commands[^\n]*\boff\b/.test(frame))
      expect(await Bun.file(file).json()).toEqual({
        ...initial,
        experimental: { ...experimental, auto_background: false },
      })
    } finally {
      experiments.renderer.destroy()
    }

    const restored = await renderSettings(tmp.path, service, "settings")
    try {
      expect(restored.captureCharFrame()).toMatch(/Auto-background commands[^\n]*\boff\b/)
    } finally {
      restored.renderer.destroy()
    }
  },
)

test("Settings edits seconds in the global config from a project and restores the saved delay", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "global", "cli.json")
  const project = path.join(tmp.path, "project")
  const projectFile = path.join(project, "cli.json")
  const initial: Info = {
    session: { markdown: "rendered" },
    experimental: { auto_background: false, other_experiment: true },
    plugins: ["./plugins/rendering"],
  }
  await Bun.write(file, JSON.stringify(initial))
  const projectContent = JSON.stringify({ session: { auto_background_delay: 99 } })
  await Bun.write(projectFile, projectContent)
  const service: Interface = {
    path: file,
    get: async () => Schema.decodeUnknownSync(Info)(await Bun.file(file).json()),
    update: async (update) => {
      const draft = await service.get()
      update(draft)
      const value = Schema.decodeUnknownSync(Info)(draft)
      await Bun.write(file, JSON.stringify(value))
      return value
    },
  }
  const settings = await renderSettings(project, service, "settings", "Auto-background delay")
  try {
    expect(settings.captureCharFrame()).toMatch(/Auto-background delay[^\n]*\b5 s\b/)
    settings.mockInput.pressArrow("right")
    await settings.waitForFrame((frame) => /Auto-background delay[^\n]*\b6 s\b/.test(frame))
    expect(await Bun.file(file).json()).toEqual({
      ...initial,
      session: { ...initial.session, auto_background_delay: 6 },
    })
    settings.mockInput.pressArrow("left")
    await settings.waitForFrame((frame) => /Auto-background delay[^\n]*\b5 s\b/.test(frame))
    settings.mockInput.pressEnter()
    await settings.waitForFrame((frame) => /Auto-background delay[^\n]*\b6 s\b/.test(frame))
    expect(await Bun.file(projectFile).text()).toBe(projectContent)
  } finally {
    settings.renderer.destroy()
  }
  const restored = await renderSettings(project, service, "settings", "Auto-background delay")
  try {
    expect(restored.captureCharFrame()).toMatch(/Auto-background delay[^\n]*\b6 s\b/)
  } finally {
    restored.renderer.destroy()
  }
  const enabled = await renderSettings(project, service, "settings")
  try {
    enabled.mockInput.pressArrow("right")
    await enabled.waitForFrame((frame) => /Auto-background commands[^\n]*\bon\b/.test(frame))
    expect((await service.get()).session?.auto_background_delay).toBe(6)
    expect((await service.get()).experimental?.auto_background).toBe(true)
    expect(await Bun.file(projectFile).text()).toBe(projectContent)
  } finally {
    enabled.renderer.destroy()
  }
})

test.each([{ seconds: 1, direction: "left" }, { seconds: 3600, direction: "right" }] as const)(
  "Settings clamps delay at $seconds seconds", async ({ seconds, direction }) => {
    await using tmp = await tmpdir()
    let updates = 0
    const service: Interface = {
      get: async () => ({ session: { auto_background_delay: seconds } }),
      update: async () => { updates++; throw new Error("The bound must not persist an out-of-range value") },
    }
    const settings = await renderSettings(tmp.path, service, "settings", "Auto-background delay")
    try {
      settings.mockInput.pressArrow(direction)
      await settings.renderOnce()
      expect(updates).toBe(0)
      expect(settings.captureCharFrame()).toMatch(new RegExp(`Auto-background delay[^\\n]*\\b${seconds} s\\b`))
    } finally {
      settings.renderer.destroy()
    }
  },
)

test.each([0, -1, 1.5, 3601, Infinity, NaN, "5", true])("schema rejects invalid auto-background seconds: %s", (value) => {
  expect(() => Schema.decodeUnknownSync(Info)({ session: { auto_background_delay: value } })).toThrow()
})

test.each([1, 5, 3600])("schema accepts %s seconds and preserves the boolean experiment gate", (value) => {
  expect(Schema.decodeUnknownSync(Info)({
    session: { auto_background_delay: value },
    experimental: { auto_background: false },
  })).toEqual({ session: { auto_background_delay: value }, experimental: { auto_background: false } })
})
