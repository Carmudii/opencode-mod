import type { SessionMessageInfo } from "@opencode/client/promise"
import { createComputed, untrack, type Accessor } from "solid-js"
import { createTextRevealScheduler } from "../message/paced-markdown"
import type { Timeline } from "./projection"

export function createTimelineTextReveal(input: {
  sessionID: Accessor<string>
  active?: Accessor<boolean>
  messageByID: Accessor<ReadonlyMap<string, SessionMessageInfo>>
  contentEntries: typeof Timeline.contentEntries
  resolveContent: typeof Timeline.resolveContent
}) {
  const textRevealScheduler = createTextRevealScheduler(input.active)
  let history: Map<string, string> | undefined
  let historySession: string | undefined
  const revealed = new Set<string>()
  const liveMessages = new Set<string>()
  const liveParts = new Set<string>()
  createComputed(() => {
    const sessionID = input.sessionID()
    const messages = input.messageByID()

    if (historySession !== sessionID) {
      historySession = sessionID
      history = undefined
      revealed.clear()
      liveMessages.clear()
      liveParts.clear()
    }

    if (!textRevealScheduler.visible()) {
      // New rows and text-only updates received offscreen belong to the next history baseline.
      history = undefined
      liveMessages.clear()
      liveParts.clear()

      return
    }
    // Retain observed liveness when the first text and completion share one update.
    // Track structure and completion here, never the changing text of every part.

    messages.forEach((message) => {
      if (message.type === "compaction") {
        if (message.status === "running") liveParts.add(message.id)

        return
      }

      if (message.type !== "assistant") return

      if (message.time.completed === undefined) liveMessages.add(message.id)

      if (!liveMessages.has(message.id)) return
      input.contentEntries(message).forEach(({ id, content }) => {
        if (content.type !== "tool") liveParts.add(id)
      })
    })

    if (history || messages.size === 0) return
    history = untrack(
      () =>
        new Map(
          [...messages.values()].flatMap((message) =>
            message.type === "assistant"
              ? input.contentEntries(message).flatMap(({ id, content }) =>
                  content.type === "tool" ? [] : [[id, content.text] as const],
                )
              : message.type === "compaction" && message.status !== "failed"
                ? [[message.id, message.summary] as const]
                : [],
          ),
        ),
    )
  })

  const initialText = (key: string, text: string) => {
    // Virtualization and disclosure remounts show the current text without replaying it.
    if (revealed.has(key) || !textRevealScheduler.visible()) return { text, live: false }
    revealed.add(key)
    // A new row can mount before the structural observer records its first part.
    // Resolve it against the already observed live message even if that update also completed it.

    const live =
      liveParts.has(key) ||
      [...liveMessages].some((id) => input.resolveContent(input.messageByID().get(id), key) !== undefined)

    return { text: live ? (history?.get(key) ?? "") : text, live }
  }

  return { initialText, textRevealScheduler }
}
