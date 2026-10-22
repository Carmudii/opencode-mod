import { afterEach, beforeEach, expect, test } from "bun:test"
import { GenerationOptions, LLMClient, LLMEvent, LanguageModel, Message, ToolDefinition, type LLMRequest } from "@opencode/ai"
import { OpenAIChat } from "@opencode/ai/protocols"
import type { StreamOptions } from "@opencode/ai/route"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { EventTable } from "@opencode/core/event/sql"
import { SessionCompaction } from "@opencode/core/session/compaction"
import type { SessionContext } from "@opencode/core/session/context"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Session } from "@opencode/core/session"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { App } from "@opencode/core/app"
import { Agent } from "@opencode/core/agent"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Money } from "@opencode/schema/money"
import { Skill } from "@opencode/schema/skill"
import { Shell } from "@opencode/schema/shell"
import { DateTime, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { asc, eq } from "drizzle-orm"
import { testEffect } from "./lib/effect"

let requests: LLMRequest[] = []
let streamOptions: (StreamOptions | undefined)[] = []
let rejection: "context-overflow" | "payload-too-large" | undefined
beforeEach(() => {
  requests = []
  streamOptions = []
  rejection = undefined
})
afterEach(() => {
  rejection = undefined
})

const model = LanguageModel.make({
  id: "summary-model",
  provider: "test",
  route: OpenAIChat.route,
})
const cost = [
  {
    input: Money.USDPerMillionTokens.make(1),
    output: Money.USDPerMillionTokens.make(2),
    cache: {
      read: Money.USDPerMillionTokens.make(0.1),
      write: Money.USDPerMillionTokens.make(0.5),
    },
  },
]
const client = Layer.mock(LLMClient.Service)({
  stream: (request: LLMRequest, options?: StreamOptions) => {
    requests.push(request)
    streamOptions.push(options)
    if (rejection) {
      const classification = rejection
      rejection = undefined
      return Stream.make(LLMEvent.providerError({ message: "Compaction request is too large", classification }))
    }
    return Stream.make(
      LLMEvent.textDelta({ id: "summary", text: "## Objective\n- manual summary" }),
      LLMEvent.stepFinish({
        index: 0,
        reason: { normalized: "stop" },
        usage: {
          inputTokens: 15,
          outputTokens: 6,
          nonCachedInputTokens: 10,
          cacheReadInputTokens: 3,
          cacheWriteInputTokens: 2,
          reasoningTokens: 2,
        },
      }),
      LLMEvent.finish({
        reason: { normalized: "stop" },
      }),
    )
  },
  generate: () => Effect.die("unused"),
})
const resolved = SessionRunnerModel.resolved(model, {
  capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
  cost,
  limit: { context: 200_000, output: 32_000 },
})
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionCompaction.node,
      SessionModelRequest.node,
      PluginHooks.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      llmClient.replace(client),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
    ],
  ),
)

test("compaction prompt preserves detailed work state and relevant files", () => {
  const prompt = SessionCompaction.buildPrompt(false)

  expect(prompt).toContain("## Work State")
  expect(prompt).toContain("### Completed")
  expect(prompt).toContain("### Active")
  expect(prompt).toContain("### Blocked")
  expect(prompt).toContain("## Relevant Files")
})

it.effect("compaction describes tool media without embedding base64", () =>
  Effect.gen(function* () {
    const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"
    const recent = yield* recentWithToolOutput(Session.ID.make("ses_tool_media"), [
      { type: "text", text: "Image read successfully" },
      {
        type: "file",
        uri: `data:image/png;base64,${base64}`,
        mime: "image/png",
        name: "pixel.png",
      },
    ])

    expect(recent).toContain("[Tool result]: Image read successfully\n[Attached image/png: pixel.png]")
    expect(recent).not.toContain(base64)
  }),
)

it.effect("compaction truncation does not split surrogate pairs", () =>
  Effect.gen(function* () {
    const prefix = "a".repeat(1_249)
    const split = yield* recentWithToolOutput(Session.ID.make("ses_truncate_split"), [
      { type: "text", text: `${prefix}😀suffix` },
    ])
    const whole = yield* recentWithToolOutput(Session.ID.make("ses_truncate_whole"), [
      { type: "text", text: "😀".repeat(1_250) },
    ])

    expect(split).toEndWith(`[Tool result]: ${prefix}😀\n[truncated]`)
    expect(whole).toEndWith(`[Tool result]: ${"😀".repeat(1_250)}`)
  }),
)

it.effect("summaries written before kept-message references keep their stored recent text", () =>
  Effect.gen(function* () {
    const id = Session.ID.make("ses_legacy_recent")
    yield* insertSession(id)
    yield* storeMessages(id, [textUser("Kept question")])
    const db = (yield* Database.Service).db
    // Stored before v2.1: the kept text sits in `recent`, with no reference.
    const legacy = {
      status: "completed" as const,
      reason: "auto" as const,
      summary: "## Objective\n- legacy",
      recent: "[User]: Kept question as flattened then",
      time: { created: 0 },
    }
    yield* db
      .insert(SessionMessageTable)
      .values({
        id: SessionMessage.ID.create(),
        session_id: id,
        type: "compaction",
        seq: 2,
        time_created: 0,
        data: legacy,
      })
      .run()
      .pipe(Effect.orDie)
    const store = yield* SessionStore.Service
    const [compaction] = yield* store.context(id)
    expect(compaction).toMatchObject({
      type: "compaction",
      metadata: { recent: "[User]: Kept question as flattened then" },
    })
    expect(compaction).not.toHaveProperty("recent")
  }),
)

