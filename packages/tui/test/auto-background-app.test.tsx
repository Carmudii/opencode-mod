import { expect, test } from "bun:test"
import { InputRenderable } from "@opentui/core"
import type { OpenCodeEvent } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import type { Config } from "../src/config"
import { directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

async function wait(check: () => boolean | Promise<boolean>, timeout = 7000) {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > timeout) throw new Error("Timed out waiting for auto-background fixture")
    await Bun.sleep(10)
  }
}

async function fixture(
  options: {
    enabled?: boolean
    noops?: number
    inactive?: "shell" | "subagent"
    childPermission?: boolean
    age?: number
  } = {},
) {
  const root = await tmpdir()
  const sessionID = "ses_background"
  const ids = options.inactive ? [sessionID, "ses_inactive"] : [sessionID]
  const config: Config.Info = {
    animations: false,
    tabs: { mode: options.inactive ? "on" : "off", scope: "global" },
    session: { markdown: "rendered", verbosity: "high" },
    experimental: { "new-designs": true, auto_background: options.enabled ?? true },
  }
  if (options.inactive)
    await Bun.write(
      `${root.path}/test/tui/tabs.json`,
      JSON.stringify({
        global: { tabs: ids.map((sessionID) => ({ sessionID })), unread: {} },
        cwd: {},
      }),
    )
  const posts: Array<{ sessionID: string; at: number }> = []
  const mutations: string[] = []
  const permissionReads: string[] = []
  const messageReads: string[] = []
  const tools = new Map<string, { sessionID: string; name: string }>()
  const restored = options.inactive && {
    type: "tool",
    id: "call_inactive",
    name: options.inactive,
    time: { created: Date.now() - 6_000, ran: Date.now() - 5_500 },
    state: { status: "running", input: {}, metadata: {} },
  }
  if (restored) tools.set(restored.id, { sessionID: "ses_inactive", name: restored.name })
  let sequence = 0
  const emit = (type: string, data: Record<string, unknown>, created = Date.now()) =>
    setup.events.emit({
      id: `evt_background_${sequence++}`,
      type,
      created,
      location: { directory },
      data,
    } as OpenCodeEvent)
  const complete = (id: string) => {
    const tool = tools.get(id)!
    emit("session.tool.success", {
      sessionID: tool.sessionID,
      assistantMessageID: `msg_${tool.sessionID}`,
      id,
      metadata: {
        status: "running",
        ...(tool.name === "shell" ? { shellID: `sh_${id}` } : { sessionID: `ses_${id}` }),
      },
      content: [{ type: "text", text: "Running in the background" }],
    })
    tools.delete(id)
  }
  const info = (id: string) => ({
    id,
    title: id,
    projectID: "proj_test",
    location: { directory },
    cost: 0,
    ...(id === "ses_child" ? { parentID: "ses_inactive" } : {}),
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 1 },
  })
  const setup = await createAppFixture({
    width: 110,
    height: 36,
    config,
    state: root.path,
    args: { sessionID },
    fetch(url, request) {
      if (!["GET", "HEAD"].includes(request.method)) mutations.push(`${request.method} ${url.pathname}`)
      if (url.pathname === "/api/session")
        return json({
          data: url.searchParams.has("parentID")
            ? options.childPermission && url.searchParams.get("parentID") === "ses_inactive"
              ? [info("ses_child")]
              : []
            : ids.map(info),
          cursor: {},
        })
      if (url.pathname === "/api/session/active") return
      const match = url.pathname.match(/^\/api\/session\/([^/]+)(.*)$/)
      if (!match) return
      const [, id, suffix] = match
      if (suffix === "/permission") {
        permissionReads.push(id!)
        return json({
          data:
            options.childPermission && id === "ses_child"
              ? [
                  {
                    id: "per_restored",
                    sessionID: id,
                    action: "shell",
                    resources: ["fixture-command"],
                  },
                ]
              : [],
        })
      }
      if (suffix === "") return json({ data: info(id!) })
      if (suffix === "/message") {
        messageReads.push(id!)
        return json({
          data: [
            {
              type: "assistant",
              id: `msg_${id}`,
              agent: "build",
              model: { providerID: "fixture", id: "fixture" },
              time: { created: 1 },
              content: [
                { type: "text", text: "**Markdown stays rendered**", time: { created: 1, completed: 2 } },
                ...(id === "ses_inactive" && restored && tools.has(restored.id) ? [restored] : []),
              ],
            },
            { type: "user", id: `user_${id}`, text: `Auto-background fixture ${id}`, time: { created: 0 } },
          ],
          cursor: {},
        })
      }
      if (suffix === "/inbox") return json({ data: [] })
      if (suffix === "/background") {
        posts.push({ sessionID: id!, at: Date.now() })
        if (posts.length > (options.noops ?? 0)) {
          for (const [key, tool] of tools) if (tool.sessionID === id) complete(key)
        }
        return new Response(null, { status: 204 })
      }
      if (suffix === "/view" || suffix === "/environment") return new Response(null, { status: 204 })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Auto-background fixture"))
  return {
    ...setup,
    sessionID,
    posts,
    mutations,
    emit,
    permissionReads,
    messageReads,
    tool(name = "shell", id = "call_background", target = sessionID) {
      tools.set(id, { sessionID: target, name })
      const data = { sessionID: target, assistantMessageID: `msg_${target}`, id }
      // Replay a tool with its original start time, as when reattaching to existing work.
      const started = Date.now() - (options.age ?? 5_300)
      emit("session.tool.input.started", { ...data, name }, started)
      emit(
        "session.tool.called",
        {
          ...data,
          input:
            name === "shell"
              ? { command: "fixture-command" }
              : { description: "Fixture agent", agent: "general", prompt: "fixture" },
        },
        started,
      )
      emit("session.tool.progress", {
        ...data,
        metadata: name === "shell" ? { shellID: `sh_${id}` } : { sessionID: `ses_${id}`, status: "running" },
      })
      return started
    },
    async settings(setting = "Auto-background commands") {
      setup.mockInput.pressKey("p", { ctrl: true })
      await setup.waitForFrame((frame) => frame.toLowerCase().includes("search commands"))
      await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof InputRenderable)
      await setup.mockInput.typeText("Open settings")
      await setup.waitForFrame((frame) => frame.includes("Open settings") && !frame.includes("Share session"))
      setup.mockInput.pressKey("RETURN")
      await setup.waitForFrame((frame) => frame.toLowerCase().includes("search settings") && frame.includes("Theme"))
      await setup.waitFor(() => setup.renderer.currentFocusedRenderable instanceof InputRenderable)
      await setup.mockInput.typeText(setting)
      await setup.waitForFrame((frame) => frame.includes(setting) && !frame.includes("Theme"))
    },
    async [Symbol.asyncDispose]() {
      try {
        await setup[Symbol.asyncDispose]()
      } finally {
        await root[Symbol.asyncDispose]()
      }
    },
  }
}

test("real app defaults to five seconds, stops retries on tool settlement, and preserves Markdown", async () => {
  await using app = await fixture({ age: 4_500 })
  const start = app.tool()
  expect(app.posts).toHaveLength(0)
  await wait(() => app.posts.length > 0)
  expect(app.posts[0]!.at - start).toBeGreaterThanOrEqual(4950)
  await Bun.sleep(800)
  expect(app.posts).toHaveLength(1)
  expect(app.mutations.filter((path) => /\/(prompt|resume)$/.test(path))).toEqual([])
  const frame = app.captureCharFrame()
  expect(frame).toContain("Markdown stays rendered")
  expect(frame).not.toContain("**Markdown stays rendered**")
})

test("Settings Off cancels a pending timer, persists, and retains manual Ctrl+B", async () => {
  await using app = await fixture({ age: 4_200 })
  await app.settings()
  const start = app.tool()
  app.mockInput.pressKey("RETURN")
  await wait(() => app.config().experimental?.auto_background === false)
  app.mockInput.pressKey("ESCAPE")
  await Bun.sleep(Math.max(0, start + 5_200 - Date.now()))
  expect(app.posts).toHaveLength(0)
  app.mockInput.pressKey("b", { ctrl: true })
  await wait(() => app.posts.length === 1)
  expect(app.config().session?.markdown).toBe("rendered")
})

test("Settings On enables an already running subagent and bounded retry recovers a no-op 204", async () => {
  await using app = await fixture({ enabled: false, noops: 1 })
  app.tool("subagent")
  await app.waitForVisualIdle()
  expect(app.posts).toHaveLength(0)
  await app.settings()
  app.mockInput.pressKey("RETURN")
  await wait(() => app.posts.length === 2)
  await Bun.sleep(800)
  expect(app.posts).toHaveLength(2)
  expect(app.config().experimental?.auto_background).toBe(true)
})

test("an open inactive tab keeps automatic backgrounding", async () => {
  await using app = await fixture({ inactive: "shell" })
  await wait(() => app.posts.length === 1)
  expect(app.posts[0]!.sessionID).toBe("ses_inactive")
  expect(app.captureCharFrame()).toContain("Auto-background fixture ses_background")
})

test("a pending permission pauses automation until the normal permission flow clears", async () => {
  await using app = await fixture()
  app.emit("permission.asked", {
    id: "per_background",
    sessionID: app.sessionID,
    action: "shell",
    resources: ["fixture-command"],
    source: { type: "tool", messageID: `msg_${app.sessionID}`, id: "call_background" },
  })
  app.tool()
  await app.waitForFrame((frame) => frame.includes("Permission required"))
  expect(app.posts).toHaveLength(0)
  app.emit("permission.replied", { sessionID: app.sessionID, requestID: "per_background", reply: "once" })
  await wait(() => app.posts.length === 1)
  expect(app.mutations.filter((path) => /\/permission$/.test(path))).toEqual([])
})

test("restored inactive tabs hydrate child permissions before backgrounding a subagent", async () => {
  await using app = await fixture({ inactive: "subagent", childPermission: true })
  await wait(() => app.messageReads.includes("ses_inactive") && app.permissionReads.includes("ses_child"))
  await app.waitForVisualIdle()
  expect(app.permissionReads).toContain("ses_child")
  expect(app.posts).toHaveLength(0)
  app.emit("permission.replied", { sessionID: "ses_child", requestID: "per_restored", reply: "once" })
  await wait(() => app.posts.length === 1)
  expect(app.posts[0]!.sessionID).toBe("ses_inactive")
})

test("Off and On after exhausting retries does not reset the unchanged tool budget during hydration", async () => {
  await using app = await fixture({ noops: 100 })
  app.tool()
  await wait(() => app.posts.length === 4, 8500)
  await app.settings()
  app.mockInput.pressKey("RETURN")
  await wait(() => app.config().experimental?.auto_background === false)
  app.mockInput.pressKey("RETURN")
  await wait(() => app.config().experimental?.auto_background === true)
  await Bun.sleep(800)
  expect(app.posts).toHaveLength(4)
})

test("live Settings delay changes reschedule pending work once without restarting the app", async () => {
  await using app = await fixture({ age: 4_200 })
  await app.settings("Auto-background delay")
  const start = app.tool()
  expect(app.captureCharFrame()).toMatch(/Auto-background delay[^\n]*\b5 s\b/)
  app.mockInput.pressArrow("right")
  await wait(() => app.config().session?.auto_background_delay === 6)
  await Bun.sleep(Math.max(0, start + 5300 - Date.now()))
  expect(app.posts).toHaveLength(0)
  app.mockInput.pressArrow("left")
  await wait(() => app.config().session?.auto_background_delay === 5)
  await wait(() => app.posts.length === 1)
  expect(app.posts[0]!.at - start).toBeGreaterThanOrEqual(5250)
  await Bun.sleep(800)
  expect(app.posts).toHaveLength(1)
  expect(app.config().experimental?.auto_background).toBe(true)
  expect(app.mutations.filter((path) => /\/(prompt|resume)$/.test(path))).toEqual([])
})
