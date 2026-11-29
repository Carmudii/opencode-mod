import { expect } from "bun:test"
import { DateTime, Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Tool } from "@opencode/core/tool"
import { IosProjectTools } from "@opencode/core/tool/plugin/ios-project"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity, toolNodeReplacements } from "./lib/tool"

const calls: Permission.AssertInput[] = []
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Tool.node, Permission.node]),
    toolNodeReplacements(
      permissionLayer({
        assert: (input) => {
          calls.push(input)
          if (input.action === "ios_project_schemes") return Effect.void
          return Effect.fail(
            new Permission.BlockedError({ permission: input.action, resources: input.resources, rules: [] }),
          )
        },
      }),
    ),
  ),
)
if (process.platform === "darwin")
  it.live(
    "native lifecycle invocation validates commands and checks the invoking session and selected simulator before mutation",
    Effect.gen(function* () {
      const directory = process.env.IOS_PROJECT_INSPECTOR_FIXTURE ?? "/workspace"
      const session = Session.Info.make({
        id: Session.ID.make("ses_ios_project"),
        projectID: Project.ID.global,
        cost: Money.USD.zero,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
        location: Location.Ref.make({ directory: AbsolutePath.make(directory) }),
      })
      yield* registerToolPlugin(IosProjectTools.Plugin, {
        session: {
          get: ({ sessionID }) => {
            expect(sessionID).toBe(session.id)
            return Effect.succeed(session)
          },
        },
      })
      const tools = yield* Tool.Service
      const run = (command: Record<string, string>) =>
        executeTool(tools, {
          ...toolIdentity,
          sessionID: session.id,
          call: {
            id: "ios-project",
            type: "tool-call",
            name: "ios_project",
            input: { command },
          },
        })
      expect((yield* run({ action: "shutdown", udid: "booted" })).status).toBe("error")
      expect(calls).toHaveLength(0)
      const id = "01234567-1234-1234-1234-0123456789ab"
      expect((yield* run({ action: "shutdown", udid: id })).error?.message).toContain("Permission denied")
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({
        action: "ios_project_shutdown",
        sessionID: session.id,
        metadata: { directory, command: { action: "shutdown", udid: id } },
      })
      expect((yield* run({ action: "runtimeLogs", udid: id, bundleId: "-bad" })).status).toBe("error")
      expect(calls).toHaveLength(1)
      expect((yield* run({ action: "runtimeLogs", udid: id, bundleId: "org.example.app" })).error?.message).toContain(
        "Permission denied",
      )
      expect(calls[1]).toMatchObject({
        action: "ios_project_runtimeLogs",
        resources: [JSON.stringify([directory, id, "org.example.app"])],
      })
      if (process.env.IOS_PROJECT_INSPECTOR_FIXTURE) {
        const list = yield* run({ action: "schemes", project: "InspectorLifecycle.xcodeproj" })
        expect(list.status).toBe("completed")
        expect(list.output.schemes).toContain("Demo")
      }
    }),
    120000,
  )