it.effect("forks rebuild the recent text of a summary they copied", () =>
  Effect.gen(function* () {
    const parentID = Session.ID.make("ses_fork_recent_parent")
    const childID = Session.ID.make("ses_fork_recent_child")
    const session = yield* insertSession(parentID)
    const messages = [textUser("Earlier question"), textUser("Kept question")]
    yield* storeMessages(parentID, messages)
    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    const store = yield* SessionStore.Service
    const [parent] = yield* store.context(parentID)
    expect(parent).toMatchObject({ type: "compaction", metadata: { recent: "[User]: Kept question" } })

    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.Forked, {
      sessionID: childID,
      parentID,
      boundary: { type: "through", messageID: parent.id },
    })
    const [child] = yield* store.context(childID)
    expect(child).toMatchObject({ type: "compaction", metadata: { recent: "[User]: Kept question" } })
    expect(child.metadata?.keepID).not.toBe(parent.metadata?.keepID)
  }),
)

const textUser = (text: string) =>
  SessionMessage.User.make({
    id: SessionMessage.ID.create(),
    type: "user",
    text,
    time: { created: DateTime.makeUnsafe(0) },
  })

test("compaction prompt requires the checkpoint headings in order", () => {
  const prompt = SessionCompaction.buildPrompt(false)
  expect(prompt.match(/^#{2,3} .+$/gm)).toEqual([
    "## Objective",
    "## Requirements",
    "## Decisions",
    "## Work State",
    "### Completed",
    "### Active",
    "### Blocked",
    "## Next Move",
    "## Relevant Files",
    "## Important Context",
  ])
})

test("compaction update prompt rewrites legacy checkpoints only when asked", () => {
  const rewrite = "The existing checkpoint was written with an earlier format"
  expect(SessionCompaction.buildPrompt(true, true)).toContain(rewrite)
  expect(SessionCompaction.buildPrompt(true)).not.toContain(rewrite)
  expect(SessionCompaction.buildPrompt(false, true)).not.toContain(rewrite)
})

test("compaction prompts prohibit task execution", () => {
  for (const update of [false, true])
    expect(SessionCompaction.buildPrompt(update)).toContain("Do not continue the task or call tools")
})

it.effect("auto compaction estimates current content against the buffered prompt ceiling", () =>
  Effect.gen(function* () {
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_input_limit"))
    const input = (tokens: number, limit: { context: number; input?: number; output: number }) => ({
      session,
      model: SessionRunnerModel.resolved(model, {
        capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
        cost: [],
        limit,
      }),
      messages: [
        Schema.decodeUnknownSync(SessionMessage.Assistant)({
          id: SessionMessage.ID.make("msg_assistant"),
          type: "assistant",
          agent: Agent.defaultID,
          model: { id: "summary-model", providerID: "test" },
          content: [{ type: "text", text: "Done" }],
          tokens: { input: tokens, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, completed: 0 },
        }),
      ],
      agent: {
        id: Agent.defaultID,
        info: { ...Agent.Info.default(Agent.defaultID), system: "You are a helpful assistant." },
      },
      initial: "Project instructions.",
      tools: {
        definitions: [
          ToolDefinition.make({ name: "read", description: "Read files", inputSchema: { type: "object" } }),
        ],
        execute: () => Effect.die("unused"),
      },
    })
    // An automatic compaction that is not due is skipped.
    const due = (context: SessionContext.Loaded) =>
      compaction.compact({ reason: "auto", context }).pipe(Effect.map((outcome) => outcome.status !== "skipped"))

    // 85% of the input limit, which takes precedence over the context window.
    const inputLimited = { context: 400_000, input: 272_000, output: 128_000 }
    expect(yield* due(input(231_199, inputLimited))).toBe(false)
    expect(yield* due(input(231_200, inputLimited))).toBe(true)
    const native = (tokens: number, limit: { context: number; input?: number; output: number } = inputLimited) => {
      const selected = input(tokens, limit)
      return { ...selected, model: { ...selected.model, compaction: { type: "native" as const } } }
    }
    expect(yield* due(native(231_199))).toBe(false)
    expect(yield* due(native(231_200))).toBe(true)
    expect(yield* due(native(1_000_000, { context: 0, input: undefined, output: 0 }))).toBe(false)

    // The summary's 16k output limit is more than 15% of a 100k window, so it sets the ceiling.
    const contextLimited = { context: 100_000, output: 10_000 }
    expect(yield* due(input(83_999, contextLimited))).toBe(false)
    expect(yield* due(input(84_000, contextLimited))).toBe(true)

    // The reply limit does not lower the ceiling.
    const outputLimited = { context: 100_000, output: 30_000 }
    expect(yield* due(input(83_999, outputLimited))).toBe(false)
    expect(yield* due(input(84_000, outputLimited))).toBe(true)

    const assistant = input(89_000, contextLimited).messages[0]
    const tool = SessionMessage.AssistantTool.make({
      type: "tool",
      id: "call_read",
      name: "read",
      state: { status: "completed", input: {}, content: [{ type: "text", text: "x".repeat(4_000) }] },
      time: { created: DateTime.makeUnsafe(0) },
    })
    const grown = { ...input(89_000, contextLimited), messages: [{ ...assistant, content: [tool] }] }
    expect(SessionCompaction.estimateContext(grown)).toBe(90_000)
    expect(yield* due(grown)).toBe(true)

    const interrupted = { ...assistant, id: SessionMessage.ID.create(), tokens: undefined }
    expect(SessionCompaction.estimateContext({ ...grown, messages: [...grown.messages, interrupted] })).toBe(90_001)
    // Without provider usage, include 20 tokens for the system prompt, instructions, and tool definition.
    expect(SessionCompaction.estimateContext({ ...grown, messages: [interrupted] })).toBe(21)
    // Another provider's usage is not trusted either.
    const foreign = { ...assistant, model: { ...assistant.model, providerID: Provider.ID.make("other") } }
    expect(SessionCompaction.estimateContext({ ...grown, messages: [foreign] })).toBe(21)
    expect(
      SessionCompaction.estimateContext({
        ...grown,
        messages: [{ ...interrupted, tokens: input(0, contextLimited).messages[0].tokens }],
      }),
    ).toBe(21)

    const media = [
      { type: "file", mime: "image/png", uri: `data:image/png;base64,${"a".repeat(100_000)}` },
      { type: "file", mime: "application/pdf", uri: `data:application/pdf;base64,${"a".repeat(100_000)}` },
    ] as const
    const messages = [
      { ...assistant, content: [{ ...tool, state: { status: "completed" as const, input: {}, content: media } }] },
    ]
    expect(SessionCompaction.estimateContext({ ...grown, messages })).toBe(92_500)
    const user = Schema.decodeUnknownSync(SessionMessage.User)({
      id: SessionMessage.ID.create(),
      type: "user",
      text: "",
      files: media.map((file) => ({ mime: file.mime, data: "a".repeat(100_000), source: { type: "inline" } })),
      time: { created: 0 },
    })
    expect(SessionCompaction.estimateContext({ ...grown, messages: [...messages, user] })).toBe(96_000)
    for (const [modalities, tokens, fallback] of [
      [["text", "image"], 92_040, 1_520],
      [["text", "pdf"], 93_042, 2_021],
      [["text"], 89_082, 41],
    ] as const) {
      const selected = {
        ...grown,
        model: { ...grown.model, capabilities: { ...grown.model.capabilities, input: modalities } },
      }
      expect(SessionCompaction.estimateContext({ ...selected, messages: [...messages, user] })).toBe(tokens)
      expect(SessionCompaction.estimateContext({ ...selected, messages: [user] })).toBe(fallback + 20)
    }

    const checkpoint = Schema.decodeUnknownSync(SessionMessage.CompactionCompleted)({
      id: SessionMessage.ID.create(),
      type: "compaction",
      status: "completed",
      reason: "auto",
      summary: "x".repeat(400_000),
      time: { created: 0, completed: 0 },
    })
    expect(yield* due({ ...grown, messages: [checkpoint] })).toBe(false)
  }),
)

