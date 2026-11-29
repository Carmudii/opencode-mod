import { expect } from "bun:test"
import { DateTime, Effect } from "effect"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Money } from "@opencode/schema/money"
import { tmpdir } from "./fixture/tmpdir"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { viewScene } from "@opencode/core/ios-simulator-source"
import { IosSimulatorTools } from "@opencode/core/tool/plugin/ios-simulator"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity, toolNodeReplacements } from "./lib/tool"

const approvals: string[] = []
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Tool.node, Permission.node]),
    toolNodeReplacements(
      permissionLayer({
        assert: (input) => {
          approvals.push(...input.resources)
          return input.resources.some((resource) => resource.startsWith("denied/"))
            ? Effect.fail(
                new Permission.BlockedError({ permission: input.action, resources: input.resources, rules: [] }),
              )
            : Effect.void
        },
      }),
    ),
  ),
)
const setup = Effect.gen(function* () {
  yield* registerToolPlugin(IosSimulatorTools.Plugin)
  const registry = yield* Tool.Service
  return (name: string, input: Record<string, unknown>) =>
    executeTool(registry, {
      sessionID: Session.ID.make("ses_ios_simulator"),
      ...toolIdentity,
      call: { type: "tool-call", id: "call-ios-simulator", name: "ios_simulator_" + name, input },
    })
})

if (process.platform === "darwin")
  it.live(
    "rejects malformed gestures before requesting permission",
    Effect.gen(function* () {
      const run = yield* setup
      const count = approvals.length
      for (const input of [
        { action: { type: "tap", x: 0, y: 0 } },
        { udid: "device", action: { type: "swipe", fromX: -1 } },
        { udid: "device", action: { type: "swipe", fromX: 1, fromY: 2, toX: 10, toY: 20, durationMs: 10001 } },
        { udid: "device", action: { type: "key", key: "unknown" } },
      ]) {
        expect((yield* run("action", input)).status).toBe("error")
      }
      for (const command of [
        { action: "location", latitude: 100, longitude: 0 },
        { action: "statusBar" },
        { action: "video", seconds: 31 },
      ]) {
        expect((yield* run("system", { udid: "device", command })).status).toBe("error")
      }
      expect(
        (yield* run("view_layer", {
          udid: "denied",
          bundleId: "test.inspector",
          nativeInstanceId: "a",
          nativePath: "../x",
          runtimeSessionId: "r",
          buildId: "b",
        })).status,
      ).toBe("error")
      expect(approvals.length).toBe(count)
      expect(
        (yield* run("view_layer", {
          udid: "denied",
          bundleId: "test.inspector",
          nativeInstanceId: "a",
          nativePath: "0/2",
          runtimeSessionId: "r",
          buildId: "b",
        })).status,
      ).toBe("error")
      expect(approvals.at(-1)).toBe("denied/test.inspector")
      const denied = yield* run("system", { udid: "denied", command: { action: "appearance", value: "dark" } })
      expect(denied.status).toBe("error")
      expect(approvals.at(-1)).toBe("denied/appearance")
      const blocked = yield* run("action", { udid: "denied", action: { type: "key", key: "Home" } })
      expect(blocked.status).toBe("error")
      expect(approvals.at(-1)).toBe("denied/key")
    }),
  )

// Opt in with a booted simulator on its unlocked home screen.
const udid = process.env.OPENCODE_TEST_SIMULATOR_UDID
if (udid)
  it.live(
    "lists the selected simulator, attaches its PNG, and opens Spotlight by tapping Search",
    Effect.gen(function* () {
      const run = yield* setup
      const devices = yield* run("devices", {})
      expect(devices.output.devices.some((device: { udid: string }) => device.udid === udid)).toBe(true)
      const caps = yield* run("capabilities", { udid })
      expect(caps.output.capabilities.listApps).toBe(true)
      const apps = yield* run("system", { udid, command: { action: "listApps" } })
      expect(apps.output.text).toContain("com.apple.")
      const inspect = () =>
        run("inspect", { udid }).pipe(
          Effect.map((result) => {
            expect(result.error?.message).toBeUndefined()
            expect(result.status).toBe("completed")
            const file = result.content?.find((item) => item.type === "file")
            expect(file?.mime).toBe("image/png")
            const png = Buffer.from(file!.uri.split(",")[1], "base64")
            expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
            return JSON.parse(result.output)
          }),
        )
      const before = yield* inspect()
      type Node = { attributes: Record<string, string>; children?: Node[] }
      function* walk(node: Node): Generator<Node> {
        yield node
        for (const child of node.children ?? []) yield* walk(child)
      }
      const search = Array.from(walk(before.hierarchy)).find((n) => n.attributes.accessibilityText === "Search")
      expect(search).toBeDefined()
      const [left, top, right, bottom] = search!.attributes.bounds.match(/\d+/g)!.map(Number)
      expect(
        (yield* run("action", {
          udid,
          action: { type: "tap", x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2) },
        })).status,
      ).toBe("completed")
      expect(approvals).toContain(udid + "/tap")
      const after = yield* inspect()
      expect(JSON.stringify(after.hierarchy)).toContain("SpotlightSearchField")
      expect(JSON.stringify(before.hierarchy)).not.toContain("SpotlightSearchField")
    }),
    360000,
  )

