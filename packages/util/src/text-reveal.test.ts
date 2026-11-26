import { describe, expect, test } from "bun:test"
import {
  canRevealPacedText,
  createPacedTextState,
  DISPOSED_PACED_TEXT_EVENT,
  transitionPacedText,
  type PacedTextState,
} from "./text-reveal.js"

function frame(state: PacedTextState) {
  return transitionPacedText(state, { type: "tick", attempt: state.status === "pacing" ? state.attempt : 0 })
}

function shown(state: PacedTextState) {
  if (state.status === "disposed") throw new Error("Disposed reveal has no displayed text")
  return state.shown
}

describe("character reveal", () => {
  test("20-character and 5-character arrivals share the same one-character frame cadence", () => {
    let state = createPacedTextState("")
    state = transitionPacedText(state, { type: "sync", text: "abcdefghijklmnopqrst", live: true })
    expect(shown(state)).toBe("")
    for (let index = 1; index <= 10; index++) {
      state = frame(state)
      expect(shown(state)).toBe("abcdefghijklmnopqrst".slice(0, index))
    }
    state = transitionPacedText(state, { type: "sync", text: "abcdefghijklmnopqrstuvwxy", live: true })
    expect(shown(state)).toBe("abcdefghij")
    state = transitionPacedText(state, { type: "sync", text: "abcdefghijklmnopqrstuvwxy", live: false })
    expect(shown(state)).toBe("abcdefghij")
    for (let index = 11; index <= 25; index++) {
      state = frame(state)
      expect(shown(state)).toBe("abcdefghijklmnopqrstuvwxy".slice(0, index))
    }
    expect(canRevealPacedText(state)).toBe(false)
    expect(frame(state)).toBe(state)
  })

  test("holds cross-delta graphemes until their boundary is known", () => {
    let state = createPacedTextState("")
    let text = ""
    const revealed: string[] = []
    for (const part of ["A", "\ud83d", "\udc69", "\u200d", "\ud83d", "\udcbb", "e", "\u0301", "Z"]) {
      text += part
      state = transitionPacedText(state, { type: "sync", text, live: true })
      while (canRevealPacedText(state)) {
        const previous = shown(state)
        state = frame(state)
        revealed.push(shown(state).slice(previous.length))
      }
    }
    expect(revealed).toEqual(["A", "👩‍💻", "é"])
    expect(shown(state)).toBe("A👩‍💻é")
    state = transitionPacedText(state, { type: "sync", text, live: false })
    state = frame(state)
    expect(shown(state)).toBe(text)
  })

  test("a larger frame budget preserves graphemes and the live tail", () => {
    const text = "A👩‍💻éZ"
    let state = transitionPacedText(createPacedTextState(""), { type: "sync", text, live: true })
    if (state.status !== "pacing") throw new Error("Missing live reveal")
    const attempt = state.attempt
    state = transitionPacedText(state, { type: "tick", attempt, count: 2 })
    expect(shown(state)).toBe("A👩‍💻")
    expect(transitionPacedText(state, { type: "tick", attempt, count: 100 })).toBe(state)
    if (state.status !== "pacing") throw new Error("Missing pending tail")
    state = transitionPacedText(state, { type: "tick", attempt: state.attempt, count: 100 })
    expect(shown(state)).toBe("A👩‍💻é")
    state = transitionPacedText(state, { type: "sync", text, live: false })
    if (state.status !== "pacing") throw new Error("Missing final character")
    state = transitionPacedText(state, { type: "tick", attempt: state.attempt, count: 100 })
    expect(shown(state)).toBe(text)
  })

  test("paces a final delta delivered in the same update as completion", () => {
    const live = transitionPacedText(createPacedTextState(""), { type: "sync", text: "", live: true })
    const completed = transitionPacedText(live, { type: "sync", text: "Final packet", live: false })
    expect(shown(completed)).toBe("")
    expect(shown(frame(completed))).toBe("F")
  })

  test("keeps mounted history immediate and unchanged deltas inert", () => {
    const text = "**Existing**\n\n```ts\nconst value = 1\n```"
    const history = createPacedTextState(text)
    expect(shown(history)).toBe(text)
    expect(transitionPacedText(history, { type: "sync", text, live: false })).toBe(history)
    expect(shown(transitionPacedText(history, { type: "sync", text: text + "\nHistory", live: false }))).toBe(
      text + "\nHistory",
    )
  })

  test("preserves exact Markdown and drains completion instead of dumping its backlog", () => {
    const text = "**Title**\n- `value`\n\n```ts\nconst message = '👩‍💻'\n```\n"
    let state = transitionPacedText(createPacedTextState(""), { type: "sync", text, live: true })
    state = frame(state)
    const previous = shown(state)
    state = transitionPacedText(state, { type: "sync", text, live: false })
    expect(shown(state)).toBe(previous)
    const segments = Array.from(
      new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text),
      (p) => p.segment,
    )
    for (let index = 2; index <= segments.length; index++) {
      state = frame(state)
      expect(shown(state)).toBe(segments.slice(0, index).join(""))
    }
    expect(shown(state)).toBe(text)
  })

  test("replacement invalidates scheduled frames and disposal cannot revive typing", () => {
    const pending = transitionPacedText(createPacedTextState(""), { type: "sync", text: "Old text", live: true })
    const replaced = transitionPacedText(frame(pending), { type: "sync", text: "New history", live: false })
    expect(shown(replaced)).toBe("New history")
    expect(transitionPacedText(replaced, { type: "tick", attempt: 1 })).toBe(replaced)
    const later = transitionPacedText(replaced, { type: "sync", text: "New history plus more", live: true })
    expect(transitionPacedText(later, { type: "tick", attempt: 1 })).toBe(later)
    const disposed = transitionPacedText(later, DISPOSED_PACED_TEXT_EVENT)
    expect(canRevealPacedText(disposed)).toBe(false)
    expect(frame(disposed)).toBe(disposed)
    expect(transitionPacedText(disposed, { type: "sync", text: "late delta", live: true })).toBe(disposed)
  })
})
