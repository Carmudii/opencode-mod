import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { createKeyed, usePlugin } from "@opencode/plugin/gui"
import { Button } from "@opencode/ui/button"
import { TextField } from "@opencode/ui/text-field"
import type Simulator from "./index"
import { focusedHierarchy, hierarchy, visibleNodes, type ElementNode } from "./hierarchy-model"
import type { Component } from "./review-evidence"

export default function Hierarchy(props: {
  elements: ReadonlyArray<Component>
  selected?: number
  onSelect(index: number): void
  onHover?(index: number | undefined): void
  onFocusElement?(index: number | undefined): void
  reviewCount?(index: number): number
  sourceFile?(index: number): string | undefined
}) {
  const ctx = usePlugin<typeof Simulator>()
  const [query, setQuery] = createSignal("")
  const [expanded, setExpanded] = createSignal(new Set<string>())
  const [focused, focus] = createSignal("")
  const [limit, show] = createSignal(100)
  const [full, setFull] = createSignal(false)
  const raw = createMemo(() => hierarchy(props.elements))
  const compact = createMemo(() => focusedHierarchy(raw()))

  const differs = createMemo(
    () => compact().nodes.size !== raw().nodes.size || Array.from(compact().nodes.values()).some((node) => node.kind),
  )

  const selectedKey = () => {
    const index = props.selected

    if (index === undefined) return
    const element = props.elements[index]

    return element && (element.path ? "root/" + element.path.join("/") : "item/" + index)
  }

  const hiddenSelection = createMemo(() => {
    const key = selectedKey()

    return key && !compact().nodes.has(key) ? props.selected : undefined
  })

  const tree = createMemo(() => {
    if (full() || query().trim()) return raw()
    const index = hiddenSelection()

    return index === undefined ? compact() : focusedHierarchy(raw(), index)
  })

  const rows = createMemo(() => visibleNodes(tree(), expanded(), query(), props.sourceFile, ctx.t("simTreeContainer")))

  const visible = createMemo(() =>
    rows()
      .slice(0, limit())
      .map((entry) => entry.node),
  )

  const tabKey = createMemo(() => visible().find((node) => node.key === focused())?.key ?? visible()[0]?.key)
  let container: HTMLDivElement | undefined

  function instanceSize(node: ElementNode) {
    const element = node.index === undefined ? undefined : props.elements[node.index]

    if (element) return Math.round(element.width * 10) / 10 + " × " + Math.round(element.height * 10) / 10 + " pt"
  }

  const label = (node: ElementNode) =>
    node.kind === "branch"
      ? ctx.t("simTreeOther")
      : node.label || node.identifier || node.role || ctx.t("simTreeContainer")

  createKeyed(tree, (current) => {
    const initial = new Set<string>()

    // Expose the first branches down to measured elements, including chains of anonymous containers.
    for (const node of Array.from(current.nodes.values())
      .filter((node) => node.index !== undefined)
      .slice(0, 24)) {
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (parent.kind) break
        initial.add(parent.key)
      }
    }

    const key = selectedKey()
    const selected = key ? current.nodes.get(key) : undefined

    for (let parent = selected?.parent; parent; parent = parent.parent) initial.add(parent.key)
    setExpanded(initial)
    show(Math.max(100, rows().findIndex((entry) => entry.node === selected) + 1))
  })

  createKeyed(
    () => {
      const key = selectedKey()

      return key ? raw().nodes.get(key) : undefined
    },
    (selected) => {
      if (query() && !rows().some((entry) => entry.node.key === selected.key)) setQuery("")
      const node = tree().nodes.get(selected.key)

      if (!node) return
      setExpanded((previous) => {
        const next = new Set(previous)

        for (let parent = node.parent; parent; parent = parent.parent) next.add(parent.key)

        return next
      })

      const index = rows().findIndex((entry) => entry.node === node)
      show((previous) => Math.max(previous, index + 1))
      focus(node.key)

      const frame = requestAnimationFrame(() => {
        const options = { block: "nearest", inline: "nearest", container: "nearest" } as const
        container?.querySelector('[aria-selected="true"]')?.scrollIntoView(options)
      })

      onCleanup(() => cancelAnimationFrame(frame))
    },
  )

  function toggle(node: ElementNode) {
    if (!node.children.length) return
    setExpanded((previous) => {
      const next = new Set(previous)

      if (next.has(node.key)) next.delete(node.key)
      else next.add(node.key)

      return next
    })
  }

  function activate(node: ElementNode) {
    if (node.index === undefined) return toggle(node)
    const previous = document.activeElement

    const hadFocus =
      previous instanceof HTMLElement && previous.dataset.nodeKey === node.key && container?.contains(previous)

    props.onSelect(node.index)

    if (hadFocus)
      queueMicrotask(() => {
        // Selecting another target can remove a pinned wrapper and replace the focused row.
        if (previous.isConnected || document.activeElement !== document.body) return
        container
          ?.querySelector<HTMLElement>(`[data-node-key="${CSS.escape(node.key)}"]`)
          ?.focus({ preventScroll: true })
      })
  }

  function move(index: number) {
    const entry = visible()[index]

    if (!entry) return
    focus(entry.key)
    container?.querySelector<HTMLElement>('[data-row="' + index + '"]')?.focus()
  }

  function keys(event: KeyboardEvent, node: ElementNode, index: number) {
    switch (event.key) {
      case "ArrowDown":
        move(index + 1)
        break
      case "ArrowUp":
        move(index - 1)
        break
      case "Home":
        move(0)
        break
      case "End":
        move(visible().length - 1)
        break
      case "ArrowRight":
        if (!query().trim() && node.children.length && !expanded().has(node.key)) toggle(node)
        else if (visible()[index + 1]?.parent === node) move(index + 1)
        break
      case "ArrowLeft":
        if (!query().trim() && expanded().has(node.key)) toggle(node)
        else if (node.parent) move(visible().findIndex((item) => item === node.parent))
        break
      case "Enter":
      case " ":
        activate(node)
        break
      default:
        return
    }

    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <div class="sim-hierarchy">
      <div class="sim-tree-filter">
        <TextField
          aria-label={ctx.t("simTreeSearch")}
          placeholder={ctx.t("simTreeFilter")}
          value={query()}
          onInput={(event) => {
            setQuery(event.currentTarget.value)
            show(100)
          }}
        />
      </div>
      <div role="tree" aria-label={ctx.t("simTreeTitle")} ref={container}>
        <For each={visible()} fallback={<p>{ctx.t("simTreeNoMatch")}</p>}>
          {(node, index) => {
            const isOpen = () => !!query().trim() || expanded().has(node.key)
            const count = () => (node.index === undefined ? 0 : (props.reviewCount?.(node.index) ?? 0))

            return (
              <div
                role="treeitem"
                data-row={index()}
                data-node-kind={node.kind ?? "element"}
                data-node-key={node.key}
                aria-label={[
                  label(node),
                  node.role !== label(node) && node.role,
                  node.kind === "instances" && String(node.children.length),
                  node.occurrence && node.key,
                ]
                  .filter(Boolean)
                  .join(" ")}
                aria-description={node.identifier && node.identifier !== label(node) ? node.identifier : undefined}
                aria-level={rows()[index()]?.depth}
                aria-expanded={node.children.length ? isOpen() : undefined}
                aria-selected={node.index !== undefined && props.selected === node.index}
                tabIndex={tabKey() === node.key ? 0 : -1}
                style={{ "--sim-tree-depth": Math.min((rows()[index()]?.depth ?? 1) - 1, 6) }}
                title={[
                  node.identifier,
                  node.role,
                  node.key,
                  node.index !== undefined && props.sourceFile?.(node.index),
                ]
                  .filter(Boolean)
                  .join(" · ")}
                onFocus={() => {
                  focus(node.key)
                  props.onFocusElement?.(node.index)
                }}
                onBlur={() => props.onFocusElement?.(undefined)}
                onKeyDown={(event) => keys(event, node, index())}
                onPointerEnter={() => props.onHover?.(node.index)}
                onPointerLeave={() => props.onHover?.(undefined)}
                onClick={() => activate(node)}
              >
                <span
                  aria-hidden="true"
                  class="sim-node-toggle"
                  onClick={(event) => {
                    if (node.children.length) {
                      event.stopPropagation()
                      toggle(node)
                    }
                  }}
                >
                  <Show when={node.children.length}>
                    <ctx.ui.Icon name={isOpen() ? "chevron-down" : "chevron-right"} />
                  </Show>
                </span>
                <span class="sim-node-text">
                  <span class="sim-node-label">{label(node)}</span>
                  <Show when={node.identifier && node.identifier !== label(node) && node.parent?.kind !== "instances"}>
                    <span class="sim-node-identifier">{node.identifier}</span>
                  </Show>
                  <Show when={node.occurrence}>
                    <span class="sim-node-path">
                      #{node.occurrence} · {instanceSize(node)}
                    </span>
                  </Show>
                </span>
                <Show when={node.role && node.role !== label(node)}>
                  <span class="sim-node-role">{node.role}</span>
                </Show>
                <Show when={node.kind === "instances"}>
                  <span class="sim-node-count">{node.children.length}</span>
                </Show>
                <Show when={count()}>
                  <span>{count()}</span>
                </Show>
              </div>
            )
          }}
        </For>
      </div>
      <Show when={differs() && !query().trim()}>
        <Button class="sim-hierarchy-mode" size="small" variant="ghost" onClick={() => setFull(!full())}>
          {full() ? ctx.t("simTreeFocused") : ctx.t("simTreeAll")}
        </Button>
      </Show>
      <Show when={rows().length > limit()}>
        <Button size="small" onClick={() => show(limit() + 100)}>
          {ctx.t("simTreeShowMore")}
        </Button>
      </Show>
    </div>
  )
}
