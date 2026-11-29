import {
  CodeRenderable,
  MarkdownRenderable,
  StyledText,
  TextRenderable,
  TextTableRenderable,
  type MarkdownInlineSpan,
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
  shownCode?: string
}

const capabilitySubscriptions = new WeakMap<
  ReturnType<typeof useRenderer>,
  { callbacks: Set<() => void>; listener: () => void }
>()

// HTML numeric character references use the Windows-1252 replacements in the C1 range.
const c1Characters = new TextDecoder("windows-1252").decode(Uint8Array.from({ length: 32 }, (_, i) => 128 + i))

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
  function sync() {
    const root = node()
    if (!root || root.isDestroyed) return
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
        }
        if (item instanceof CodeRenderable && item.content !== leaf.shownCode) leaf.text = item.content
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
      for (const item of leaves.keys()) {
        if (seen.has(item)) continue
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
        const shown = leaf.text.slice(0, limit)
        if (leaf.node.content !== shown) leaf.node.content = shown
        leaf.shownCode = shown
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
    for (const [item, leaf] of leaves) {
      if (item.isDestroyed) continue
      if (item instanceof CodeRenderable) item.content = leaf.text
      else if (item instanceof TextRenderable) item.content = new StyledText([...leaf.chunks])
      else if (item instanceof TextTableRenderable && leaf.table) item.content = leaf.table
    }
    for (const [item, state] of visibility) if (!item.isDestroyed) item.visible = state.original
    leaves.clear()
    visibility.clear()
  })
  const ref = (root: MarkdownRenderable) => {
    // Native-bound prose bypasses TextRenderable.chunks. Ask Markdown to expose its parsed
    // spans, preserving any existing session-link hook and its original filter.
    const hook = root.inlineHook
    const filter = root.inlineHookFilter
    root.inlineHook = (spans, context) => {
      // In an unfinished table row OpenTUI can leave a complete link as a literal "[label" with no target.
      // Parse just that cell with a line ending so the rest of the row can keep streaming.
      if (
        context.tableCell &&
        context.conceal &&
        root.streaming &&
        context.source.endsWith(")") &&
        context.source.includes("](") &&
        spans.some((span) => !span.code && !span.link && span.text.includes("["))
      ) {
        // Compare the native cell with and without its terminating newline. Only replace the changed
        // suffix; preceding links can depend on reference definitions in the surrounding document.
        const versions: MarkdownInlineSpan[][] = []
        const row = `| ${context.source} |`
        const cell = new MarkdownRenderable(renderer, {
          content: `| |\n| - |\n${row}\n${row}`,
          streaming: true,
          syntaxStyle: context.syntaxStyle,
          fg: root.fg,
          bg: root.bg,
          extensions: root.extensions,
          inlineHook(parsed, part) {
            if (part.tableCell && part.source === context.source) versions.push(parsed)
            return parsed
          },
        })
        cell.destroyRecursively()
        const [complete, partial] = versions
        if (complete && partial) spans = completedLink(spans, partial, complete)
      }
      if (context.conceal && context.source.includes("&#"))
        spans = spans.map((span) => {
          if (span.code) return span
          // Native spans omit source offsets. Preserve a literal control when its origin is ambiguous.
          const text = span.text.replace(/[\u0080-\u009f]/g, (c) =>
            context.source.includes(c) ? c : c1Characters[c.charCodeAt(0) - 128],
          )
          return text === span.text ? span : { ...span, text }
        })
      return hook && (!filter || filter.some((part) => context.source.includes(part))) ? hook(spans, context) : spans
    }
    root.inlineHookFilter = undefined
    setNode(root)
  }
  return { ref, shown: input.text, streaming: input.live }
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

function completedLink(current: MarkdownInlineSpan[], partial: MarkdownInlineSpan[], complete: MarkdownInlineSpan[]) {
  const preview = partial.map((s) => s.text).join("")
  const actual = current.map((s) => s.text).join("")
  let offset = 0
  for (const [i, span] of complete.entries()) {
    if (!preview.startsWith(span.text, offset)) {
      const tail = preview.slice(offset)
      if (tail && actual.endsWith(tail) && complete.slice(i).some((s) => s.link))
        return [...cut(current, actual.length - tail.length), ...complete.slice(i)]
      break
    }
    offset += span.text.length
  }
  return current
}

function cut<T extends { text: string }>(chunks: readonly T[], length: number): T[] {
  const result: T[] = []
  for (const chunk of chunks) {
    if (length <= 0) break
    const text = chunk.text.slice(0, length)
    if (text) result.push({ ...chunk, text })
    length -= text.length
  }
  return result
}
