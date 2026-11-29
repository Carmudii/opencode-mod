export type StreamCadenceState =
  | { readonly status: "idle" }
  | {
      readonly status: "running"
      readonly arrival: number
      readonly frame: number
      readonly rate: number
      readonly credit: number
      readonly budget: number
    }

export type StreamCadenceEvent =
  | { readonly type: "receive"; readonly at: number; readonly count: number }
  | { readonly type: "frame"; readonly at: number; readonly pending: number }
  | { readonly type: "reset" }

export const INITIAL_STREAM_CADENCE: StreamCadenceState = Object.freeze({ status: "idle" })

/** Track the incoming character rate with a short display buffer, independent of screen refresh rate. */
export function transitionStreamCadence(state: StreamCadenceState, event: StreamCadenceEvent): StreamCadenceState {
  if (event.type === "reset") return INITIAL_STREAM_CADENCE

  if (event.type === "receive") {
    if (event.count <= 0) return state

    if (state.status === "idle")
      return { status: "running", arrival: event.at, frame: event.at, rate: 0.06, credit: 0, budget: 0 }
    const elapsed = event.at - state.arrival

    if (elapsed <= 0) return state
    // Time-weighted samples keep several deltas delivered together from inventing an extreme rate.
    const weight = Math.min(1, elapsed / 200)
    const rate = state.rate + (event.count / elapsed - state.rate) * weight

    return { ...state, arrival: event.at, rate }
  }
  // Completion can expose a literal Markdown marker without receiving another source delta.

  if (state.status === "idle")
    return event.pending > 0
      ? { status: "running", arrival: event.at, frame: event.at, rate: 0.06, credit: 0, budget: 0 }
      : state

  if (event.at <= state.frame) return state
  // A paused renderer resumes with one normal frame's budget, never its accumulated wall time.
  const elapsed = Math.min(32, event.at - state.frame)
  const credit = Math.min(event.pending, state.credit + elapsed * Math.max(state.rate, event.pending / 80))
  const budget = Math.floor(credit)

  return { ...state, frame: event.at, credit: credit - budget, budget }
}
