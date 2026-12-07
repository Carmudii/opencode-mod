import { createFileTreeIconResolver, getBuiltInSpriteSheet } from "@pierre/trees"
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { createVirtualizer, defaultRangeExtractor } from "@tanstack/solid-virtual"
import { Icon } from "@opencode/ui/icon"
import { getDirectory, getFilename } from "@opencode/util/path"
import type { ChangeKind } from "@opencode/plugin/gui/review"
import type { FileListProps } from "@opencode/plugin/gui/file"
import { createKeyed, usePlugin, type MountedSession, type SessionScreen } from "@opencode/plugin/gui"
import { OpenInAppContextMenuV2, useOpenInApp } from "./open-in-app"
import { resolveOpenInAppPath } from "./path"
import { FILE_TREE_ROW_HEIGHT, kindChange, normalizeFileTreeV2Path } from "./tree-model"

const kindLabel = (kind: ChangeKind) => {
  if (kind === "add") return "A"

  if (kind === "del") return "D"

  return "M"
}

function virtualScrollElement(root: HTMLElement | undefined) {
  return root?.isConnected ? root.closest<HTMLDivElement>("[data-scrollable]") : null
}

// Drives the highlight/selection of the flat search-result list from the filter
// input's keyboard events.
export function applyFileListKeyDown(
  event: KeyboardEvent,
  files: readonly string[],
  highlighted: string | undefined,
  options: { onHighlight: (path: string) => void; onSelect: (path: string) => void },
) {
  if (files.length === 0) return

  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    const currentIndex = highlighted ? files.indexOf(highlighted) : -1
    const delta = event.key === "ArrowDown" ? 1 : -1
    const start = currentIndex === -1 ? (delta > 0 ? 0 : files.length - 1) : currentIndex + delta
    const index = Math.max(0, Math.min(files.length - 1, start))
    options.onHighlight(files[index]!)
    event.preventDefault()

    return
  }

  if (event.key !== "Enter") return
  const target = highlighted ?? files[0]

  if (!target) return
  options.onSelect(target)
  event.preventDefault()
}

