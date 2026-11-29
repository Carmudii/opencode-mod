import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { OpenCode } from "@opencode/client/promise"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { IosReview } from "@opencode/schema/ios-review"
import { LanguageModel, LLMClient } from "../../ai/src/effect"
import { OpenAIChat } from "../../ai/src/protocols/openai-chat"
import { TestLLM } from "../../ai/src/testing"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const server = Effect.fn(function* (boot?: ServerFetch.BootOptions) {
  const config = yield* tmpdirScoped()
  const handler = yield* ServerFetch.make(
    {
      config: { directory: config.path, project: false, claude: false },
      password: "test",
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
    },
    boot,
  )
  const client = OpenCode.make({
    baseUrl: "http://opencode.local",
    headers: { authorization: "Basic " + btoa("opencode:test") },
    fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
      preconnect: fetch.preconnect,
    }),
  })
  return { handler, client }
})
it.live(
  "authenticates visual review and shares one durable review between clients",
  Effect.gen(function* () {
    const { handler, client } = yield* server()
    const folder = yield* tmpdirScoped()
    yield* Effect.promise(async () => {
      const res = await handler(new Request("http://opencode.local/api/experimental/ios-review?sessionID=ses_test"))
      expect(res.status).toBe(401)
      const session = await client.session.create({ location: { directory: folder.path } })
      const api = client.experimental.iosReview
      const draft = {
        id: "example",
        identifier: "",
        udid: "simulator",
        note: "Add a help button",
        title: "Top bar",
        target: "region",
      }
      const { comments } = await api.submit({ sessionID: session.id, comments: [draft] })
      expect(comments[0]).toMatchObject({ revision: 1, status: "OPEN", id: "example" })
      const after = await api.mutate({
        sessionID: session.id,
        id: "example",
        revision: 1,
        action: { type: "reply", text: "Reviewed" },
      })
      expect(after.comments[0]?.replies[0]?.text).toBe("Reviewed")
      expect(await api.list({ sessionID: session.id })).toEqual(after)
      await expect(
        api.mutate({ sessionID: session.id, id: "example", revision: 1, action: { type: "delete" } }),
      ).rejects.toThrow()
      const subjective = await api.mutate({
        sessionID: session.id,
        id: "example",
        revision: 2,
        action: { type: "verify" },
      })
      expect(subjective.comments[0]?.status).toBe("CANNOT_VERIFY")
      const approved = await api.mutate({
        sessionID: session.id,
        id: "example",
        revision: 3,
        action: { type: "approve" },
      })
      expect(approved.comments[0]?.status).toBe("RESOLVED")
    })
  }),
  30000,
)

// The review tools are registered only on a local macOS host.
if (process.platform === "darwin")
  it.live(
    "reads and verifies a native chat review in the execution started by one authenticated Send",
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
      const model = SessionRunnerModel.resolved(
        LanguageModel.make({ id: "review-test", provider: "test", route: OpenAIChat.route }),
        {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: [],
          limit: { context: 200_000, output: 8192 },
        },
      )
      const { client } = yield* server({
        overrides: [
          llmClient.replace(Layer.succeed(LLMClient.Service, llm)),
          SessionRunnerModel.node.replace(
            Layer.succeed(SessionRunnerModel.Service, {
              select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
              resolve: () => Effect.succeed(model),
            }),
          ),
        ],
      })
      const folder = yield* tmpdirScoped()
      const session = yield* Effect.promise(() =>
        client.session.create({
          title: "Local review",
          location: { directory: folder.path },
          model: model.ref,
          permissions: ["ios_review_get", "ios_visual_verify_comment"].map((action) => ({
            action,
            resource: "*",
            effect: "allow",
          })),
        }),
      )
      const sessionID = session.id
      const target = { id: crypto.randomUUID(), udid: "fixture", identifier: "", title: "Top bar", target: "region" }
      const card = {
        type: "note",
        origin: "ios-simulator",
        href: target.id,
        subject: IosReview.composerSubject(target),
        comment: "Add help here.",
      }
      const view = {
        kind: "sdk" as const,
        bundleId: "dev.example.app",
        buildId: "build-a",
        runtimeSessionId: "launch-a",
        instanceId: "view-b",
        parentInstanceId: "window",
        className: "UIView",
        path: [0, 1],
        parentPath: [0],
        siblingIndex: 1,
        siblingCount: 3,
        depth: 1,
        coordinateSpace: "screen-points" as const,
        frame: { x: 2, y: 3, width: 50, height: 25 },
        zPosition: 2,
        hidden: false,
        capturedAt: "2026-01-10T10:00:00Z",
      }
      const spatial = {
        ...target,
        id: crypto.randomUUID(),
        title: "Anonymous view",
        target: "element",
        viewHierarchy: view,
      }
      const inspector = {
        ...spatial,
        viewHierarchy: { ...view, texture: { image: "private-layer-texture" }, nodes: ["unselected-sibling"] },
      }
      const layerCard = {
        ...card,
        href: spatial.id,
        subject: IosReview.composerSubject(inspector),
        comment: "Inspect this selected view.",
      }
      yield* llm.push(
        TestLLM.toolCall("read-review", "ios_review_get", { id: target.id }),
        TestLLM.toolCall("read-layer", "ios_review_get", { id: spatial.id }),
        TestLLM.toolCall("verify-review", "ios_visual_verify_comment", { id: target.id, revision: 1 }),
        TestLLM.text("Reviewed.", "done"),
      )
      yield* Effect.promise(() =>
        client.session.prompt({
          sessionID,
          text: "Review this region and view.",
          metadata: { comments: [card, layerCard] },
        }),
      )
      yield* llm.wait(1).pipe(Effect.timeout("5 seconds"))
      yield* Effect.promise(() => client.experimental.session.wait({ sessionID }))
      const requests = yield* llm.requests()
      expect(requests).toHaveLength(4)
      const delivered = requests[2]?.messages
        .flatMap((m) => (m.role === "tool" ? m.content : []))
        .find((part) => part.type === "tool-result" && part.id === "read-layer")
      expect(delivered).toBeDefined()
      const payload = JSON.stringify(delivered)
      for (const field of ["view-b", "launch-a", "build-a", "screen-points"]) expect(payload).toContain(field)
      for (const omitted of ["private-layer-texture", "unselected-sibling"]) expect(payload).not.toContain(omitted)
      const { data: messages } = yield* Effect.promise(() => client.message.list({ sessionID, order: "asc" }))
      expect(messages.filter((m) => m.type === "user")).toHaveLength(1)
      const calls = messages.flatMap((m) =>
        m.type === "assistant" ? m.content.filter((part) => part.type === "tool") : [],
      )
      expect(calls.map((call) => [call.name, call.state.status])).toEqual([
        ["ios_review_get", "completed"],
        ["ios_review_get", "completed"],
        ["ios_visual_verify_comment", "completed"],
      ])
      expect(JSON.stringify(calls[0]?.state)).toContain(card.comment)
      const layerCall = calls[1]?.state
      if (layerCall?.status !== "completed") throw new Error("The model did not receive the selected UIKit layer.")
      const part = layerCall.content[0]
      if (part.type !== "text") throw new Error("Expected measured UIKit context as text.")
      expect(layerCall.content).toHaveLength(1)
      expect(JSON.parse(part.text)).toMatchObject({ ...spatial, note: layerCard.comment, revision: 1 })
      const result = yield* Effect.promise(() => client.experimental.iosReview.list({ sessionID }))
      expect(result.comments).toHaveLength(2)
      expect(result.comments.find((c) => c.id === spatial.id)).toMatchObject({
        ...spatial,
        note: layerCard.comment,
        status: "OPEN",
        revision: 1,
      })
      expect(result.comments.find((c) => c.id === target.id)).toMatchObject({
        ...target,
        note: card.comment,
        revision: 2,
        status: "CANNOT_VERIFY",
        verification: { outcome: "unavailable" },
      })
    }),
  )

