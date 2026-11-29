import {
  canRevealPacedText,
  createPacedTextState,
  DISPOSED_PACED_TEXT_EVENT,
  transitionPacedText,
} from "@opencode/util/text-reveal"
import { useRenderer } from "@opentui/solid"
import { CodeRenderable, ScrollBoxRenderable, type CliRenderer, type Renderable } from "@opentui/core"
import { batch, createRenderEffect, createSignal, onCleanup, untrack } from "solid-js"

type RevealStatus = "ready" | "painting" | "waiting"
const reveals = new WeakMap<CliRenderer, ReturnType<typeof createRevealQueue>>()
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** Presentation only: the received message remains authoritative and immediately available. */
export function createPacedText(input: {
  initial?: string
  text: () => string
  live: () => boolean
  enabled: () => boolean
  renderable: () => Renderable | undefined
  displayed?: (node: CodeRenderable) => boolean
  source?: () => string
}) {
  const renderer = useRenderer()
  const queue = reveals.get(renderer) ?? createRevealQueue(renderer)
  reveals.set(renderer, queue)
  const initial = input.initial ?? input.text()
  let state = transitionPacedText(createPacedTextState(initial), {
    type: "sync",
    text: initial,
    live: input.initial !== undefined || input.live(),
  })
  let painting = false
  let source = input.source?.()
  const waiting = new Set<Promise<void>>()
  const highlighted = new WeakMap<CodeRenderable, string>()
  const [shown, setShown] = createSignal(initial)
  const [streaming, setStreaming] = createSignal(input.live())

  function painted() {
    if (!painting || state.status === "disposed") return
    const node = input.renderable()
    const status = node ? ready(node) : "ready"
    if (status !== "ready") {
      queue.update(advance, status)
      return
    }
    painting = false
    renderer.off("frame", painted)
    publish()
  }

  function ready(node: Renderable): RevealStatus {
    if (node.isDestroyed) return "ready"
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
        return visible(node) ? "painting" : "waiting"
      }
      const displayed = input.displayed
        ? input.displayed(node)
        : node.plainText === node.content || highlighted.get(node) === node.content
      if (!displayed) {
        // Native hooks can start highlighting in the frame after the content changed.
        node.requestRender()
        return visible(node) ? "painting" : "waiting"
      }
    }
    const children = node.getChildren().map(ready)
    return children.includes("painting") ? "painting" : children.includes("waiting") ? "waiting" : "ready"
  }

  function publish(revealed = false) {
    const current = state
    if (current.status === "disposed") return
    if (current.status === "synced" && !revealed) {
      painting = false
      renderer.off("frame", painted)
    }
    if ((current.status === "pacing" || revealed) && current.shown !== untrack(shown) && !painting) {
      painting = true
      renderer.on("frame", painted)
    }
    batch(() => {
      setShown(current.shown)
      // Keep the existing Markdown blocks in streaming mode until their visible tail drains.
      setStreaming(input.live() || current.status === "pacing")
    })
    queue.update(
      advance,
      painting ? "painting" : canRevealPacedText(state) ? "ready" : current.status === "pacing" ? "waiting" : undefined,
    )
  }

  function advance() {
    if (state.status !== "pacing") return
    // A delayed/background frame still advances once; elapsed time never creates a catch-up dump.
    state = transitionPacedText(state, { type: "tick", attempt: state.attempt })
    publish(true)
  }

  createRenderEffect(() => {
    const text = input.text()
    const live = input.live()
    const nextSource = input.source?.()
    if (
      state.status === "pacing" &&
      source !== undefined &&
      nextSource?.startsWith(source) &&
      !text.startsWith(state.shown)
    ) {
      // A source/conceal change can reinterpret the same received Markdown. Keep the visible
      // grapheme budget instead of treating that formatted revision as an immediate replacement.
      const count = Array.from(segmenter.segment(state.shown)).length
      const shown = Array.from(segmenter.segment(text))
        .slice(0, count)
        .map((part) => part.segment)
        .join("")
      state = transitionPacedText(createPacedTextState(shown), { type: "sync", text: shown, live: true })
    }
    source = nextSource
    state = input.enabled() ? transitionPacedText(state, { type: "sync", text, live }) : createPacedTextState(text)
    publish()
  })
  onCleanup(() => {
    state = transitionPacedText(state, DISPOSED_PACED_TEXT_EVENT)
    queue.update(advance, undefined)
    painting = false
    renderer.off("frame", painted)
    waiting.clear()
  })

  return { shown, streaming }
}

function createRevealQueue(renderer: CliRenderer) {
  const pending = new Map<() => void, RevealStatus>()
  let frame: number | undefined
  function next() {
    return [...pending].find(([, status]) => status !== "waiting")
  }
  return {
    update(advance: () => void, status: RevealStatus | undefined) {
      if (status) pending.set(advance, status)
      else pending.delete(advance)
      if (next()?.[1] !== "ready") {
        if (frame !== undefined) renderer.cancelAnimationFrame(frame)
        frame = undefined
        return
      }
      if (frame !== undefined) return
      frame = renderer.requestAnimationFrame(() => {
        frame = undefined
        const entry = next()
        if (entry?.[1] !== "ready") return
        // Keep a part's place until its backlog drains, including its final paint acknowledgement.
        pending.set(entry[0], "painting")
        entry[0]()
      })
    },
  }
}

function visible(node: Renderable) {
  let top = 0
  let bottom = node.ctx.height
  let left = 0
  let right = node.ctx.width
  for (let parent: Renderable | null = node; parent; parent = parent.parent) {
    if (!parent.visible) return false
    if (!(parent instanceof ScrollBoxRenderable)) continue
    top = Math.max(top, parent.viewport.y)
    bottom = Math.min(bottom, parent.viewport.y + parent.viewport.height)
    left = Math.max(left, parent.viewport.x)
    right = Math.min(right, parent.viewport.x + parent.viewport.width)
  }
  return (
    node.screenY < bottom &&
    node.screenY + node.height > top &&
    node.screenX < right &&
    node.screenX + node.width > left
  )
}
