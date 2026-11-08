import { createContext, createEffect, onCleanup, Show, untrack, useContext } from "solid-js"
import { createStore } from "solid-js/store"
import { createMediaQuery } from "@solid-primitives/media"
import {
  canRevealPacedText,
  createPacedTextState,
  DISPOSED_PACED_TEXT_EVENT,
  transitionPacedText,
  type PacedTextEvent,
} from "./paced-text-machine"
import { Markdown } from "../components/markdown"

/** A timeline owns the initial history independently of when its text rows become visible. */
export const TextRevealContext = createContext<(key: string, text: string) => { text: string; live: boolean }>()

export function PacedMarkdown(props: { text: string; cacheKey: string; streaming: boolean }) {
  const reduced = createMediaQuery("(prefers-reduced-motion: reduce)")
  const initialText = useContext(TextRevealContext)
  const initial = untrack(
    () => initialText?.(props.cacheKey, props.text) ?? { text: props.text, live: props.streaming },
  )
  let state = transitionPacedText(createPacedTextState(initial.text), { type: "sync", ...initial })
  const [view, setView] = createStore({ text: initial.text, pending: false })
  let frame: number | undefined
  let rendering: string | undefined

  const cancel = () => {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
  }

  const schedule = () => {
    if (frame !== undefined || rendering !== undefined || !canRevealPacedText(state)) return
    frame = requestAnimationFrame(() => {
      frame = undefined
      if (state.status !== "pacing") return
      dispatch({ type: "tick", attempt: state.attempt })
    })
  }

  const dispatch = (event: PacedTextEvent) => {
    const previous = state
    state = transitionPacedText(state, event)
    if (state.status === "disposed") return cancel()
    if (previous.status !== "disposed" && state.shown !== previous.shown) rendering = state.shown || undefined
    setView({ text: state.shown, pending: state.status === "pacing" })
    schedule()
  }

  createEffect(() => {
    const text = props.text
    if (reduced()) {
      cancel()
      rendering = undefined
      state = createPacedTextState(text)
      setView({ text, pending: false })
      return
    }
    dispatch({ type: "sync", text, live: props.streaming })
  })

  onCleanup(() => dispatch(DISPOSED_PACED_TEXT_EVENT))

  return (
    <Show when={view.text}>
      <Markdown
        class="markdown-character-reveal"
        text={view.text}
        cacheKey={props.cacheKey}
        streaming={props.streaming || view.pending}
        deferUntilReady
        onRendered={(text) => {
          // A slow worker must not merge several reveal steps into one visible jump.
          if (rendering !== text) return
          rendering = undefined
          schedule()
        }}
      />
    </Show>
  )
}