const udid = process.env.INSPECTOR_REVIEW_TEST_DEVICE
const bundleId = process.env.INSPECTOR_REVIEW_TEST_BUNDLE
const directory = process.env.INSPECTOR_REVIEW_TEST_DIRECTORY
const width = Number(process.env.INSPECTOR_REVIEW_TEST_WIDTH)
if (udid && bundleId && directory && Number.isFinite(width))
  it.live(
    "verifies each submitted review independently against a new capture from the running UIKit app",
    Effect.gen(function* () {
      const { client } = yield* server()
      yield* Effect.promise(async () => {
        const session = await client.session.create({
          location: { directory },
          permissions: [{ action: "ios_review_attach_evidence", resource: "*", effect: "allow" }],
        })
        const api = client.experimental.iosReview
        const baseline = await client.experimental.iosSimulator.sourceMap({
          udid,
          bundleId,
          sessionID: session.id,
          identifier: "demo.badge",
          capture: "fresh",
        })
        expect(baseline.screen).toBeDefined()
        const target = {
          udid,
          bundleId,
          screen: baseline.screen!,
          capturedAt: baseline.capturedAt,
          buildId: baseline.build?.id,
          runtimeSessionId: baseline.runtimeSessionId,
          identifier: "demo.badge",
          note: "Check the observed width",
          title: "Review button",
          target: "constraint:demo.width:constant",
        }
        const result = await api.submit({
          sessionID: session.id,
          comments: [
            { ...target, id: "right-width", expected: { value: width, tolerance: 0.5 } },
            { ...target, id: "wrong-width", expected: { value: width + 20 } },
          ],
        })
        expect(result.comments).toHaveLength(2)
        if (process.env.INSPECTOR_REVIEW_TEST_CAPTURE === "1") {
          const key = { sessionID: session.id, id: "right-width", kind: "before" as const }
          await api.capture({ ...key, revision: 1 })
          const picture = await api.evidence(key)
          expect(picture.source).toBe("simulator")
          expect(picture.capture?.buildId).toBe(baseline.build?.id)
          expect(picture.capture?.runtimeSessionId).toBe(baseline.runtimeSessionId)
          expect(Date.parse(picture.capture!.capturedAt)).toBeLessThanOrEqual(Date.parse(picture.attachedAt))
          const bytes = Buffer.from(picture.image.split(",")[1]!, "base64")
          expect(bytes.subarray(1, 4).toString("ascii")).toBe("PNG")
          expect(bytes.readUInt32BE(16)).toBeGreaterThan(1)
          expect(bytes.readUInt32BE(20)).toBeGreaterThan(1)
        }
        const verify = (id: string) =>
          api.mutate({ sessionID: session.id, id, revision: 1, action: { type: "verify" } })
        const good = (await verify("right-width")).comments.find((c) => c.id === "right-width")
        expect(good?.verification).toMatchObject({ outcome: "passed", actual: width })
        expect(good?.status).toBe("AWAITING_REVIEW")
        const bad = (await verify("wrong-width")).comments.find((c) => c.id === "wrong-width")
        expect(bad?.verification).toMatchObject({ outcome: "failed", actual: width })
        expect(bad?.status).toBe("FAILED")
      })
    }),
    90000,
  )
