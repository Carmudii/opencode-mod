import type { SessionMessageInfo } from "@opencode/client"
import { canonicalToolName } from "./tool-display"

export function autoBackgroundCandidates(messages: readonly SessionMessageInfo[]) {
  const current = messages.findLast((message) => message.type === "assistant" && !message.time.completed)
  if (current?.type !== "assistant") return []
  return current.content.flatMap((part) => {
    if (part.type !== "tool" || part.state.status !== "running") return []
    const name = canonicalToolName(part.name)
    if (name !== "shell" && name !== "subagent") return []
    if (part.state.input.background === true) return []
    // Progress precedes registration of the blocking job. A late spawn gets a
    // fresh bounded attempt window; reconnects may have no ephemeral metadata.
    const job = part.state.metadata[name === "shell" ? "shellID" : "sessionID"]
    return [
      {
        key: `${current.id}:${part.id}:${typeof job === "string" ? job : ""}`,
        started: part.time.ran ?? part.time.created,
      },
    ]
  })
}
