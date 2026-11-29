import { expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client"
import { autoBackgroundCandidates } from "../src/util/auto-background-candidates"

function messages(name = "shell", state: Record<string, unknown> = {}) {
  return [
    {
      type: "assistant",
      id: "msg_latest",
      time: { created: 100 },
      agent: "code",
      model: { id: "fixture", providerID: "fixture" },
      content: [
        {
          type: "tool",
          id: "call_work",
          name,
          time: { created: 100, ran: 200 },
          state: { status: "running", input: {}, metadata: {}, ...state },
        },
      ],
    },
  ] as Extract<SessionMessageInfo, { type: "assistant" }>[]
}

test.each(["shell", "bash", "subagent", "task"])(
  "selects native backgroundable tool %s, including reconnects without progress metadata",
  (name) => {
    expect(autoBackgroundCandidates(messages(name))).toEqual([{ key: "msg_latest:call_work:", started: 200 }])
  },
)

test.each(["write", "edit", "read", "execute", "mcp_tool"])("does not auto-background unrelated tool %s", (name) => {
  expect(autoBackgroundCandidates(messages(name))).toEqual([])
})

test("ignores explicit background work and settled or unstarted calls", () => {
  for (const state of [
    { input: { background: true } },
    { status: "completed", metadata: { status: "running" }, content: [] },
    { status: "error", error: { message: "failed" } },
    { status: "streaming", input: "{}" },
  ])
    expect(autoBackgroundCandidates(messages("shell", state))).toEqual([])
})

test("late job registration changes the attempt key but output progress leaves it stable", () => {
  const first = autoBackgroundCandidates(messages())[0]!
  const ready = autoBackgroundCandidates(messages("shell", { metadata: { shellID: "sh_one" } }))[0]!
  expect(ready.key).not.toBe(first.key)
  expect(ready.started).toBe(first.started)
  expect(
    autoBackgroundCandidates(messages("shell", { metadata: { shellID: "sh_one", output: "more output" } }))[0],
  ).toEqual(ready)
})

test("targets only the latest unfinished assistant step", () => {
  const old = messages()
  const latest = messages("write")
  expect(autoBackgroundCandidates([...old, ...latest])).toEqual([])
  const done = messages()
  done[0]!.time.completed = 400
  expect(autoBackgroundCandidates(done)).toEqual([])
})
