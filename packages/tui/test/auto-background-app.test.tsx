import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { InputRenderable } from "@opentui/core"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import type { OpenCodeEvent } from "@opencode/client"
import { run } from "../src/app"
import type { Config } from "../src/config"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

async function wait(check: () => boolean | Promise<boolean>, timeout = 7000) {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > timeout) throw new Error("Timed out waiting for auto-background fixture")
    await Bun.sleep(10)
  }
}

async function fixture(options: { enabled?: boolean; noops?: number; tabs?: string[]; childPermission?: boolean } = {}) {
  const root = await tmpdir()
  const sessionID = "ses_background"
  const ids = [sessionID, ...(options.tabs ?? [])]
  let config: Config.Info = {
    animations: false,
    tabs: { mode: options.tabs ? "on" : "off", scope: "global" },
    session: { markdown: "rendered", verbosity: "high" },
    experimental: { auto_background: options.enabled ?? true },
  }
  const file = `${root.path}/cli.json`
  await Bun.write(file, JSON.stringify(config))
  if (options.tabs) await Bun.write(`${root.path}/test/tui/tabs.json`, JSON.stringify({
    global: { tabs: ids.map(sessionID => ({ sessionID })), unread: {} }, cwd: {},
  }))
  const setup = await createTestRenderer({ width: 110, height: 36, kittyKeyboard: true })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const events = createEventStream()
  const posts: Array<{ sessionID: string; at: number }> = []
  const mutations: string[] = []
  const permissionReads: string[] = []
  const tools = new Map<string, { sessionID: string; name: string }>()
  let sequence = 0
  const emit = (type: string, data: Record<string, unknown>) => events.emit({
    id: `evt_background_${sequence++}`, type, created: Date.now(), location: { directory }, data,
  } as OpenCodeEvent)
  const complete = (id: string) => {
    const tool = tools.get(id)!
    emit("session.tool.success", {
      sessionID: tool.sessionID, assistantMessageID: `msg_${tool.sessionID}`, id,
      metadata: { status: "running", ...(tool.name === "shell" ? { shellID: `sh_${id}` } : { sessionID: `ses_${id}` }) },
      content: [{ type: "text", text: "Running in the background" }],
    })
    tools.delete(id)
  }
  const info = (id: string) => ({
    id, title: id, projectID: "proj_test", location: { directory }, cost: 0,
    ...(id === "ses_child" ? { parentID: "ses_inactive" } : {}),
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 1 },
  })
  const calls = createFetch((url, request) => {
    if (!["GET", "HEAD"].includes(request.method)) mutations.push(`${request.method} ${url.pathname}`)
    if (url.pathname === "/api/session") return json({
      data: url.searchParams.has("parentID")
        ? options.childPermission && url.searchParams.get("parentID") === "ses_inactive" ? [info("ses_child")] : []
        : ids.map(info),
      cursor: {},
    })
    if (url.pathname === "/api/session/active") return
    const match = url.pathname.match(/^\/api\/session\/([^/]+)(.*)$/)
    if (!match) return
    const [, id, suffix] = match
    if (suffix === "/permission") {
      permissionReads.push(id!)
      return json({ data: options.childPermission && id === "ses_child" ? [{
        id: "per_restored", sessionID: id, action: "shell", resources: ["fixture-command"],
      }] : [] })
    }
    if (suffix === "") return json({ data: info(id!) })
    if (suffix === "/message") return json({ data: [
      { type: "assistant", id: `msg_${id}`, agent: "build", model: { providerID: "fixture", id: "fixture" },
        time: { created: 1 }, content: [{ type: "text", text: "**Markdown stays rendered**", time: { created: 1, completed: 2 } }] },
      { type: "user", id: `user_${id}`, text: `Auto-background fixture ${id}`, time: { created: 0 } },
    ], cursor: {} })
    if (suffix === "/inbox") return json({ data: [] })
    if (suffix === "/background") {
      posts.push({ sessionID: id!, at: Date.now() })
      if (posts.length > (options.noops ?? 0)) {
        for (const [key, tool] of tools) if (tool.sessionID === id) complete(key)
      }
      return new Response(null, { status: 204 })
    }
    if (suffix === "/view" || suffix === "/environment") return new Response(null, { status: 204 })
  }, events)
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: request => calls.fetch(request) })
  const ready = Promise.withResolvers<void>()
  const task = Effect.runPromise(run({
    app: { name: "test", version: "test", channel: "test" },
    server: { endpoint: { url: server.url.toString() } },
    config: {
      path: file,
      get: async () => config,
      update: async mutation => {
        const next = structuredClone(config)
        mutation(next)
        await Bun.write(file, JSON.stringify(next))
        config = next
        return next
      },
    },
    packages: { prepare: async () => ({ directory: "" }) },
    args: { sessionID },
    terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: ready.resolve }),
    log: () => {},
  }).pipe(Effect.provide(Global.layerWith({ state: root.path })), Effect.provide(FileSystem.layerNoop({}))))
  await ready.promise
  await setup.waitForFrame(frame => frame.includes("Auto-background fixture"))
  return {
    ...setup, sessionID, posts, mutations, emit, complete, file, permissionReads,
    tool(name = "shell", id = "call_background", target = sessionID) {
      tools.set(id, { sessionID: target, name })
      const data = { sessionID: target, assistantMessageID: `msg_${target}`, id }
      emit("session.tool.input.started", { ...data, name })
      emit("session.tool.called", { ...data, input: name === "shell" ? { command: "fixture-command" } : { description: "Fixture agent", agent: "general", prompt: "fixture" } })
      emit("session.tool.progress", { ...data, metadata: name === "shell" ? { shellID: `sh_${id}` } : { sessionID: `ses_${id}`, status: "running" } })
      return Date.now()
    },
    async settings(setting = "Auto-background commands") {
      setup.mockInput.pressKey("p", { ctrl: true })
      await setup.waitForFrame(frame => frame.includes("Commands"))
      await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof InputRenderable)
      await setup.mockInput.typeText("Open settings")
      await setup.waitForFrame(frame => frame.includes("Open settings") && !frame.includes("Share session"))
      setup.mockInput.pressKey("RETURN")
      await setup.waitForFrame(frame => frame.includes("Settings") && frame.includes("Theme"))
      await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof InputRenderable)
      await setup.mockInput.typeText(setting)
      await setup.waitForFrame(frame => frame.includes(setting) && !frame.includes("Theme"))
    },
    async [Symbol.asyncDispose]() {
      setup.renderer.destroy()
      await setup.renderer.closed
      await task
      await server.stop(true)
      await root[Symbol.asyncDispose]()
    },
  }
}

