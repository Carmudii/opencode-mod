import {
  canRevealPacedText,
  createPacedTextState,
  DISPOSED_PACED_TEXT_EVENT,
  transitionPacedText,
} from "@opencode/util/text-reveal"
import { useRenderer } from "@opentui/solid"
import { CodeRenderable, type Renderable } from "@opentui/core"
import { batch, createRenderEffect, createSignal, onCleanup, untrack } from "solid-js"

/** Presentation only: the received message remains authoritative and immediately available. */
export function createPacedText(input: {
  initial?: string
  text: () => string
  live: () => boolean
  enabled: () => boolean
  renderable: () => Renderable | undefined
}) {
  const renderer = useRenderer()
  const initial = input.initial ?? input.text()
  let state = transitionPacedText(createPacedTextState(initial), {
    type: "sync",
    text: initial,
    live: input.initial !== undefined || input.live(),
  })
  let frame: number | undefined
  let painting = false
  const waiting = new Set<Promise<void>>()
  const highlighted = new WeakMap<CodeRenderable, string>()
  const [shown, setShown] = createSignal(initial)
  const [streaming, setStreaming] = createSignal(input.live())

  function painted() {
    if (!painting || state.status === "disposed") return
    const node = input.renderable()
    if (node && !ready(node)) return
    painting = false
    renderer.off("frame", painted)
    publish()
  }

  function ready(node: Renderable): boolean {
    if (node.isDestroyed) return true
    // Parsed Markdown previews paint immediately. Fences wait for their async syntax result.
    if (node instanceof CodeRenderable && !node.drawUnstyledText && node.filetype) {
      if (node.isHighlighting) {
        const task = node.highlightingDone
        if (!waiting.has(task)) {
          const content = node.content
          waiting.add(task)
          const settled = () => {
            waiting.delete(task)
            if (!painting || node.isDestroyed) return
            highlighted.set(node, content)
            renderer.requestRender()
          }
          void task.then(settled, settled)
        }
        return false
      }
      if (node.plainText !== node.content && highlighted.get(node) !== node.content) {
        // Native hooks can start highlighting in the frame after the content changed.
        node.requestRender()
        return false
      }
    }
    return node.getChildren().every(ready)
  }

  function publish() {
    const current = state
    if (current.status === "disposed") return
    if (current.status === "synced") {
      painting = false
      renderer.off("frame", painted)
    }
    if (current.status === "pacing" && current.shown !== untrack(shown) && !painting) {
      painting = true
      renderer.on("frame", painted)
    }
    batch(() => {
      setShown(current.shown)
      // Keep the existing Markdown blocks in streaming mode until their visible tail drains.
      setStreaming(input.live() || current.status === "pacing")
    })
    if (!canRevealPacedText(state)) {
      if (frame !== undefined) renderer.cancelAnimationFrame(frame)
      frame = undefined
      return
    }
    if (frame !== undefined || painting) return
    frame = renderer.requestAnimationFrame(() => {
      frame = undefined
      if (state.status !== "pacing") return
      // A delayed/background frame still advances once; elapsed time never creates a catch-up dump.
      state = transitionPacedText(state, { type: "tick", attempt: state.attempt })
      publish()
    })
  }

  createRenderEffect(() => {
    const text = input.text()
    const live = input.live()
    state = input.enabled()
      ? transitionPacedText(state, { type: "sync", text, live })
      : createPacedTextState(text)
    publish()
  })
  onCleanup(() => {
    state = transitionPacedText(state, DISPOSED_PACED_TEXT_EVENT)
    if (frame !== undefined) renderer.cancelAnimationFrame(frame)
    frame = undefined
    painting = false
    renderer.off("frame", painted)
    waiting.clear()
  })

  return { shown, streaming }
}
