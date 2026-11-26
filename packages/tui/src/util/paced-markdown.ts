import {
  CodeRenderable,
  StyledText,
  TextRenderable,
  TextTableRenderable,
  type OnDisplayChunksCallback,
  type MarkdownRenderable,
  type Renderable,
  type TextChunk,
  type TextTableContent,
} from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import {
  batch,
  createEffect,
  createRenderEffect,
  createSignal,
  getOwner,
  onCleanup,
  runWithOwner,
  untrack,
} from "solid-js"
import { createPacedText } from "./paced-text"

type Leaf = {
  node: Renderable
  chunks: readonly TextChunk[]
  text: string
  limit: number
  table?: TextTableContent
  applied?: StyledText | TextTableContent
  previous?: OnDisplayChunksCallback
}

const capabilitySubscriptions = new WeakMap<
  ReturnType<typeof useRenderer>,
  { callbacks: Set<() => void>; listener: () => void }
>()

/** Parse the authoritative Markdown first; reveal only the native renderer's final styled glyphs. */
export function createPacedMarkdown(
  input: Omit<Parameters<typeof createPacedText>[0], "renderable" | "displayed" | "source"> & {
    renderOptions?: () => unknown
  },
) {
  const owner = getOwner()
  const renderer = useRenderer()
  const [node, setNode] = createSignal<MarkdownRenderable>()
  const [text, setText] = createSignal(input.text())
  const [live, setLive] = createSignal(input.live())
  const [source, setSource] = createSignal(input.text())
  const [display, setDisplay] = createSignal<ReturnType<typeof createPacedText>>()
  const [revision, setRevision] = createSignal(0)
  const leaves = new Map<Renderable, Leaf>()
  const visibility = new Map<Renderable, { original: boolean; applied: boolean }>()
  let ordered: Leaf[] = []
  let collecting = false
  let scheduled = false
  let disposed = false

  function changed() {
    if (collecting || scheduled || disposed) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (!disposed) sync()
    })
  }

  function sync() {
    const root = node()
    if (!root || root.isDestroyed) return
    collecting = true
    const seen = new Set<Renderable>()
    const next: Leaf[] = []
    function visit(item: Renderable) {
      seen.add(item)
      const previousVisibility = visibility.get(item)
      if (!previousVisibility || previousVisibility.applied !== item.visible)
        visibility.set(item, { original: item.visible, applied: item.visible })
      if (
        item instanceof CodeRenderable ||
        item instanceof TextRenderable ||
        item instanceof TextTableRenderable ||
        (item !== root && item.getChildren().length === 0)
      ) {
        let leaf = leaves.get(item)
        if (!leaf) {
          leaf = { node: item, chunks: [], text: "", limit: 0 }
          leaves.set(item, leaf)
          if (item instanceof CodeRenderable) {
            const current = leaf
            current.previous = item.onDisplayChunks
            item.onDisplayChunks = (chunks, context) => {
              current.chunks = current.previous?.(chunks, context) ?? chunks
              const text = current.chunks.map((chunk) => chunk.text).join("")
              if (text !== current.text) {
                current.text = text
                changed()
              }
              return cut(current.chunks, current.limit)
            }
          }
        }
        if (item instanceof TextRenderable && item.content !== leaf.applied) leaf.chunks = item.chunks
        if (item instanceof TextTableRenderable && item.content !== leaf.applied) {
          leaf.table = item.content
          leaf.chunks = item.content.flatMap((row) => row.flatMap((cell) => cell ?? []))
        }
        if (!(item instanceof CodeRenderable)) {
          if (!(item instanceof TextRenderable) && !(item instanceof TextTableRenderable))
            leaf.chunks = [{ __isChunk: true, text: "\ufffc" }]
          leaf.text = leaf.chunks.map((chunk) => chunk.text).join("")
        }
        next.push(leaf)
        return
      }
      item.getChildren().forEach(visit)
    }
    batch(() => {
      let initial = input.initial
      if (!display() && initial) {
        // Resolve a pre-mount source snapshot with the same native formatter and options as the
        // current message. Both revisions are applied before the first frame, without altering data.
        const content = root.content
        root.content = initial.trim()
        visit(root)
        initial = next.map((leaf) => leaf.text).join("")
        next.length = 0
        seen.clear()
        root.content = content
      }
      visit(root)
      for (const [item, leaf] of leaves) {
        if (seen.has(item)) continue
        if (!item.isDestroyed && item instanceof CodeRenderable) item.onDisplayChunks = leaf.previous
        leaves.delete(item)
      }
      for (const item of visibility.keys()) if (!seen.has(item)) visibility.delete(item)
      ordered = next
      setText(ordered.map((leaf) => leaf.text).join(""))
      setLive(input.live())
      setSource(input.text())
      if (!display())
        setDisplay(
          runWithOwner(owner, () =>
            createPacedText({
              ...input,
              initial,
              text,
              live,
              source,
              renderable: node,
              displayed: (code) => {
                const leaf = leaves.get(code)
                return !leaf || code.plainText === leaf.text.slice(0, leaf.limit)
              },
            }),
          ),
        )
      setRevision((value) => value + 1)
      collecting = false
    })
  }

  // Subscribe after the native node: its capability handler replaces table cells,
  // which must be collected and clipped again before another frame can paint.
  createEffect(() => {
    const root = node()
    if (!root || root.isDestroyed) return
    onCleanup(subscribeCapabilities(renderer, () => untrack(sync)))
  })

  // Flush native deferred style updates before collecting and projecting their new table/text nodes.
  // Otherwise the lifecycle pass can replace a clipped table with its full content in the next frame.
  createEffect(() => {
    input.renderOptions?.()
    const root = node()
    if (!root || root.isDestroyed) return
    root.refreshStyles()
    untrack(sync)
  })

  // Run after Solid has applied the complete received source to the real node.
  createEffect(() => {
    input.text()
    input.live()
    node()
    untrack(sync)
  })
  createRenderEffect(() => {
    revision()
    let remaining = input.enabled() ? (display()?.shown().length ?? 0) : Infinity
    for (const leaf of ordered) {
      const limit = Math.min(remaining, leaf.text.length)
      remaining -= limit
      const changed = leaf.limit !== limit
      leaf.limit = limit
      if (leaf.node instanceof CodeRenderable) {
        if (changed) leaf.node.refreshDisplay()
      } else if (leaf.node instanceof TextRenderable) {
        if (!changed && leaf.applied && leaf.node.content === leaf.applied) continue
        leaf.applied = new StyledText(cut(leaf.chunks, limit))
        leaf.node.content = leaf.applied
      } else if (leaf.node instanceof TextTableRenderable && leaf.table) {
        if (!changed && leaf.applied && leaf.node.content === leaf.applied) continue
        let available = limit
        leaf.applied = leaf.table
          .map((row) =>
            row.map((cell) => {
              const chunks = cut(cell ?? [], available)
              available -= chunks.reduce((length, chunk) => length + chunk.text.length, 0)
              return chunks
            }),
          )
          .filter((row) => row.some((cell) => cell.some((chunk) => chunk.text)))
        leaf.node.content = leaf.applied
      }
    }
    function show(item: Renderable): boolean {
      const leaf = leaves.get(item)
      const visible = leaf ? leaf.limit > 0 : item.getChildren().map(show).some(Boolean)
      const state = visibility.get(item)
      if (state) {
        state.applied = state.original && visible
        item.visible = state.applied
      }
      return visible
    }
    const root = node()
    if (root) show(root)
  })
  onCleanup(() => {
    disposed = true
    for (const [item, leaf] of leaves) {
      if (item.isDestroyed) continue
      if (item instanceof CodeRenderable) item.onDisplayChunks = leaf.previous
      else if (item instanceof TextRenderable) item.content = new StyledText([...leaf.chunks])
      else if (item instanceof TextTableRenderable && leaf.table) item.content = leaf.table
    }
    for (const [item, state] of visibility) if (!item.isDestroyed) item.visible = state.original
    leaves.clear()
    visibility.clear()
  })
  return { ref: setNode, shown: input.text, streaming: () => display()?.streaming() ?? input.live() }
}

function subscribeCapabilities(renderer: ReturnType<typeof useRenderer>, callback: () => void) {
  let subscription = capabilitySubscriptions.get(renderer)
  if (!subscription) {
    const callbacks = new Set<() => void>()
    subscription = { callbacks, listener: () => callbacks.forEach((notify) => notify()) }
    capabilitySubscriptions.set(renderer, subscription)
    renderer.on("capabilities", subscription.listener)
  }
  const current = subscription
  current.callbacks.add(callback)
  return () => {
    current.callbacks.delete(callback)
    if (current.callbacks.size) return
    renderer.off("capabilities", current.listener)
    capabilitySubscriptions.delete(renderer)
  }
}

function cut(chunks: readonly TextChunk[], length: number): TextChunk[] {
  const result: TextChunk[] = []
  for (const chunk of chunks) {
    if (length <= 0) break
    const text = chunk.text.slice(0, length)
    if (text) result.push({ ...chunk, text })
    length -= text.length
  }
  return result
}