/** Seeds the global project plus one session row, returning the projected session. */
const insertSession = (id: Session.ID, overrides?: Partial<typeof SessionTable.$inferInsert>) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id,
        project_id: Project.ID.global,
        slug: id,
        directory: "/project",
        title: id,
        version: "test",
        ...overrides,
      })
      .run()
      .pipe(Effect.orDie)
    const store = yield* SessionStore.Service
    return yield* store
      .get(id)
      .pipe(Effect.flatMap((session) => (session ? Effect.succeed(session) : Effect.die(`session missing: ${id}`))))
  })

const loaded = (session: Session.Info, messages: readonly SessionMessage.Info[]) => ({
  session,
  messages,
  model: resolved,
  agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
  initial: "Session instructions",
  tools: { definitions: [], execute: () => Effect.die("Compaction must not execute tools") },
})

/** Opens the compaction's message as the runner does when it delivers `/compact`, then compacts. */
const compactManually = (
  session: Session.Info,
  messages: readonly SessionMessage.Info[],
  inputID = SessionMessage.ID.create(),
  context: SessionContext.Loaded = loaded(session, messages),
) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const compaction = yield* SessionCompaction.Service
    yield* bus.publish(SessionEvent.Compaction.Started, {
      sessionID: session.id,
      reason: "manual",
      inputID,
    })
    return yield* compaction.compact({ reason: "manual", context, inputID })
  })

/** Stores messages as the session's history so far, ahead of anything published next. */
const storeMessages = (sessionID: Session.ID, messages: readonly SessionMessage.Info[]) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(SessionMessageTable)
      .values(
        messages.map((message, index) => {
          const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
          return { id: SessionMessage.ID.make(id), session_id: sessionID, type, seq: index + 1, time_created: 0, data }
        }),
      )
      .run()
      .pipe(Effect.orDie)
    yield* Bus.reserveSequence(db, sessionID, messages.length)
  })

/** The recent text a manual compaction keeps when the latest exchange is one tool call with this output. */
const recentWithToolOutput = (id: Session.ID, content: SessionMessage.ToolStateCompleted["content"]) =>
  Effect.gen(function* () {
    const session = yield* insertSession(id)
    const user = (text: string) =>
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text,
        time: { created: DateTime.makeUnsafe(0) },
      })
    const assistant = Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model: { id: "summary-model", providerID: "test" },
      content: [
        {
          type: "tool",
          id: "call_read",
          name: "read",
          state: { status: "completed", input: {}, content },
          time: { created: 0 },
        },
      ],
      time: { created: 0, completed: 0 },
    })
    const messages = [user("Earlier question"), user("Read it"), assistant]
    yield* storeMessages(id, messages)
    expect(yield* compactManually(session, messages)).toEqual({
      status: "completed",
    })
    const store = yield* SessionStore.Service
    const stored = (yield* store.context(id))[0]
    return stored?.type === "compaction" && stored.status === "completed" ? stored.metadata?.recent : ""
  })

const completeToolOutput = `${"tool result ".repeat(180)}last tool result marker`