// Flat list for filtered search results: reuses data-component and row data-slots
// so file-tree.css styles its rows and sticky change badges.
export default function SessionFileList(props: {
  session: MountedSession
  screen: SessionScreen
  files: readonly string[]
  groups?: ReadonlySet<string>
  filenameOnly?: boolean
  labels?: ReadonlyMap<string, string>
  active?: string
  highlighted?: string
  focusFileRef?: FileListProps["focusFileRef"]
  kinds?: ReadonlyMap<string, ChangeKind>
  id?: string
  role?: "listbox"
  optionID?: (path: string) => string
  onFileClick: (path: string) => void
  onFileDoubleClick?: (path: string) => void
}) {
  const ctx = usePlugin()

  const openIn = ctx.desktop ? useOpenInApp({ session: props.session, path: () => props.screen.file.root }) : undefined

  const active = () => normalizeFileTreeV2Path(props.active ?? "")
  const highlighted = () => normalizeFileTreeV2Path(props.highlighted ?? "")
  const normalized = createMemo(() => props.files.map(normalizeFileTreeV2Path))

  const repeatedGroups = createMemo(() => {
    const names = new Set<string>()
    const repeated = new Set<string>()

    for (const group of props.groups ?? []) {
      const name = getFilename(group)

      if (names.has(name)) repeated.add(name)
      names.add(name)
    }

    return repeated
  })

  const [root, setRoot] = createSignal<HTMLDivElement>()
  const [focused, setFocused] = createSignal<string>()
  const iconResolver = createFileTreeIconResolver("complete")
  const spriteSheet = getBuiltInSpriteSheet("complete") ?? ""

  const virtualizer = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    get count() {
      return props.files.length
    },
    getScrollElement: () => virtualScrollElement(root()),
    initialRect: { width: 0, height: 600 },
    estimateSize: () => FILE_TREE_ROW_HEIGHT,
    gap: 2,
    overscan: 10,
    get getItemKey() {
      const files = props.files

      return (index: number) => files[index] ?? index
    },
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range)
      const path = focused()
      const index = path ? props.files.indexOf(path) : -1

      if (index < 0 || indexes.includes(index)) return indexes

      return [...indexes, index].sort((a, b) => a - b)
    },
  })

  // Scroll only when the highlighted result or active review file becomes a visible list entry.
  const scrollTarget = createMemo(() => {
    const path = highlighted() || (props.groups && active())

    return path && normalized().includes(path) ? path : undefined
  })

  createKeyed(scrollTarget, (path) =>
    queueMicrotask(() => {
      if (scrollTarget() !== path) return
      const index = normalized().indexOf(path)
      const range = virtualizer.range

      if (index < 0 || (range && index >= range.startIndex && index <= range.endIndex)) return
      virtualizer.scrollToIndex(index, { align: "auto" })
    }),
  )

  const virtualItemByKey = createMemo(
    () => new Map(virtualizer.getVirtualItems().map((item) => [item.key, item] as const)),
  )

  const virtualRowKeys = createMemo(() => virtualizer.getVirtualItems().map((item) => item.key))
  const [pendingFocus, setPendingFocus] = createSignal<{ path: string; from: Element | null }>()

  onMount(() => {
    props.focusFileRef?.((path) => {
      const index = props.files.indexOf(path)

      if (index < 0) return
      setPendingFocus({ path, from: document.activeElement })
      virtualizer.scrollToIndex(index, { align: "auto" })
    })
  })
  onCleanup(() => props.focusFileRef?.(undefined))

  createKeyed(
    () => {
      const pending = pendingFocus()

      return pending && virtualItemByKey().has(pending.path) && pending
    },
    (pending) =>
      queueMicrotask(() => {
        if (pending !== pendingFocus()) return
        setPendingFocus(undefined)

        if (pending.from !== document.activeElement) return
        root()
          ?.querySelector<HTMLButtonElement>(`button[data-path="${CSS.escape(pending.path)}"]`)
          ?.focus({ preventScroll: true })
      }),
  )

  const resolveContextPath = (event: MouseEvent) => {
    for (const target of event.composedPath()) {
      if (target instanceof HTMLElement && target.dataset.slot === "file-tree-v2-row" && target.dataset.path) {
        return resolveOpenInAppPath(props.screen.file.root, target.dataset.path)
      }
    }
  }

  return (
    <OpenInAppContextMenuV2 state={openIn} resolvePath={resolveContextPath}>
      <div
        ref={setRoot}
        id={props.id}
        role={props.role}
        data-component="file-tree-v2"
        data-total-rows={props.files.length}
        style={{ position: "relative", height: `${virtualizer.getTotalSize()}px` }}
      >
        <div aria-hidden="true" class="hidden" innerHTML={spriteSheet} />
        <For each={virtualRowKeys()}>
          {(key) => {
            const path = String(key)
            const value = normalizeFileTreeV2Path(path)
            const icon = () => iconResolver.resolveIcon("file-tree-icon-file", value)
            const group = () => props.groups?.has(path) === true
            const expanded = () => props.screen.file.tree.state(value)?.expanded === true
            const selected = () => !group() && (highlighted() ? highlighted() === value : active() === value)
            const ambiguous = () => group() && repeatedGroups().has(getFilename(value))

            const indent = () => {
              const groups = props.groups
              let depth = 0

              if (groups?.size) {
                for (let slash = value.indexOf("/"); slash !== -1; slash = value.indexOf("/", slash + 1)) {
                  if (groups.has(value.slice(0, slash + 1))) depth++
                }
              }

              return 8 + depth * 12
            }

            const pick = () => {
              if (!group()) return props.onFileClick(path)

              if (expanded()) props.screen.file.tree.collapse(value)
              else props.screen.file.tree.expand(value, { list: false })
            }

            const highlightedRow = () => highlighted() === value
            const kind = () => props.kinds?.get(value)
            const directory = () => (value.includes("/") ? getDirectory(value) : undefined)
            const filename = () => getFilename(value)

            return (
              <Show when={virtualItemByKey().get(key)}>
                {(item) => (
                  <div
                    style={{
                      position: "absolute",
                      top: "0",
                      "inset-inline-start": "0",
                      width: "100%",
                      "min-width": "max-content",
                      height: `${item().size}px`,
                      transform: `translateY(${item().start}px)`,
                    }}
                  >
                    <button
                      type="button"
                      id={props.optionID?.(path)}
                      title={props.filenameOnly || props.groups ? path : undefined}
                      aria-label={group() ? (ambiguous() ? value : filename()) : undefined}
                      aria-expanded={group() ? expanded() : undefined}
                      role={!group() && props.role ? "option" : undefined}
                      aria-selected={!group() && props.role ? selected() : undefined}
                      data-slot="file-tree-v2-row"
                      data-path={path}
                      data-selected={selected() ? "" : undefined}
                      data-highlighted={highlightedRow() ? "" : undefined}
                      style={{ "padding-inline-start": `${indent()}px` }}
                      onFocus={() => setFocused(path)}
                      onBlur={() => setFocused(undefined)}
                      onClick={pick}
                      onDblClick={() => !group() && props.onFileDoubleClick?.(path)}
                    >
                      <Show
                        when={!group()}
                        fallback={
                          <Icon
                            name={expanded() ? "chevron-down" : "chevron-right"}
                            size="small"
                            classList={{ "rtl:rotate-180": !expanded() }}
                          />
                        }
                      >
                        <svg
                          aria-hidden="true"
                          viewBox="0 0 16 16"
                          width="16"
                          height="16"
                          data-icon-name={icon().remappedFrom ?? icon().name}
                          data-icon-token={icon().token}
                          class="size-4 shrink-0"
                        >
                          <use href={`#${icon().name}`} />
                        </svg>
                      </Show>
                      <span data-slot="file-tree-v2-label" class="flex flex-1 shrink-0 items-center whitespace-nowrap">
                        <Show when={!props.filenameOnly && !props.groups && directory()}>
                          {(value) => <span class="text-12-medium text-text-muted shrink-0">{value()}</span>}
                        </Show>
                        <span class="text-12-medium text-text-base shrink-0">{filename()}</span>
                        <Show when={!props.filenameOnly && ambiguous() && directory()}>
                          {(dir) => <span class="ms-2 text-12-medium text-text-muted shrink-0">{dir()}</span>}
                        </Show>
                        <Show
                          when={group() ? props.labels?.get(value) : !props.filenameOnly && props.groups && directory()}
                        >
                          {(detail) => <span class="ms-2 text-12-medium text-text-muted shrink-0">{detail()}</span>}
                        </Show>
                      </span>
                      <Show when={!group() && kind()} fallback={<span data-slot="file-tree-v2-end" />}>
                        {(value) => (
                          <span data-slot="file-tree-v2-change" data-change={kindChange(value())}>
                            {kindLabel(value())}
                          </span>
                        )}
                      </Show>
                    </button>
                  </div>
                )}
              </Show>
            )
          }}
        </For>
      </div>
    </OpenInAppContextMenuV2>
  )
}
