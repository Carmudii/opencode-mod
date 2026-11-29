import { expect } from "bun:test"
import { DateTime, Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Tool } from "@opencode/core/tool"
import { IosPreviewTools } from "@opencode/core/tool/plugin/ios-preview"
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
    "native preview validates values and scopes permission to the session, build, instance and field",
    Effect.gen(function* () {
      const directory = "/workspace"
      const session = Session.Info.make({
        id: Session.ID.make("ses_ios_preview"),
        projectID: Project.ID.global,
        cost: Money.USD.zero,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
        location: Location.Ref.make({ directory: AbsolutePath.make(directory) }),
      })
      yield* registerToolPlugin(IosPreviewTools.Plugin, {
        session: {
          get: ({ sessionID }) => {
            expect(sessionID).toBe(session.id)
            return Effect.succeed(session)
          },
        },
      })
      const tools = yield* Tool.Service
      const id = "01234567-1234-1234-1234-0123456789ab"
      const base = { udid: id, bundleId: "com.example.app", buildId: id, runtimeSessionId: id }
      const run = (command: Record<string, unknown>) =>
        executeTool(tools, {
          ...toolIdentity,
          sessionID: session.id,
          call: { id: "ios-preview", type: "tool-call", name: "ios_preview", input: { ...base, command } },
        })
      for (const [field, value] of [
        ["alpha", 1.1],
        ["priority", 0],
        ["isEnabled", "true"],
        ["className", "override"],
      ]) {
        expect((yield* run({ action: "apply", field, value, targetId: id })).status).toBe("error")
      }
      expect(calls).toHaveLength(0)
      const command = { action: "apply", field: "constant", value: 100, targetId: id }
      expect((yield* run(command)).error?.message).toContain("Permission denied")
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ action: "ios_preview", sessionID: session.id, metadata: { ...base, command } })
    }),
  )