test("real app defaults to five seconds, stops retries on tool settlement, and preserves Markdown", async () => {
  await using app = await fixture()
  const start = app.tool()
  await Bun.sleep(4500)
  expect(app.posts).toHaveLength(0)
  await wait(() => app.posts.length > 0)
  expect(app.posts[0]!.at - start).toBeGreaterThanOrEqual(4950)
  await Bun.sleep(1000)
  expect(app.posts).toHaveLength(1)
  expect(app.mutations.filter(path => /\/(prompt|resume)$/.test(path))).toEqual([])
  const frame = app.captureCharFrame()
  expect(frame).toContain("Markdown stays rendered")
  expect(frame).not.toContain("**Markdown stays rendered**")
}, 15000)

test("Settings Off cancels a pending timer, persists, and retains manual Ctrl+B", async () => {
  await using app = await fixture()
  app.tool()
  await app.settings()
  app.mockInput.pressKey("RETURN")
  await wait(async () => (await Bun.file(app.file).json()).experimental.auto_background === false)
  app.mockInput.pressKey("ESCAPE")
  await Bun.sleep(5200)
  expect(app.posts).toHaveLength(0)
  app.mockInput.pressKey("b", { ctrl: true })
  await wait(() => app.posts.length === 1)
  expect((await Bun.file(app.file).json()).session.markdown).toBe("rendered")
}, 15000)