/** Two real exchanges, with a measured final response after the latest tool result. */
const structuredContext = (
  session: Session.Info,
  tokens = 10_000,
  limit: SessionRunnerModel.Resolved["limit"] = resolved.limit,
  earlierAnswer = "Earlier answer",
  toolOutput = completeToolOutput,
): SessionContext.Loaded => ({
  ...loaded(session, [
    SessionMessage.User.make({
      id: SessionMessage.ID.create(),
      type: "user",
      text: "Earlier request",
      time: { created: DateTime.makeUnsafe(0) },
    }),
    Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model: { id: "summary-model", providerID: "test" },
      content: [{ type: "text", text: earlierAnswer }],
      time: { created: 1, completed: 2 },
    }),
    SessionMessage.User.make({
      id: SessionMessage.ID.create(),
      type: "user",
      text: "Latest request",
      time: { created: DateTime.makeUnsafe(3) },
    }),
    Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model: { id: "summary-model", providerID: "test" },
      content: [
        { type: "reasoning", text: "Keep the final tool result in history.", time: { created: 4, completed: 5 } },
        {
          type: "tool",
          id: "call_full_history",
          name: "read",
          state: {
            status: "completed",
            input: { filePath: "/project/state.ts" },
            content: [{ type: "text", text: toolOutput }],
          },
          time: { created: 5, completed: 6 },
        },
      ],
      time: { created: 4, completed: 6 },
    }),
    Schema.decodeUnknownSync(SessionMessage.Assistant)({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: Agent.defaultID,
      model: { id: "summary-model", providerID: "test" },
      content: [{ type: "text", text: "Latest answer" }],
      tokens: { input: tokens, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 7, completed: 8 },
    }),
  ]),
  model: SessionRunnerModel.resolved(model, { capabilities: resolved.capabilities, cost, limit }),
  agent: {
    id: Agent.defaultID,
    info: { ...Agent.Info.default(Agent.defaultID), system: "Keep the active agent system prefix." },
  },
  initial: "Keep the initial project instructions.",
  tools: {
    definitions: [ToolDefinition.make({ name: "read", description: "Read files", inputSchema: { type: "object" } })],
    execute: () => Effect.die("Compaction must not execute tools"),
  },
})

const retainedLatestExchange = [
  "[User]: Latest request",
  [
    "[Assistant reasoning]: Keep the final tool result in history.",
    '[Assistant tool call]: read({"filePath":"/project/state.ts"})',
    `[Tool result]: ${completeToolOutput.slice(0, 1_250)}\n[truncated]`,
  ].join("\n"),
  "[Assistant]: Latest answer",
].join("\n\n")

for (const scenario of [
  "consumed tool images",
  "consumed user images",
  "unseen tool images",
  "unseen remote tool image",
  "unseen user image",
  "unfinished primary",
  "failed primary",
  "unknown finish",
  "below image budget",
  "automatic compaction disabled",
  "unsupported images",
  "native compaction",
] as const) {
  it.effect(`image byte compaction: ${scenario}`, () =>
    Effect.gen(function* () {
      const session = yield* insertSession(Session.ID.create())
      const context = structuredContext(session, 0)
      const data = "a".repeat(4 * 1024 * 1024)
      const images = Array.from({ length: scenario === "below image budget" ? 6 : 7 }, (_, index) => ({
        type: "file" as const,
        mime: "image/png",
        uri: `data:image/png;base64,${data}`,
        name: `image-${index}.png`,
      }))
      const messages = context.messages.map((message, index): SessionMessage.Info => {
        if (index === 2 && scenario === "consumed user images" && message.type === "user")
          return { ...message, files: images.map((image) => ({ mime: image.mime, data, source: { type: "inline" } })) }
        if (index === 3 && message.type === "assistant" && scenario !== "consumed user images")
          return {
            ...message,
            finish: "tool-calls",
            content: message.content.map(
              (part): SessionMessage.AssistantContent =>
                part.type === "tool"
                  ? {
                      ...part,
                      state: { status: "completed", input: {}, content: [{ type: "text", text: "Images" }, ...images] },
                    }
                  : part,
            ),
          }
        if (index === 4 && message.type === "assistant")
          return {
            ...message,
            finish: scenario === "unknown finish" ? "unknown" : "stop",
            error:
              scenario === "failed primary"
                ? { type: "provider.invalid-request", message: "The primary response failed" }
                : undefined,
            tokens: undefined,
            time: scenario === "unfinished primary" ? { created: message.time.created } : message.time,
          }
        return message
      })
      if (scenario === "unseen tool images") messages.pop()
      if (scenario === "unseen remote tool image")
        messages.push(
          Schema.decodeUnknownSync(SessionMessage.Assistant)({
            id: SessionMessage.ID.create(),
            type: "assistant",
            agent: Agent.defaultID,
            model: { id: "summary-model", providerID: "test" },
            finish: "tool-calls",
            content: [
              {
                type: "tool",
                id: "read_remote",
                name: "read",
                time: { created: 9 },
                state: {
                  status: "completed",
                  input: {},
                  content: [{ type: "file", mime: "image/png", uri: "https://fixture.invalid/new.png" }],
                },
              },
            ],
            time: { created: 9, completed: 10 },
          }),
        )
      if (scenario === "unseen user image")
        messages.push(
          Schema.decodeUnknownSync(SessionMessage.User)({
            id: SessionMessage.ID.create(),
            type: "user",
            text: "Inspect this newest image first",
            files: [{ mime: "image/png", data: "aGVsbG8=", source: { type: "inline" } }],
            time: { created: 9 },
          }),
        )
      const compaction = yield* SessionCompaction.Service
      if (scenario === "automatic compaction disabled")
        yield* compaction.transform((editor) => editor.configure({ auto: false }))
      const current = {
        ...context,
        messages,
        model:
          scenario === "unsupported images"
            ? { ...context.model, capabilities: { ...context.model.capabilities, input: ["text"] } }
            : scenario === "native compaction"
              ? { ...context.model, compaction: { type: "native" as const } }
              : context.model,
      }
      const consumesImages = scenario === "consumed tool images" || scenario === "consumed user images"
      expect(yield* compaction.compact({ reason: "auto", context: current })).toEqual({
        status: consumesImages ? "completed" : "skipped",
      })
      expect(requests).toHaveLength(consumesImages ? 1 : 0)
      if (consumesImages) {
        const base = SessionModelRequest.baseTranscript({ ...current, agent: current.agent.info })
        expect(requests[0]?.messages.slice(0, -1)).toEqual(base.messages)
        expect(requests[0]?.system).toEqual(base.system)
        const store = yield* SessionStore.Service
        expect(
          yield* compaction.compact({
            reason: "auto",
            context: { ...current, messages: yield* store.context(session.id) },
          }),
        ).toEqual({ status: "skipped" })
        expect(requests).toHaveLength(1)
      }
    }),
  )
}

