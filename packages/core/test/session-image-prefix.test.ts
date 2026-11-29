import { describe, expect } from "bun:test"
import { Media, Message, SystemPart, ToolCallPart, ToolResultPart } from "@opencode/ai/effect"
import { OpenAICompatible } from "@opencode/ai/providers/openai-compatible"
import { compileRequest } from "@opencode/ai/testing"
import { Agent } from "@opencode/schema/agent"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { DateTime, Effect } from "effect"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(PluginTestLayer)
const session = Session.Info.make({
  id: Session.ID.make("ses_image_prefix"),
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
})
const model = SessionRunnerModel.resolved(
  OpenAICompatible.configure({ provider: "fixture", baseURL: "https://fixture.invalid/v1", apiKey: "fixture" }).model(
    "fixture",
  ),
  {
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    cost: [],
    limit: { context: 512_000, output: 32_000 },
  },
)
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("No inference in image prefix tests") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})
const image = "a".repeat(4 * 1024 * 1024)
const attachment = (id: number) => [
  Message.user({ type: "media", media: Media.base64(image, "image/png"), filename: `image-${id}.png` }),
]
const tool = (id: number) => [
  Message.assistant(ToolCallPart.make({ id: `read_${id}`, name: "read", input: { filePath: `image-${id}.png` } })),
  Message.tool(
    ToolResultPart.make({
      id: `read_${id}`,
      name: "read",
      result: { type: "content", value: [{ type: "file", uri: `data:image/png;base64,${image}`, mime: "image/png" }] },
    }),
  ),
]

describe("SessionModelRequest image prefix stability", () => {
  for (const [name, make] of [
    ["user attachment", attachment],
    ["tool image", tool],
  ] as const) {
    for (const kind of ["primary", "compaction"] as const) {
      it.effect(`${kind} keeps previously sent images when a new ${name} crosses the image budget`, () =>
        Effect.gen(function* () {
          const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
          const history = Array.from({ length: 6 }, (_, id) => make(id)).flat()
          const input = {
            session,
            agent: Agent.ID.make("build"),
            model,
            system: [SystemPart.make("Keep the original system prompt unchanged.")],
            messages: history,
          }
          const previous = yield* requests.primary(input)
          const next = yield* requests[kind]({ ...input, messages: [...history, ...make(6)] })
          expect(next.request.messages.slice(0, history.length)).toEqual([...previous.request.messages])
          expect(next.request.messages.slice(history.length)).toEqual(make(6))
          const before = yield* compileRequest(previous.request)
          const after = yield* compileRequest(next.request)
          const oldMessages = (before.body as { messages: unknown[] }).messages
          const newMessages = (after.body as { messages: unknown[] }).messages
          expect(newMessages.slice(0, oldMessages.length)).toEqual(oldMessages)
          expect(next.request.system).toEqual(previous.request.system)
          expect(next.request.tools).toEqual(previous.request.tools)
          expect(next.request.promptCacheKey).toBe(previous.request.promptCacheKey)
          expect(next.request.messages.length).toBe(history.length + make(6).length)
        }).pipe(Effect.provideService(SessionModelTransport.Service, transport)),
      )
    }
  }
})
