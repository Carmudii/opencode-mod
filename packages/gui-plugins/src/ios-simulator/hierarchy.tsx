import { createVirtualizer, defaultRangeExtractor } from "@tanstack/solid-virtual"
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { createKeyed, usePlugin } from "@opencode/plugin/gui"
import { Button } from "@opencode/ui/button"
import { TextField } from "@opencode/ui/text-field"
import type Simulator from "./index"
import { focusedHierarchy, hierarchy, visibleNodes, type ElementNode, type HierarchyElement } from "./hierarchy-model"

export default function Hierarchy(props: {
  elements: ReadonlyArray<HierarchyElement>
  live?: boolean
  native?: boolean
  selected?: number
  onSelect(index: number): void
  onHover?(index: number | undefined): void
  onFocusElement?(index: number | undefined): void
  reviewCount?(index: number): number
  sourceFile?(index: number): string | undefined
}) {
  const ctx = usePlugin<typeof Simulator>()
  const [query, setQuery] = createSignal("")
  const [branches, setBranches] = createSignal(new Map<string, boolean>())
  const [focused, focus] = createSignal("")
  const [showAll, setShowAll] = createSignal<boolean>()
  const full = () => showAll() ?? !props.live
  const raw = createMemo(() => hierarchy(props.elements, props.native))
  const compact = createMemo(() => (props.native ? raw() : focusedHierarchy(raw())))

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

  const expanded = createMemo(() => {
    const open = new Set<string>()
    const saved = branches()

    for (const node of tree().nodes.values()) {
      if (node.children.length && (saved.get(node.key) ?? !node.kind)) open.add(node.key)
    }

    return open
  })

  const rows = createMemo(() => visibleNodes(tree(), expanded(), query(), props.sourceFile, ctx.t("simTreeContainer")))
  const indexes = createMemo(() => new Map(rows().map(({ node }, index) => [node.key, index])))
  const firstMatch = createMemo(() => (query().trim() ? rows().findIndex((entry) => entry.matched) : -1))
  const tabKey = createMemo(() => (indexes().has(focused()) ? focused() : rows()[Math.max(0, firstMatch())]?.node.key))
  const virtualized = () => rows().length > 200
  const [pane, setPane] = createSignal<HTMLElement>()
  const [inset, setInset] = createSignal(0)
  let container: HTMLDivElement | undefined
  onMount(() => {
    const list = container
    const scroll = list?.closest<HTMLElement>(".sim-tree-pane")

    if (!list || !scroll) return

    const measure = () => {
      if (scroll.clientHeight)
        setInset(Math.round(list.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop))
    }

    measure()
    setPane(scroll)
    const observer = new ResizeObserver(measure)
    observer.observe(scroll)

    if (list.parentElement) observer.observe(list.parentElement)
    onCleanup(() => observer.disconnect())
  })

  const virtualizer = createVirtualizer<HTMLElement, HTMLDivElement>({
    get enabled() {
      return virtualized() && !!pane()
    },
    get count() {
      return rows().length
    },
    getScrollElement: () => pane() ?? null,
    estimateSize: () => 36,
    overscan: 8,
    get scrollMargin() {
      return inset()
    },
    get scrollPaddingStart() {
      return inset()
    },
    get getItemKey() {
      const list = rows()

      return (index: number) => list[index].node.key
    },
    get rangeExtractor() {
      const index = indexes().get(tabKey() ?? "")

      return (range: Parameters<typeof defaultRangeExtractor>[0]) => {
        const items = defaultRangeExtractor(range)

        return index === undefined || items.includes(index) ? items : [...items, index].sort((a, b) => a - b)
      }
    },
  })

  const placed = createMemo(() => new Map(virtualizer.getVirtualItems().map((row) => [String(row.key), row])))
  const rendered = createMemo(() => (virtualized() ? Array.from(placed().keys()) : Array.from(indexes().keys())))
  let scrollFrame = 0
  onCleanup(() => cancelAnimationFrame(scrollFrame))

  function reveal(key: string, keyboard = false) {
    const index = indexes().get(key)

    if (index === undefined) return

    if (virtualized()) virtualizer.scrollToIndex(index, { align: "auto" })
    cancelAnimationFrame(scrollFrame)
    scrollFrame = requestAnimationFrame(() => {
      const row = container?.querySelector<HTMLElement>('[data-node-key="' + CSS.escape(key) + '"]')
      const options = { block: "nearest", inline: "nearest", container: "nearest" } as const
      row?.scrollIntoView(options)

      if (keyboard && focused() === key) row?.focus({ preventScroll: true })
    })
  }

  createKeyed(
    () => rows()[firstMatch()]?.node.key,
    (key) => {
      focus(key)
      reveal(key)
    },
  )

  function instanceSize(node: ElementNode) {
    const element = node.index === undefined ? undefined : props.elements[node.index]

    if (element?.width !== undefined && element.height !== undefined)
      return Math.round(element.width * 10) / 10 + " × " + Math.round(element.height * 10) / 10 + " pt"
  }

  const label = (node: ElementNode) =>
    node.kind === "branch"
      ? ctx.t("simTreeOther")
      : node.label || node.identifier || node.role || ctx.t("simTreeContainer")

  createKeyed(selectedKey, (key) => {
    const selected = raw().nodes.get(key)

    if (!selected) return

    if (query() && !rows().some((entry) => entry.node.key === selected.key)) setQuery("")
    const node = tree().nodes.get(selected.key)

    if (!node) return
    setBranches((previous) => {
      const next = new Map(previous)

      for (let parent = node.parent; parent; parent = parent.parent) {
        if (parent.kind) next.set(parent.key, true)
        else next.delete(parent.key)
      }

      return next
    })
    focus(node.key)
    reveal(node.key)
  })

  function toggle(node: ElementNode) {
    if (!node.children.length) return
    setBranches((previous) => {
      const next = new Map(previous)

      if (next.has(node.key)) next.delete(node.key)
      else next.set(node.key, !!node.kind)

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
    const entry = rows()[index]

    if (!entry) return
    focus(entry.node.key)
    reveal(entry.node.key, true)
  }

  function keys(event: KeyboardEvent) {
    // A second key can arrive before the browser focuses a newly mounted row.
    const index = indexes().get(tabKey() ?? "")

    if (index === undefined) return
    const node = rows()[index].node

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
        move(rows().length - 1)
        break
      case "ArrowRight":
        if (!query().trim() && node.children.length && !expanded().has(node.key)) toggle(node)
        else if (rows()[index + 1]?.node.parent === node) move(index + 1)
        break
      case "ArrowLeft":
        if (!query().trim() && expanded().has(node.key)) toggle(node)
        else if (node.parent) move(indexes().get(node.parent.key) ?? -1)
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
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
      </div>
      <div
        role="tree"
        aria-label={ctx.t("simTreeTitle")}
        ref={container}
        tabindex={-1}
        onKeyDown={keys}
        style={virtualized() ? { position: "relative", height: virtualizer.getTotalSize() + "px" } : undefined}
      >
        <For
          each={rendered()}
          fallback={
            <Show when={!rows().length}>
              <p>{ctx.t("simTreeNoMatch")}</p>
            </Show>
          }
        >
          {(key) => {
            const initial = tree().nodes.get(key)!
            const node = () => tree().nodes.get(key) ?? initial
            const index = () => indexes().get(key) ?? -1
            const position = () => virtualized() && placed().get(key)
            const siblings = () => node().parent?.children ?? tree().roots
            let row: HTMLDivElement | undefined
            createKeyed(virtualized, () => {
              queueMicrotask(() => {
                if (row?.isConnected) virtualizer.measureElement(row)
              })
              onCleanup(() => queueMicrotask(() => virtualizer.measureElement(null)))
            })
            onCleanup(() => {
              if (row && document.activeElement === row) container?.focus({ preventScroll: true })
            })
            const isOpen = () => !!query().trim() || expanded().has(node().key)

            const count = () => {
              const index = node().index

              return index === undefined ? 0 : (props.reviewCount?.(index) ?? 0)
            }

            const source = () => {
              const index = node().index

              return index === undefined ? undefined : props.sourceFile?.(index)
            }

            return (
              <div
                ref={row}
                role="treeitem"
                data-index={index()}
                data-row={index()}
                data-node-kind={node().kind ?? "element"}
                data-node-key={node().key}
                aria-label={[
                  label(node()),
                  node().role !== label(node()) && node().role,
                  node().kind === "instances" && String(node().children.length),
                  node().occurrence && node().key,
                ]
                  .filter(Boolean)
                  .join(" ")}
                aria-description={
                  node().identifier && node().identifier !== label(node()) ? node().identifier : undefined
                }
                aria-level={rows()[index()]?.depth}
                aria-setsize={virtualized() ? siblings().length : undefined}
                aria-posinset={virtualized() ? siblings().indexOf(node()) + 1 : undefined}
                aria-expanded={node().children.length ? isOpen() : undefined}
                aria-selected={node().index !== undefined && props.selected === node().index}
                tabIndex={tabKey() === node().key ? 0 : -1}
                style={{
                  "--sim-tree-depth": Math.min((rows()[index()]?.depth ?? 1) - 1, 6),
                  position: virtualized() ? "absolute" : undefined,
                  top: virtualized() ? "0" : undefined,
                  "inset-inline": virtualized() ? "0" : undefined,
                  transform: (() => {
                    const item = position()

                    if (item) return "translateY(" + (item.start - inset()) + "px)"
                  })(),
                }}
                title={[node().identifier, node().role, node().key, source()].filter(Boolean).join(" · ")}
                onFocus={() => {
                  focus(node().key)
                  props.onFocusElement?.(node().index)
                }}
                onBlur={() => props.onFocusElement?.(undefined)}
                onPointerEnter={() => props.onHover?.(node().index)}
                onPointerLeave={() => props.onHover?.(undefined)}
                onClick={() => activate(node())}
              >
                <span
                  aria-hidden="true"
                  class="sim-node-toggle"
                  onClick={(event) => {
                    if (node().children.length) {
                      event.stopPropagation()
                      toggle(node())
                    }
                  }}
                >
                  <Show when={node().children.length}>
                    <ctx.ui.Icon name={isOpen() ? "chevron-down" : "chevron-right"} />
                  </Show>
                </span>
                <span class="sim-node-text">
                  <span class="sim-node-label">{label(node())}</span>
                  <Show
                    when={
                      node().identifier && node().identifier !== label(node()) && node().parent?.kind !== "instances"
                    }
                  >
                    <span class="sim-node-identifier">{node().identifier}</span>
                  </Show>
                  <Show when={node().occurrence}>
                    <span class="sim-node-path">
                      #{node().occurrence}
                      <Show when={instanceSize(node())}>{(size) => " · " + size()}</Show>
                    </span>
                  </Show>
                </span>
                <Show when={node().role && node().role !== label(node())}>
                  <span class="sim-node-role">{node().role}</span>
                </Show>
                <Show when={node().kind === "instances"}>
                  <span class="sim-node-count">{node().children.length}</span>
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
        <Button class="sim-hierarchy-mode" size="small" variant="ghost" onClick={() => setShowAll(!full())}>
          {full() ? ctx.t("simTreeFocused") : ctx.t("simTreeAll")}
        </Button>
      </Show>
    </div>
  )
}