it.effect("manual compaction appends its prompt to the complete structured history", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_full_history_manual"))
    const context = structuredContext(session)
    yield* storeMessages(session.id, context.messages)
    const base = SessionModelRequest.baseTranscript({ ...context, agent: context.agent.info })
    const hooks = yield* PluginHooks.Service
    let preparations = 0
    yield* hooks.register("session", "compaction", () => Effect.sync(() => preparations++))

    expect(yield* compactManually(session, context.messages, SessionMessage.ID.create(), context)).toEqual({
      status: "completed",
    })

    expect(requests).toHaveLength(1)
    expect(preparations).toBe(1)
    expect(requests[0]?.messages).toEqual([...base.messages, Message.user(SessionCompaction.buildPrompt(false))])
    expect(requests[0]?.system).toEqual(base.system)
    expect(requests[0]?.tools).toEqual(context.tools.definitions)
    expect(requests[0]?.generation).toEqual(GenerationOptions.make({ maxTokens: 30_000 }))
    expect(requests[0]?.messages.flatMap((message) => message.content)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "reasoning", text: "Keep the final tool result in history." }),
        expect.objectContaining({ type: "tool-call", name: "read", input: { filePath: "/project/state.ts" } }),
        expect.objectContaining({ type: "tool-result", result: { type: "text", value: completeToolOutput } }),
      ]),
    )
    const store = yield* SessionStore.Service
    expect(yield* store.context(session.id)).toMatchObject([
      {
        type: "compaction",
        status: "completed",
        summary: "## Objective\n- manual summary",
        metadata: { keepID: context.messages[2].id, recent: retainedLatestExchange },
      },
    ])
  }),
)

for (const scenario of [
  {
    name: "keeps full history at the Qwen automatic threshold",
    reason: "auto",
    tokens: 417_792,
    limit: { context: 491_520, output: 32_768 },
    full: true,
    // Locally about 448k tokens: above the 85% ceiling, inside the full-history allowance.
    earlierAnswer: "Earlier answer\n" + "x".repeat(1_790_000),
    output: 32_000,
  },
  {
    name: "uses older history above the Qwen full-history allowance",
    reason: "auto",
    tokens: 475_521,
    limit: { context: 491_520, output: 32_768 },
    full: false,
    latestSize: 1_902_084,
    output: 32_000,
  },
  {
    name: "reserves room for the summary prompt at the full-history boundary",
    reason: "auto",
    tokens: 475_000,
    limit: { context: 491_520, output: 32_768 },
    full: false,
    latestSize: 1_898_000,
    output: 32_000,
  },
  {
    name: "uses older history after an explicit overflow despite full-history headroom",
    reason: "overflow",
    tokens: 442_368,
    limit: { context: 491_520, output: 32_768 },
    full: false,
    output: 32_000,
  },
  {
    name: "keeps full history below a separate input limit",
    reason: "auto",
    tokens: 360_000,
    limit: { context: 491_520, input: 400_000, output: 32_768 },
    full: true,
    latestSize: 1_400_000,
    output: 32_000,
  },
  {
    name: "uses older history above a separate input limit",
    reason: "auto",
    tokens: 400_001,
    limit: { context: 491_520, input: 400_000, output: 32_768 },
    full: false,
    latestSize: 1_600_004,
    output: 32_000,
  },
  {
    name: "keeps the summary output allowance when a smaller context cannot fit full history",
    reason: "auto",
    tokens: 190_000,
    limit: { context: 200_000, output: 32_000 },
    full: false,
    latestSize: 760_000,
    output: 30_000,
  },
] as const) {
  it.effect(`compaction ${scenario.name}`, () =>
    Effect.gen(function* () {
      requests = []
      const session = yield* insertSession(Session.ID.create())
      const history = structuredContext(
        session,
        scenario.tokens,
        scenario.limit,
        "earlierAnswer" in scenario ? scenario.earlierAnswer : undefined,
      )
      // Upstream sizes the actual prepared request, so exercise the boundary with real transcript text too.
      const latest =
        "latestSize" in scenario && scenario.latestSize !== undefined
          ? `Latest request ${"x".repeat(scenario.latestSize)}`
          : "Latest request"
      const context = {
        ...history,
        messages: history.messages.map((message) =>
          message.type === "user" && message.text === "Latest request" ? { ...message, text: latest } : message,
        ),
      }
      yield* storeMessages(session.id, context.messages)
      const base = SessionModelRequest.baseTranscript({
        ...context,
        agent: context.agent.info,
        messages: scenario.full ? context.messages : context.messages.slice(0, 2),
      })
      expect(SessionCompaction.estimateContext(context)).toBe(scenario.tokens)
      const compaction = yield* SessionCompaction.Service
      expect(yield* compaction.compact({ reason: scenario.reason, context })).toEqual({ status: "completed" })

      expect(requests).toHaveLength(1)
      expect(requests[0]?.messages).toEqual([...base.messages, Message.user(SessionCompaction.buildPrompt(false))])
      expect(requests[0]?.system).toEqual(base.system)
      expect(requests[0]?.tools).toEqual(context.tools.definitions)
      expect(requests[0]?.generation).toEqual(GenerationOptions.make({ maxTokens: scenario.output }))
      const store = yield* SessionStore.Service
      expect(yield* store.context(session.id)).toMatchObject([
        {
          type: "compaction",
          status: "completed",
          metadata: { keepID: context.messages[2].id, recent: retainedLatestExchange.replace("Latest request", latest) },
        },
      ])
    }),
  )
}