test("Settings On enables an already running subagent and bounded retry recovers a no-op 204", async () => {
  await using app = await fixture({ enabled: false, noops: 1 })
  app.tool("subagent")
  await Bun.sleep(5100)
  expect(app.posts).toHaveLength(0)
  await app.settings()
  app.mockInput.pressKey("RETURN")
  await wait(() => app.posts.length === 2)
  await Bun.sleep(1000)
  expect(app.posts).toHaveLength(2)
  expect((await Bun.file(app.file).json()).experimental.auto_background).toBe(true)
}, 15000)

test("an open inactive tab keeps automatic backgrounding", async () => {
  await using app = await fixture({ tabs: ["ses_inactive"] })
  await Bun.sleep(700)
  app.tool("shell", "call_inactive", "ses_inactive")
  await wait(() => app.posts.length === 1)
  expect(app.posts[0]!.sessionID).toBe("ses_inactive")
  expect(app.captureCharFrame()).toContain("Auto-background fixture ses_background")
}, 15000)

test("a pending permission pauses automation until the normal permission flow clears", async () => {
  await using app = await fixture()
  app.tool()
  app.emit("permission.asked", {
    id: "per_background", sessionID: app.sessionID, action: "shell", resources: ["fixture-command"],
    source: { type: "tool", messageID: `msg_${app.sessionID}`, id: "call_background" },
  })
  await Bun.sleep(5300)
  expect(app.posts).toHaveLength(0)
  app.emit("permission.replied", { sessionID: app.sessionID, requestID: "per_background", reply: "once" })
  await wait(() => app.posts.length === 1)
  expect(app.mutations.filter(path => /\/permission$/.test(path))).toEqual([])
}, 15000)

test("restored inactive tabs hydrate child permissions before backgrounding a subagent", async () => {
  await using app = await fixture({ tabs: ["ses_inactive"], childPermission: true })
  await Bun.sleep(700)
  app.tool("subagent", "call_restored", "ses_inactive")
  await Bun.sleep(5300)
  expect(app.permissionReads).toContain("ses_child")
  expect(app.posts).toHaveLength(0)
  app.emit("permission.replied", { sessionID: "ses_child", requestID: "per_restored", reply: "once" })
  await wait(() => app.posts.length === 1)
  expect(app.posts[0]!.sessionID).toBe("ses_inactive")
}, 15000)

test("Off and On after exhausting retries does not reset the unchanged tool budget during hydration", async () => {
  await using app = await fixture({ noops: 100 })
  app.tool()
  await wait(() => app.posts.length === 4, 8500)
  await app.settings()
  app.mockInput.pressKey("RETURN")
  await wait(async () => (await Bun.file(app.file).json()).experimental.auto_background === false)
  app.mockInput.pressKey("RETURN")
  await wait(async () => (await Bun.file(app.file).json()).experimental.auto_background === true)
  await Bun.sleep(1000)
  expect(app.posts).toHaveLength(4)
}, 15000)

test("live Settings delay changes reschedule pending work once without restarting the app", async () => {
  await using app = await fixture()
  const start = app.tool()
  await app.settings("Auto-background delay")
  expect(app.captureCharFrame()).toMatch(/Auto-background delay[^\n]*\b5 s\b/)
  app.mockInput.pressArrow("right")
  await wait(async () => (await Bun.file(app.file).json()).session.auto_background_delay === 6)
  await Bun.sleep(Math.max(0, start + 5300 - Date.now()))
  expect(app.posts).toHaveLength(0)
  app.mockInput.pressArrow("left")
  await wait(async () => (await Bun.file(app.file).json()).session.auto_background_delay === 5)
  await wait(() => app.posts.length === 1)
  expect(app.posts[0]!.at - start).toBeGreaterThanOrEqual(5250)
  await Bun.sleep(1000)
  expect(app.posts).toHaveLength(1)
  expect((await Bun.file(app.file).json()).experimental.auto_background).toBe(true)
  expect(app.mutations.filter(path => /\/(prompt|resume)$/.test(path))).toEqual([])
}, 15000)
