type Timer = ReturnType<typeof setTimeout>

export type AutoBackgroundSnapshot = {
  enabled: boolean
  delay: number
  blocked: boolean
  candidates: readonly { key: string; started: number }[]
}

type Candidate = {
  started: number
  attempts: number
  next: number
}

const RETRIES = [250, 750, 1_500]

/** One controller per session. Candidate keys identify tool/readiness episodes. */
export function createAutoBackground(options: {
  background: () => Promise<void>
  onError: (error: unknown) => void
  now?: () => number
  setTimer?: (callback: () => void, delay: number) => Timer
  clearTimer?: (timer: Timer) => void
}) {
  const now = options.now ?? Date.now
  const setTimer = options.setTimer ?? setTimeout
  const clearTimer = options.clearTimer ?? clearTimeout
  let candidates = new Map<string, Candidate>()
  let enabled = false
  let delay = 0
  let blocked = false
  let disposed = false
  let pending = false
  let timer: Timer | undefined

  const deadline = (candidate: Candidate) => Math.max(candidate.started + delay, candidate.next)

  function cancel() {
    if (timer === undefined) return
    clearTimer(timer)
    timer = undefined
  }

  function schedule() {
    cancel()
    if (disposed || !enabled || blocked || pending) return
    const next = Math.min(...Array.from(candidates.values(), deadline))
    if (!Number.isFinite(next)) return
    timer = setTimer(
      () => {
        timer = undefined
        void run()
      },
      Math.max(0, next - now()),
    )
  }

  async function run() {
    if (disposed || !enabled || blocked || pending) return
    const time = now()
    const ready = Array.from(candidates).filter(([, candidate]) => deadline(candidate) <= time)
    if (ready.length === 0) return schedule()
    pending = true
    for (const [, candidate] of ready) {
      candidate.attempts++
      candidate.next = Infinity
    }
    try {
      await options.background()
      // A 204 also means no eligible jobs. Retry only while the same episode remains,
      // spacing attempts from the response so a slow request cannot cause a burst.
      for (const [key, candidate] of ready) {
        if (candidates.get(key) !== candidate) continue
        const delay = RETRIES[candidate.attempts - 1]
        if (delay !== undefined) candidate.next = now() + delay
      }
    } catch (error) {
      // Leave these episodes exhausted after an API error; manual Ctrl+B stays available.
      if (!disposed) options.onError(error)
    } finally {
      pending = false
      schedule()
    }
  }

  return {
    update(snapshot: AutoBackgroundSnapshot) {
      if (disposed) return
      const cleared = blocked && !snapshot.blocked
      enabled = snapshot.enabled
      delay = snapshot.delay
      blocked = snapshot.blocked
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
      disposed = true
      cancel()
      candidates.clear()
    },
  }
}