for (const failure of ["context-overflow", "payload-too-large", "local estimate"] as const) {
  it.effect(`compaction tries the unchanged older prefix before flattening after ${failure}`, () =>
    Effect.gen(function* () {
      const session = yield* insertSession(Session.ID.create())
      const previous = Schema.decodeUnknownSync(SessionMessage.CompactionCompleted)({
        id: SessionMessage.ID.create(),
        type: "compaction",
        status: "completed",
        reason: "auto",
        summary: "## Objective\n- Preserve the prior checkpoint marker.",
        metadata: { recent: "[User]: Prior retained question\n[Assistant]: Prior retained answer" },
        time: { created: 0, completed: 0 },
      })
      const history = structuredContext(
        session,
        failure === "local estimate" ? 10_000 : 442_368,
        failure === "local estimate"
          ? { context: 20_000, output: 8_000 }
          : { context: 491_520, output: 32_768 },
      )
      // Only the newest exchange is locally oversized; the original older prefix still fits.
      const latest = failure === "local estimate" ? `Latest request ${"x".repeat(80_000)}` : "Latest request"
      const context = {
        ...history,
        messages: [
          previous,
          ...history.messages.map((message) =>
            message.type === "user" && message.text === "Latest request" ? { ...message, text: latest } : message,
          ),
        ],
      }
      const full = SessionModelRequest.baseTranscript({ ...context, agent: context.agent.info })
      yield* storeMessages(session.id, context.messages)
      const older = SessionModelRequest.baseTranscript({
        ...context,
        agent: context.agent.info,
        messages: context.messages.slice(0, 3),
      })
      const prompt = Message.user(SessionCompaction.buildPrompt(true))
      const hooks = yield* PluginHooks.Service
      let preparations = 0
      yield* hooks.register("session", "compaction", (event) =>
        Effect.sync(() => {
          preparations++
          expect(event.messages).toEqual(full.messages)
        }),
      )
      // Upstream prepares once, then takes the older prefix from that same hooked request and HTTP wrapper.
      yield* hooks.register("session", "http.request", () => Effect.void)
      rejection = failure === "local estimate" ? undefined : failure

      expect(yield* compactManually(session, context.messages, SessionMessage.ID.create(), context)).toEqual({
        status: "completed",
      })

      expect(preparations).toBe(1)
      expect(requests).toHaveLength(failure === "local estimate" ? 1 : 2)
      if (failure !== "local estimate") {
        expect(requests[0]?.messages).toEqual([...full.messages, prompt])
        expect(streamOptions[0]?.http).toBeFunction()
        expect(streamOptions[1]?.http).toBeFunction()
        expect(streamOptions[1]?.http).toBe(streamOptions[0]?.http)
      }
      const successful = requests.at(-1)
      expect(successful?.messages).toEqual([...older.messages, prompt])
      expect(successful?.messages[0]).toEqual(full.messages[0])
      expect(JSON.stringify(successful?.messages)).not.toContain("Latest request")
      for (const request of requests) {
        expect(request.system).toEqual(full.system)
        expect(request.tools).toEqual(context.tools.definitions)
      }
      const store = yield* SessionStore.Service
      expect(yield* store.context(session.id)).toMatchObject([
        {
          type: "compaction",
          status: "completed",
          summary: "## Objective\n- manual summary",
          metadata: { keepID: context.messages[3].id, recent: retainedLatestExchange.replace("Latest request", latest) },
        },
      ])
    }),
  )
}

it.effect("one-exchange compaction does not retry an identical older prefix after overflow", () =>
  Effect.gen(function* () {
    const session = yield* insertSession(Session.ID.create())
    const history = structuredContext(
      session,
      10_000,
      resolved.limit,
      "Earlier answer",
      "large tool result ".repeat(2_000),
    )
    const context = { ...history, messages: history.messages.slice(2) }
    const base = SessionModelRequest.baseTranscript({ ...context, agent: context.agent.info })
    const hooks = yield* PluginHooks.Service
    let preparations = 0
    yield* hooks.register("session", "compaction", () => Effect.sync(() => preparations++))
    rejection = "context-overflow"

    expect(yield* compactManually(session, context.messages, SessionMessage.ID.create(), context)).toEqual({
      status: "completed",
    })

    expect(preparations).toBe(1)
    expect(requests).toHaveLength(2)
    expect(requests[0]?.messages).toEqual([...base.messages, Message.user(SessionCompaction.buildPrompt(false))])
    expect(requests[1]?.messages).not.toEqual(requests[0]?.messages)
    expect(JSON.stringify(requests[1]?.messages)).toContain("[truncated]")
    const store = yield* SessionStore.Service
    const stored = yield* store.context(session.id)
    expect(stored).toMatchObject([{ type: "compaction", status: "completed" }])
    expect(stored[0].metadata?.keepID).toBeUndefined()
    expect(stored[0].metadata?.recent ?? "").toBe("")
  }),
)

