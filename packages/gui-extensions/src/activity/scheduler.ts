import type { SessionMessageInfo } from "@opencode/client/promise"
import { Predicate } from "effect"

export function backgroundDelay(value: number) {
  return Number.isInteger(value) && value >= 1 && value <= 3600 ? value : 5
}

export function backgroundCandidates(messages: readonly SessionMessageInfo[]) {
  const current = messages.findLast((message) => message.type === "assistant" && !message.time.completed)

  if (current?.type !== "assistant") return []

  return current.content.flatMap((part) => {
    if (part.type !== "tool" || part.state.status !== "running") return []

    if (!["shell", "bash", "subagent", "task"].includes(part.name) || part.state.input.background === true) return []

    const job = part.state.metadata[part.name === "shell" || part.name === "bash" ? "shellID" : "sessionID"]

    return [
      {
        key: `${current.id}:${part.id}:${Predicate.isString(job) ? job : ""}`,
        started: part.time.ran ?? part.time.created,
      },
    ]
  })
}

type Candidate = { started: number; attempts: number; next: number }

export type BackgroundSnapshot = {
  enabled: boolean
  delay: number
  blocked: boolean
  candidates: readonly { key: string; started: number }[]
}

/** One serialized request per session, with the TUI's bounded readiness retries and live delay changes. */
export function createBackgroundScheduler(input: { background(): Promise<void>; onError(): void }) {
  const state = { enabled: false, blocked: false, disposed: false, pending: false, delay: 5000 }
  let candidates = new Map<string, Candidate>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = (candidate: Candidate) => Math.max(candidate.started + state.delay, candidate.next)

  const cancel = () => {
    clearTimeout(timer)
    timer = undefined
  }

  const schedule = () => {
    cancel()

    if (state.disposed || !state.enabled || state.blocked || state.pending) return

    const next = Math.min(...Array.from(candidates.values(), deadline))

    if (!Number.isFinite(next)) return

    timer = setTimeout(() => void run(), Math.max(0, next - Date.now()))
  }

  const run = async () => {
    if (state.disposed || !state.enabled || state.blocked || state.pending) return

    const ready = Array.from(candidates).filter(([, candidate]) => deadline(candidate) <= Date.now())

    if (!ready.length) return schedule()

    state.pending = true
    ready.forEach(([, candidate]) => {
      candidate.attempts++
      candidate.next = Infinity
    })
    await input.background().then(
      () => {
        if (state.disposed) return

        ready.forEach(([key, candidate]) => {
          if (candidates.get(key) !== candidate) return

          const retry = [250, 750, 1500][candidate.attempts - 1]

          if (retry !== undefined) candidate.next = Date.now() + retry
        })
      },
      () => {
        if (!state.disposed) input.onError()
      },
    )
    state.pending = false
    schedule()
  }

  return {
    update(snapshot: BackgroundSnapshot) {
      if (state.disposed) return

      const cleared = state.blocked && !snapshot.blocked

      state.enabled = snapshot.enabled
      state.blocked = snapshot.blocked
      state.delay = backgroundDelay(snapshot.delay) * 1000
      candidates = new Map(
        snapshot.candidates.map((candidate) => {
          const previous = candidates.get(candidate.key)

          return [
            candidate.key,
            previous && previous.started === candidate.started && !cleared
              ? previous
              : { started: candidate.started, attempts: 0, next: candidate.started },
          ]
        }),
      )
      schedule()
    },
    dispose() {
      state.disposed = true
      cancel()
      candidates.clear()
    },
  }
}
