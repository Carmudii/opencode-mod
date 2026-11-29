import { createContext, createEffect, onCleanup, onMount, Show, untrack, useContext } from "solid-js"
import { createStore } from "solid-js/store"
import { createMediaQuery } from "@solid-primitives/media"
import {
  canRevealPacedText,
  createPacedTextState,
  DISPOSED_PACED_TEXT_EVENT,
  transitionPacedText,
  type PacedTextEvent,
  type PacedTextState,
} from "./paced-text-machine"
import { Markdown } from "../components/markdown"
import { INITIAL_STREAM_CADENCE, transitionStreamCadence } from "./stream-cadence-machine"

type PendingReveal = {
  state: Exclude<PacedTextState, { status: "disposed" }>
  view: { text: string; length: number; pending: boolean }
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** A timeline owns the initial history independently of when its text rows become visible. */
export const TextRevealContext = createContext<(key: string, text: string) => { text: string; live: boolean }>()

export const TextRevealSchedulerContext = createContext<ReturnType<typeof createTextRevealScheduler>>()

/** Share the stream's character budget across parts, waiting for each Markdown renderer to paint. */
export function createTextRevealScheduler(active: () => boolean = () => true) {
  const [visibility, setVisibility] = createStore({ visible: true })
  const visible = () => active() && visibility.visible
  const parts = new Map<string, { pending: () => number; waiting: () => boolean; tick: (count: number) => void }>()
  const retained = new Map<string, PendingReveal>()
  let cadence = INITIAL_STREAM_CADENCE
  let frame: number | undefined

  const next = () => {
    if (!visible()) return

    for (const part of parts.values()) {
      if (part.waiting()) return

      if (part.pending()) return part
    }
  }

  const schedule = () => {
    if (frame !== undefined || !next()) return
    frame = requestAnimationFrame((at) => {
      frame = undefined
      const part = next()

      if (!part) return
      const previous = cadence
      cadence = transitionStreamCadence(cadence, { type: "frame", at, pending: part.pending() })

      if (cadence !== previous && cadence.status === "running" && cadence.budget) part.tick(cadence.budget)
      schedule()
    })
  }

  onMount(() => {
    const update = () => setVisibility("visible", document.visibilityState === "visible")
    update()
    document.addEventListener("visibilitychange", update)
    onCleanup(() => document.removeEventListener("visibilitychange", update))
  })
  createEffect(() => {
    if (visible()) return schedule()

    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    retained.clear()
    cadence = INITIAL_STREAM_CADENCE
  })
  onCleanup(() => {
    if (frame !== undefined) cancelAnimationFrame(frame)
    parts.clear()
    retained.clear()
  })

  return {
    visible,
    schedule,
    receive(count: number) {
      cadence = transitionStreamCadence(cadence, { type: "receive", at: performance.now(), count })
    },
    take(key: string) {
      const pending = visible() ? retained.get(key) : undefined
      retained.delete(key)

      return pending
    },
    retain(key: string, pending: PendingReveal) {
      if (!visible()) return
      retained.set(key, pending)
      // Only hand off within this reconciliation; scrolling back to history must still show it immediately.
      queueMicrotask(() => {
        if (retained.get(key) === pending) retained.delete(key)
      })
    },
    register(key: string, part: { pending: () => number; waiting: () => boolean; tick: (count: number) => void }) {
      parts.set(key, part)
      onCleanup(() => {
        // Keep the queue position when this part changes timeline row in the same reconciliation.
        queueMicrotask(() => {
          if (parts.get(key) === part) parts.delete(key)
          schedule()
        })
      })
    },
  }
}

export function PacedMarkdown(props: { text: string; cacheKey: string; streaming: boolean }) {
  const reduced = createMediaQuery("(prefers-reduced-motion: reduce)")
  const scheduler = useContext(TextRevealSchedulerContext) ?? createTextRevealScheduler()
  const retained = untrack(() => scheduler.take(props.cacheKey))
  const initialText = useContext(TextRevealContext)

  const initial = untrack(
    () =>
      (retained
        ? { text: retained.view.text, live: retained.state.live }
        : initialText?.(props.cacheKey, props.text)) ?? {
        text: props.text,
        live: props.streaming,
      },
  )
  // History first establishes a rendered-text baseline; subsequent targets use that same DOM-text coordinate space.

  let state: PacedTextState | { status: "history"; source: string; live: boolean } =
    retained?.state ??
    (initial.text
      ? { status: "history", source: initial.text, live: initial.live }
      : transitionPacedText(createPacedTextState(""), { type: "sync", text: "", live: initial.live }))

  const [view, setView] = createStore(
    retained?.view ?? { text: initial.text, pending: false, length: initial.text ? Infinity : 0 },
  )

  let rendering: number | undefined
  let renderedSource = ""
  scheduler.register(props.cacheKey, {
    pending: () =>
      state.status === "pacing" && canRevealPacedText(state)
        ? state.boundaries.length - state.next - Number(state.live)
        : 0,
    waiting: () => rendering !== undefined || untrack(() => view.text) !== renderedSource,
    tick: (count) => {
      if (state.status === "pacing") dispatch({ type: "tick", attempt: state.attempt, count })
    },
  })

  const dispatch = (event: PacedTextEvent) => {
    if (state.status === "history") return
    state = transitionPacedText(state, event)

    if (state.status === "disposed") return
    const pending = state.status === "pacing"
    const length = pending ? state.shown.length : Infinity

    if (length !== untrack(() => view.length) || pending !== untrack(() => view.pending)) {
      if (length !== untrack(() => view.length)) rendering = length
      setView({ length, pending })
    }

    scheduler.schedule()
  }

  createEffect(() => {
    const text = props.text
    const live = props.streaming

    if (state.status === "disposed") return

    if (!scheduler.visible()) {
      // A retained view is history when revisited, even if parsing finishes after it becomes visible again.
      state = text ? { status: "history", source: text, live: false } : createPacedTextState("")
      rendering = undefined
      setView({ text, length: Infinity, pending: false })

      return
    }

    if (state.status === "history") {
      setView("text", state.source)

      return
    }

    if (reduced()) {
      rendering = undefined
      state = createPacedTextState(state.status === "pacing" ? state.target : state.shown)
      setView({ text, length: Infinity, pending: false })
      scheduler.schedule()

      return
    }
    // Freeze the visible prefix before a new complete parse can reach the DOM.

    if (text !== untrack(() => view.text)) setView({ text, length: state.shown.length })

    if (!text) {
      dispatch({ type: "sync", text: "", live })
      rendering = undefined
      scheduler.schedule()

      return
    }
    // Keep observed liveness until the first parsed chunk arrives, even if completion arrived in the same batch.

    if (state.status === "pacing") dispatch({ type: "sync", text: state.target, live })
  })

  onCleanup(() => {
    if (
      state.status !== "disposed" &&
      state.status !== "history" &&
      (state.status === "pacing" || state.live) &&
      view.length !== Infinity
    )
      scheduler.retain(props.cacheKey, {
        state,
        view: { text: view.text, length: view.length, pending: view.pending },
      })
    dispatch(DISPOSED_PACED_TEXT_EVENT)
  })

  return (
    <Show when={view.text}>
      <Markdown
        class="markdown-character-reveal"
        text={view.text}
        reveal={view.length}
        cacheKey={props.cacheKey}
        streaming={props.streaming || view.pending}
        deferUntilReady
        onRendered={(source, text) => {
          if (state.status === "history" && source !== state.source) return
          const previousSource = renderedSource
          const changed = previousSource !== source
          renderedSource = source
          rendering = undefined
          // Ignore the parser's trailing formatting whitespace when holding an unfinished grapheme.
          const rendered = text.trimEnd()
          // A source delimiter or newline after the rendered tail already closes that grapheme. Keep provenance
          // live, but hold a non-visible boundary instead so a finished Markdown block has no delayed last letter.
          const target = rendered + (props.streaming && !source.endsWith(rendered.at(-1) ?? "") ? "\n" : "")

          if (!scheduler.visible()) {
            state = createPacedTextState(rendered)
            setView({ length: Infinity, pending: false })

            return
          }

          if (state.status === "history") {
            const baseline = state.live ? target : rendered
            state = transitionPacedText(createPacedTextState(baseline), {
              type: "sync",
              text: baseline,
              live: state.live,
            })
            setView({ text: props.text, length: props.text === source ? Infinity : baseline.length })
            scheduler.schedule()

            return
          }

          if (reduced()) {
            state = createPacedTextState(target)
            scheduler.schedule()

            return
          }

          if (changed && state.status !== "disposed") {
            const previous = (state.status === "pacing" ? state.target : state.shown).trimEnd()

            if (rendered.startsWith(previous))
              scheduler.receive(Array.from(segmenter.segment(rendered.slice(previous.length))).length)
          }

          if (state.status === "pacing" && source.startsWith(previousSource) && !target.startsWith(state.shown)) {
            // An appended reference or closing delimiter can reformat text already shown. Preserve the
            // cursor in the unchanged suffix instead of treating the whole parsed target as new history.
            const previous = state.target
            let prefix = 0

            while (prefix < previous.length && prefix < target.length && previous[prefix] === target[prefix]) prefix++
            let suffix = 0

            while (
              suffix < previous.length - prefix &&
              suffix < target.length - prefix &&
              previous[previous.length - suffix - 1] === target[target.length - suffix - 1]
            )
              suffix++

            const cursor =
              state.shown.length >= previous.length - suffix
                ? target.length - (previous.length - state.shown.length)
                : Math.min(state.shown.length, target.length - suffix)

            let length = 0

            for (const part of segmenter.segment(target)) {
              const end = part.index + part.segment.length

              if (end > cursor) break
              length = end
            }

            state = { status: "synced", shown: target.slice(0, length), attempts: state.attempt, live: true }
          }

          dispatch({ type: "sync", text: target, live: props.streaming })
        }}
      />
    </Show>
  )
}