it.live(
  "runs basic iOS source search via the registry with session-scoped permission",
  Effect.gen(function* () {
    const folder = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
    yield* Effect.promise(() =>
      writeFile(join(folder.path, "Screen.swift"), 'button.accessibilityIdentifier = "demo.title"'),
    )
    const session = Session.Info.make({
      id: Session.ID.make("ses_ios_source_candidates"),
      projectID: Project.ID.global,
      cost: Money.USD.zero,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
      location: Location.Ref.make({ directory: AbsolutePath.make(folder.path) }),
    })
    yield* registerToolPlugin(IosSimulatorTools.Plugin, {
      session: {
        get: ({ sessionID }) => {
          expect(sessionID).toBe(session.id)
          return Effect.succeed(session)
        },
      },
    })
    const tools = yield* Tool.Service
    const run = (identifier: string) =>
      executeTool(tools, {
        ...toolIdentity,
        sessionID: session.id,
        call: { type: "tool-call", id: "candidate-call", name: "ios_ui_source_candidates", input: { identifier } },
      })
    const result = yield* run("demo.title")
    expect(result.status).toBe("completed")
    expect(result.output).toMatchObject({
      status: "unique",
      candidates: [{ label: "candidate", kind: "accessibility", file: "Screen.swift", line: 1 }],
    })
    expect(approvals.at(-1)).toBe(folder.path)
    const count = approvals.length
    expect((yield* run(" ")).status).toBe("error")
    expect(approvals.length).toBe(count)
  }),
)

const sceneDirectory = process.env.INSPECTOR_FIXTURE_DIR,
  sceneBundle = process.env.INSPECTOR_FIXTURE_BUNDLE
if (udid && sceneDirectory && sceneBundle && process.env.INSPECTOR_VIEW_SCENE)
  it.live(
    "inspects a real native layer through the registry without exposing scene textures",
    Effect.gen(function* () {
      const scope = { udid, bundleId: sceneBundle }
      const scene = yield* viewScene(sceneDirectory, scope)
      const node = scene.nodes.find((n) => n.parentId !== undefined)
      if (!node) throw new Error("Fixture must include a child view")
      const session = Session.Info.make({
        id: Session.ID.make("ses_ios_layer"),
        projectID: Project.ID.global,
        cost: Money.USD.zero,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
        location: Location.Ref.make({ directory: AbsolutePath.make(sceneDirectory) }),
      })
      yield* registerToolPlugin(IosSimulatorTools.Plugin, { session: { get: () => Effect.succeed(session) } })
      const registry = yield* Tool.Service
      const input = {
        ...scope,
        nativeInstanceId: node.instanceId,
        nativePath: node.path.join("/"),
        buildId: scene.buildId,
        runtimeSessionId: scene.runtimeSessionId,
      }
      const run = (runtimeSessionId: string) =>
        executeTool(registry, {
          ...toolIdentity,
          sessionID: session.id,
          call: {
            type: "tool-call",
            id: "view-layer",
            name: "ios_simulator_view_layer",
            input: { ...input, runtimeSessionId },
          },
        })
      const result = yield* run(scene.runtimeSessionId)
      expect(result.error?.message).toBeUndefined()
      expect(result.output).toMatchObject({
        layer: { instanceId: node.instanceId, path: node.path },
        parent: { instanceId: node.parentId },
      })
      expect(JSON.stringify(result)).not.toContain("data:image")
      expect((yield* run("previous-session")).status).toBe("error")
    }),
    60000,
  )