it.effect("manual compaction summarizes short context instead of no-op", () =>
  Effect.gen(function* () {
    requests = []
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const sessionID = Session.ID.make("ses_manual_compaction")
    const parentID = Session.ID.make("ses_manual_compaction_parent")
    const userMessage = {
      id: SessionMessage.ID.create(),
      type: "user" as const,
      text: "Manual compaction should include this short conversation.",
      skills: [
        {
          id: Skill.ID.make("effect"),
          name: Skill.Name.make("Effect"),
          text: "Use Effect services and generators.",
        },
      ],
      time: { created: DateTime.makeUnsafe(0) },
    }
    const session = yield* insertSession(sessionID, { parent_id: parentID })
    const hooks = yield* PluginHooks.Service
    let hooked = 0
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        hooked = event.messages.length
        expect(JSON.stringify(event.messages)).not.toContain("Summarize only what")
      }),
    )
    const messages = [
      userMessage,
      SessionMessage.Shell.make({
        id: SessionMessage.ID.create(),
        type: "shell",
        shellID: Shell.ID.make("sh_background"),
        status: "exited",
        command: "pwd",
        metadata: { background: true },
        output: { output: "display-only-output", cursor: 19, size: 19, truncated: false },
        time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) },
      }),
      SessionMessage.Synthetic.make({
        id: SessionMessage.ID.create(),
        type: "synthetic",
        text: "User shell pwd completed: /project",
        time: { created: DateTime.makeUnsafe(2) },
      }),
    ]

    const delta = yield* bus
      .subscribe(SessionEvent.Compaction.Delta)
      .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
    yield* Effect.yieldNow
    expect(yield* compactManually(session, messages, SessionMessage.ID.make("msg_manual_compaction"))).toEqual({
      status: "completed",
    })
    expect(Array.from(yield* Fiber.join(delta)).map((event) => event.data.text)).toEqual([
      "## Objective\n- manual summary",
    ])

    expect(requests).toHaveLength(1)
    expect(requests[0]?.promptCacheKey).toBe(parentID)
    expect(requests[0]?.http?.headers).toEqual({
      "x-opencode-session-id": session.id,
      "x-opencode-parent-session-id": parentID,
      "x-session-affinity": parentID,
      "X-Session-Id": parentID,
      "x-parent-session-id": parentID,
      "User-Agent": App.useragent(App.make()),
      "x-opencode-project": Project.ID.global,
      "x-opencode-session": parentID,
      "x-opencode-client": "opencode",
    })
    expect(requests[0]?.generation).toEqual(GenerationOptions.make({ maxTokens: 30_000 }))
    expect(JSON.stringify(requests[0]?.messages)).toContain("Manual compaction should include this short conversation.")
    expect(JSON.stringify(requests[0]?.messages)).toContain("Use Effect services and generators.")
    expect(JSON.stringify(requests[0]?.messages)).toContain("User shell pwd completed: /project")
    expect(requests[0]?.messages).toHaveLength(hooked + 1)
    expect(JSON.stringify(requests[0]?.messages.at(-1))).toContain("Summarize only what")
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("display-only-output")
    // The compaction message carries its own request usage so clients can show what compacting cost.
    expect(yield* store.context(sessionID)).toMatchObject([
      {
        type: "compaction",
        reason: "manual",
        summary: "## Objective\n- manual summary",
        cost: 0.0000233,
        tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 2 } },
      },
    ])
    expect(yield* store.get(sessionID)).toMatchObject({
      cost: 0.0000233,
      tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 2 } },
    })
    expect(
      yield* db
        .select({ type: EventTable.type })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .orderBy(asc(EventTable.seq))
        .all()
        .pipe(Effect.orDie),
    ).toEqual([
      { type: Bus.versionedType(SessionEvent.Compaction.Started.type, 1) },
      { type: Bus.versionedType(SessionEvent.UsageRecorded.type, 1) },
      { type: Bus.versionedType(SessionEvent.Compaction.Ended.type, 1) },
    ])
  }),
)

it.effect("summary updates include the retained tail in compaction hooks and the model request", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_compaction_full_update"))
    const messages = [
      SessionMessage.CompactionCompleted.make({
        id: SessionMessage.ID.create(),
        type: "compaction",
        status: "completed",
        reason: "auto",
        summary: "## Objective\n- Previous objective",
        metadata: { recent: "[User]: Previous exact request" },
        time: { created: DateTime.makeUnsafe(0) },
      }),
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "The latest request supersedes the previous objective.",
        time: { created: DateTime.makeUnsafe(1) },
      }),
    ]
    const context = loaded(session, messages)
    const expected = SessionModelRequest.baseTranscript({ ...context, agent: context.agent.info }).messages
    const hooks = yield* PluginHooks.Service
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        expect(event.messages).toEqual(expected)
      }),
    )

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].messages.slice(0, -1)).toEqual(expected)
    expect(requests[0].messages.at(-1)?.content).toEqual([{ type: "text", text: SessionCompaction.buildPrompt(true) }])
    const store = yield* SessionStore.Service
    expect(yield* store.context(session.id)).toMatchObject([
      { type: "compaction", metadata: { keepID: messages[1].id } },
    ])
  }),
)

it.effect("summary compaction past the ceiling keeps the conversation unchanged while the window fits", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_compaction_near_window"))
    // About 182k estimated tokens: past the 170k ceiling, within the 184k left after reserving room for the summary.
    const messages = ["first", "second"].map((label) =>
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: `${label} ${"x".repeat(364_000)}`,
        time: { created: DateTime.makeUnsafe(0) },
      }),
    )

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0].messages).toHaveLength(3)
    expect(requests[0].messages[0].content).toEqual([{ type: "text", text: messages[0].text }])
    expect(requests[0].generation?.maxTokens).toBeLessThan(20_000)
  }),
)

