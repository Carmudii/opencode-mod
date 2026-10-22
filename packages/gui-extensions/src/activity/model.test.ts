import { expect, test } from "bun:test"
import type { SessionInfo, SessionMessageAssistant, SessionMessageInfo, ShellInfo } from "@opencode/client/promise"
import { activityRows } from "./model"
import { backgroundCandidates } from "./scheduler"

function session(id: string, parentID?: string): SessionInfo {
  return {
    id,
    parentID,
    projectID: "project",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
    location: { directory: "/workspace" },
  }
}

test("recursively lists descendants and keeps foreground shell identity when its process registers", () => {
  const message: SessionMessageAssistant = {
    id: "message",
    type: "assistant",
    agent: "build",
    model: { id: "test", providerID: "test" },
    time: { created: 1 },
    content: [
      {
        type: "tool",
        id: "tool",
        name: "shell",
        time: { created: 1, ran: 2 },
        state: { status: "running", input: { command: "build" }, metadata: { output: "compiling" } },
      },
    ],
  }

  const shell: ShellInfo = {
    id: "shell",
    status: "running",
    command: "build",
    cwd: "/workspace",
    shell: "sh",
    file: "/output",
    metadata: { sessionID: "grandchild" },
    time: { started: 2 },
  }

  const input = {
    root: "root",
    sessions: [session("grandchild", "child"), session("root"), session("child", "root")],
    messages: (id: string) => (id === "grandchild" ? [message] : []),
    shells: (): ShellInfo[] => [],
    terminals: [],
  }

  const before = activityRows(input)

  expect(before.map((row) => [row.key, row.depth])).toEqual([
    ["agent:root", 0],
    ["agent:child", 1],
    ["agent:grandchild", 2],
    ["tool:message:tool", 3],
  ])
  expect(before.at(-1)).toMatchObject({ mode: "foreground", output: "compiling", status: "running" })
  const part = message.content[0]

  if (part.type !== "tool" || part.state.status !== "running") throw new Error("invalid fixture")

  part.state.metadata.shellID = "shell"
  const after = activityRows({ ...input, shells: (id) => (id === "grandchild" ? [shell] : []) })

  expect(after.at(-1)).toMatchObject({ key: "tool:message:tool", id: "shell", mode: "foreground" })
  expect(after.filter((row) => row.kind === "shell")).toHaveLength(1)
  expect(backgroundCandidates([message])).toEqual([{ key: "message:tool:shell", started: 2 }])
  part.state.input.background = true
  expect(backgroundCandidates([message])).toEqual([])
})

test.each([
  { state: "completed", status: "completed" },
  { state: "cancelled", status: "killed" },
  { state: "error", status: "error" },
])(
  "retains a detached shell's $status outcome after the server removes it from the running list",
  ({ state, status }) => {
    const messages: SessionMessageInfo[] = [
      {
        id: "message",
        type: "assistant",
        agent: "build",
        model: { id: "test", providerID: "test" },
        time: { created: 1, completed: 3 },
        content: [
          {
            type: "tool",
            id: "tool",
            name: "shell",
            time: { created: 1, ran: 2, completed: 3 },
            state: {
              status: "completed",
              input: { command: "build" },
              content: [{ type: "text", text: "Moved to background" }],
              metadata: { shellID: "shell", status: "running" },
            },
          },
        ],
      },
    ]

    const input = {
      root: "root",
      sessions: [session("root")],
      messages: () => messages,
      shells: () => [],
      terminals: [],
    }

    expect(activityRows(input).at(-1)).toMatchObject({ mode: "background", status: "running", finished: undefined })
    messages.push({
      id: "notice",
      type: "synthetic",
      time: { created: 5 },
      text: "Build finished",
      metadata: { source: "shell", shellID: "shell", state },
    })
    expect(activityRows(input).at(-1)).toMatchObject({ key: "tool:message:tool", mode: "background", status })
  },
)
