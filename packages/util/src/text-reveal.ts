/** Reveal whole graphemes using the client's frame budget; the default advances one at a time. */
export type PacedTextState =
  | { readonly status: "synced"; readonly shown: string; readonly attempts: number; readonly live: boolean }
  | {
      readonly status: "pacing"
      readonly shown: string
      readonly target: string
      readonly attempt: number
      readonly live: boolean
      readonly boundaries: readonly number[]
      readonly next: number
    }
  | { readonly status: "disposed" }

export type PacedTextEvent =
  | { readonly type: "sync"; readonly text: string; readonly live: boolean }
  | { readonly type: "tick"; readonly attempt: number; readonly count?: number }
  | { readonly type: "disposed" }

export const DISPOSED_PACED_TEXT_EVENT: PacedTextEvent = Object.freeze({ type: "disposed" })
export const DISPOSED_PACED_TEXT_STATE: PacedTextState = Object.freeze({ status: "disposed" })

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** Existing history is already visible; only subsequent live additions are animated. */
export function createPacedTextState(text: string): PacedTextState {
  return { status: "synced", shown: text, attempts: 0, live: false }
}

export function canRevealPacedText(state: PacedTextState) {
  // Hold the live tail: a later delta can extend it with a combining mark, surrogate or ZWJ.
  return state.status === "pacing" && state.next < state.boundaries.length - Number(state.live)
}

export function transitionPacedText(state: PacedTextState, event: PacedTextEvent): PacedTextState {
  if (state.status === "disposed") return state
  if (event.type === "disposed") return DISPOSED_PACED_TEXT_STATE

  if (event.type === "tick") {
    if (state.status !== "pacing" || event.attempt !== state.attempt || !canRevealPacedText(state)) return state
    const next = Math.min(state.boundaries.length - Number(state.live), state.next + (event.count ?? 1))
    if (next <= state.next) return state
    const end = state.boundaries[next - 1]!
    if (end === state.target.length)
      return { status: "synced", shown: state.target, attempts: state.attempt, live: state.live }
    return { ...state, shown: state.target.slice(0, end), next, attempt: state.attempt + 1 }
  }

  const text = event.text
  if (state.status === "synced" && text === state.shown)
    return state.live === event.live ? state : { ...state, live: event.live }
  if (state.status === "pacing" && text === state.target && event.live === state.live) return state

  // Replacements and historical updates are not new typing. They also invalidate any armed frame.
  if (
    !text.startsWith(state.shown) ||
    text.length <= state.shown.length ||
    (!event.live && state.status === "synced" && !state.live)
  ) {
    return {
      status: "synced",
      shown: text,
      attempts: state.status === "pacing" ? state.attempt : state.attempts,
      live: event.live,
    }
  }

  // A split UTF-16 pair is not a real boundary after the preceding cluster (notably after a ZWJ).
  const last = text.charCodeAt(text.length - 1)
  const end = event.live && last >= 0xd800 && last <= 0xdbff ? text.length - 1 : text.length
  const boundaries = Array.from(
    segmenter.segment(text.slice(state.shown.length, end)),
    (part) => state.shown.length + part.index + part.segment.length,
  )
  return {
    status: "pacing",
    shown: state.shown,
    target: text,
    attempt: state.status === "pacing" ? state.attempt : state.attempts + 1,
    live: event.live,
    boundaries,
    next: 0,
  }
}