it.effect(
  "summary compaction sends the history before the tail unchanged when the whole conversation does not fit",
  () =>
    Effect.gen(function* () {
      requests = []
      const session = yield* insertSession(Session.ID.make("ses_compaction_older_fallback"))
      // About 190k estimated tokens in total, past the 184k left for the summary. The 160k before the retained
      // 30k latest exchange fits the 170k ceiling.
      const messages = [
        ["older", 640_000],
        ["latest", 120_000],
      ].map(([label, size]) =>
        SessionMessage.User.make({
          id: SessionMessage.ID.create(),
          type: "user",
          text: `${label} ${"x".repeat(Number(size))}`,
          time: { created: DateTime.makeUnsafe(0) },
        }),
      )

      expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
      expect(requests).toHaveLength(1)
      expect(requests[0].messages).toHaveLength(2)
      expect(requests[0].messages[0].content).toEqual([{ type: "text", text: messages[0].text }])
      expect(requests[0].messages[1].content).toEqual([{ type: "text", text: SessionCompaction.buildPrompt(false) }])
    }),
)

it.effect("compaction lowers the output limit when it sends a request it could not shrink", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_unshrinkable_compaction"))
    // One exchange estimated at 250k tokens, past the 200k window, so no older exchange can be dropped.
    const messages = [
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "x".repeat(1_000_000),
        time: { created: DateTime.makeUnsafe(0) },
      }),
    ]

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.generation).toEqual(GenerationOptions.make({ maxTokens: 1_024 }))
  }),
)

it.effect("compaction keeps the output limit for a request that fits its target", () =>
  Effect.gen(function* () {
    requests = []
    const session = yield* insertSession(Session.ID.make("ses_fitting_compaction"))
    // About 160k estimated tokens, under the 170k target, leaving 40k of the 200k window.
    const messages = [
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "x".repeat(640_000),
        time: { created: DateTime.makeUnsafe(0) },
      }),
    ]

    expect(yield* compactManually(session, messages)).toEqual({ status: "completed" })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.generation).toEqual(GenerationOptions.make({ maxTokens: 30_000 }))
  }),
)

it.effect("compaction hooks can supply the summary instead of the model", () =>
  Effect.gen(function* () {
    requests = []
    const db = (yield* Database.Service).db
    const hooks = yield* PluginHooks.Service
    const store = yield* SessionStore.Service
    const sessionID = Session.ID.make("ses_hooked_compaction")
    const session = yield* insertSession(sessionID)
    const messages = [
      {
        id: SessionMessage.ID.create(),
        type: "user" as const,
        text: "Hooked compaction should see this conversation.",
        time: { created: DateTime.makeUnsafe(0) },
      },
    ]
    let contexts = 0
    yield* hooks.register("session", "context", () => Effect.sync(() => contexts++))
    yield* hooks.register("session", "compaction", (event) =>
      Effect.sync(() => {
        expect(event.sessionID).toBe(sessionID)
        expect(event.agent).toBe(Agent.defaultID)
        expect(JSON.stringify(event.messages)).toContain("Hooked compaction should see this conversation.")
        event.result = { summary: "## Objective\n- hooked summary" }
      }),
    )

    expect(yield* compactManually(session, messages, SessionMessage.ID.make("msg_hooked_compaction"))).toEqual({
      status: "completed",
    })

    expect(contexts).toBe(0)
    expect(requests).toEqual([])
    expect(yield* store.context(sessionID)).toMatchObject([
      { type: "compaction", reason: "manual", summary: "## Objective\n- hooked summary" },
    ])
    expect(
      yield* db
        .select({ type: EventTable.type })
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .orderBy(asc(EventTable.seq))
        .all()
        .pipe(Effect.orDie),
    ).toEqual([
      { type: Bus.versionedType(SessionEvent.Compaction.Started.type, 1) },
      { type: Bus.versionedType(SessionEvent.Compaction.Ended.type, 1) },
    ])
  }),
)

it.effect("native compaction fails without a model call on a route that cannot compact", () =>
  Effect.gen(function* () {
    requests = []
    const compaction = yield* SessionCompaction.Service
    const session = yield* insertSession(Session.ID.make("ses_native_unsupported"))
    const messages = [
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "Compact this natively.",
        time: { created: DateTime.makeUnsafe(0) },
      }),
    ]
    expect(
      yield* compaction.compact({
        reason: "manual",
        context: { ...loaded(session, messages), model: { ...resolved, compaction: { type: "native" } } },
        inputID: SessionMessage.ID.create(),
      }),
    ).toEqual({
      status: "failed",
      error: {
        type: "provider.unsupported-operation",
        message: "Native compaction is not supported for test/openai-chat",
      },
    })
    expect(requests).toHaveLength(0)
  }),
)

it.effect("forked session compaction reuses the fork root prompt cache key", () =>
  Effect.gen(function* () {
    requests = []
    const sessionID = Session.ID.make("ses_fork_compaction")
    const rootID = Session.ID.make("ses_fork_compaction_root")
    const session = yield* insertSession(sessionID, {
      fork_session_id: rootID,
      fork_boundary: { type: "before", messageID: SessionMessage.ID.create() },
    })
    const messages = [
      SessionMessage.User.make({
        id: SessionMessage.ID.create(),
        type: "user",
        text: "Summarize the forked conversation.",
        time: { created: DateTime.makeUnsafe(0) },
      }),
    ]
    expect(yield* compactManually(session, messages, SessionMessage.ID.make("msg_fork_compaction"))).toEqual({
      status: "completed",
    })

    expect(requests).toHaveLength(1)
    expect(requests[0]?.promptCacheKey).toBe(rootID)
  }),
)
