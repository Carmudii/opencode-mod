import "@pierre/trees/web-components"
import { FileTree } from "@pierre/trees"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { Button } from "@opencode/ui/button"
import { TextInput } from "@opencode/ui/text-input"
import { useDialog } from "@opencode/ui/context/dialog"
import { createEffect, createMemo, createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useGlobal } from "@/runtime/server/runtime"
import { useLanguage } from "@/runtime/i18n/language"
import { ServerConnection } from "@/runtime/server/registry"
import { isConflictError, isInvalidRequestError, type LocationRef } from "@opencode/client/promise"
import {
  absoluteTreePath,
  activeTreeNavigation,
  advanceTreePreload,
  nextSuggestionIndex,
  nextTreeScrollTop,
  pickerFileSearchQuery,
  pickerAbsoluteInput,
  pickerMode,
  preloadTreeDirectories,
  cleanPickerInput,
  createPriorityTaskQueue,
  createDirectorySearch,
  currentPickerSuggestions,
  displayPickerPath,
  pickerParent,
  pickerRoot,
  listPickerDirectory,
  pickerRelativePath,
  pickerAbsolutePath,
} from "./domain"
import "./dialog.css"
import { Divider } from "@opencode/ui/divider"

interface DirectoryPickerDialogProps {
  title?: string
  multiple?: boolean
  onSelect: (result: string | string[] | null) => void
  server: ServerConnection.Any
  location?: LocationRef
  mode?: "directory" | "file"
  start?: string
}

export function DirectoryPickerDialog(props: DirectoryPickerDialogProps) {
  const global = useGlobal()
  const { sync, sdk } = global.ensureServerCtx(props.server)
  const dialog = useDialog()
  const language = useLanguage()
  const policy = pickerMode(props.mode ?? "directory", props.start)

  const action = {
    file: language.t("dialog.directory.action.selectFile"),
    directory: language.t("dialog.directory.action.selectFolder"),
  }

  const [root, setRoot] = createSignal("")
  const [input, setInput] = createSignal("")
  const [selected, setSelected] = createSignal("")
  const [suggestionsOpen, setSuggestionsOpen] = createSignal(false)
  const [activeSuggestion, setActiveSuggestion] = createSignal(-1)
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal(false)
  const [rootValid, setRootValid] = createSignal(false)
  const [folder, setFolder] = createStore({ open: false, name: "", busy: false, error: "" })
  const listings = new Map<string, Promise<Array<{ name: string; type: "file" | "directory" }> | undefined>>()
  const loads = createPriorityTaskQueue<Array<{ name: string; type: "file" | "directory" }> | undefined>(3)
  const advanced = new Set<string>()
  let tree: FileTree | undefined
  let container: HTMLDivElement | undefined
  let pathArea: HTMLDivElement | undefined
  let navigation = 0

  const [fallbackPath] = createResource(
    () => (props.location ? undefined : true),
    () => sdk.api.location.get().catch(() => undefined),
    { initialValue: undefined },
  )

  const home = createMemo(() => sync.data.path.home || "")

  const location = createMemo(() => {
    const current = props.location ?? fallbackPath.latest

    return current ? { directory: current.directory } : undefined
  })

  const start = createMemo(
    () =>
      props.start ||
      sync.data.path.home ||
      props.location?.directory ||
      sync.data.path.directory ||
      fallbackPath.latest?.directory,
  )

  const search = createDirectorySearch({ sdk, home, location, base: () => root() || start() })

  const [suggestions] = createResource(input, async (value) => {
    const cleaned = cleanPickerInput(value)
    const typed = cleaned.replace(/\/+$/, "")
    const current = displayPickerPath(root(), value, home()).replace(/\/+$/, "")

    if (!cleaned || (root() && typed === current)) return { query: value, items: [] }
    const directories = (await search(value)).map((absolute) => ({ absolute, type: "directory" as const }))

    if (!policy.includeFiles) return { query: value, items: directories.slice(0, 5) }
    const base = location()?.directory

    if (!base) return { query: value, items: directories.slice(0, 5) }
    const query = pickerRelativePath(base, pickerAbsoluteInput(cleaned, home(), root() || base))

    if (query === undefined) return { query: value, items: directories.slice(0, 5) }

    const files = await sdk.api.file
      .find({
        location: location(),
        query,
        type: "file",
        limit: 20,
      })
      .then((result) => result.data)
      .catch(() => [])

    const results = [
      ...directories,
      ...files.map((entry) => ({ absolute: pickerAbsolutePath(entry.path, base), type: "file" as const })),
    ]

    return {
      query: value,
      items: Array.from(new Map(results.map((result) => [result.absolute, result])).values()).slice(0, 8),
    }
  })

  const currentSuggestions = createMemo(() => currentPickerSuggestions(suggestions.latest, input()))

  async function load(path: string, generation: number, eager = false) {
    const key = path.replace(/\/+$/, "")
    setError(false)
    const absolute = absoluteTreePath(root(), key)
    const existing = listings.get(key)

    if (existing && !eager) loads.promote(`${generation}:${key}`)

    const request =
      existing ??
      loads.schedule(`${generation}:${key}`, eager ? "background" : "user", () => {
        if (!activeTreeNavigation(generation, navigation)) return Promise.resolve(undefined)
        const current = location()

        if (!current) return Promise.resolve(undefined)

        return listPickerDirectory(sdk, current, absolute).catch(() => undefined)
      })

    listings.set(key, request)
    const nodes = await request

    if (!activeTreeNavigation(generation, navigation)) return false

    if (!nodes) {
      listings.delete(key)

      if (!key) setError(true)

      return false
    }

    tree?.batch(policy.entries(key, nodes).map((item) => ({ type: "add", path: item })))

    if (!eager && advanceTreePreload(advanced, key)) {
      for (const directory of preloadTreeDirectories(key, nodes)) void load(directory, generation, true)
    }

    return true
  }

  async function navigate(path: string) {
    if (folder.busy) return
    const value = policy.navigation(pickerAbsoluteInput(cleanPickerInput(path), home(), root() || start() || home()))

    if (!value) return
    const token = ++navigation
    setLoading(true)
    setRootValid(false)
    setSelected("")
    setFolder({ open: false, name: "", error: "" })
    setSuggestionsOpen(false)
    setActiveSuggestion(-1)
    setRoot(value)
    setInput(displayPickerPath(value, value, home()))
    listings.clear()
    advanced.clear()
    tree?.resetPaths([])
    const valid = await load("", token)

    if (!activeTreeNavigation(token, navigation)) return
    setRootValid(valid)
    setLoading(false)
  }

  async function createFolder() {
    if (folder.busy || !rootValid()) return
    const name = folder.name.trim()

    if (!name || name === "." || name === ".." || /[/\\]/.test(name) || name.includes("\u0000")) {
      setFolder("error", language.t("dialog.directory.invalidFolderName"))

      return
    }

    const token = navigation
    setFolder({ busy: true, error: "" })

    try {
      await sdk.api.file.mkdir({ location: location(), path: root(), name })

      if (!activeTreeNavigation(token, navigation)) return
      listings.delete("")
      tree?.add(`${name}/`)
      tree?.getItem(`${name}/`)?.select()
      tree?.getItem(`${name}/`)?.focus()
      setFolder({ open: false, name: "" })
    } catch (cause) {
      if (!activeTreeNavigation(token, navigation)) return
      setFolder(
        "error",
        language.t(
          isConflictError(cause)
            ? "dialog.directory.folderExists"
            : isInvalidRequestError(cause) && cause.field === "name"
              ? "dialog.directory.invalidFolderName"
              : "dialog.directory.createFolderError",
        ),
      )
    } finally {
      setFolder("busy", false)
    }
  }

  function complete() {
    const items = currentSuggestions()
    const match = items[activeSuggestion()] ?? items[0]

    if (!match) return
    const value = displayPickerPath(match.absolute, input(), home())
    setInput(match.type === "directory" && !value.endsWith("/") ? value + "/" : value)

    if (match.type === "file") {
      setSelected(policy.selection(root(), pickerFileSearchQuery(root(), match.absolute, home())) ?? "")
      setSuggestionsOpen(false)
      setActiveSuggestion(-1)
    }
  }

  function chooseSuggestion(suggestion: { absolute: string; type: "file" | "directory" }) {
    if (suggestion.type === "directory") {
      void navigate(suggestion.absolute)

      return
    }

    setInput(displayPickerPath(suggestion.absolute, input(), home()))
    setSelected(policy.selection(root(), pickerFileSearchQuery(root(), suggestion.absolute, home())) ?? "")
    setSuggestionsOpen(false)
    setActiveSuggestion(-1)
  }

  function moveSuggestion(delta: -1 | 1) {
    setSuggestionsOpen(true)
    setActiveSuggestion((current) => nextSuggestionIndex(current, delta, currentSuggestions().length))
  }

  function activeSuggestionValue() {
    const items = currentSuggestions()

    return items[activeSuggestion()] ?? items[0]
  }

  const keyActions = new Map([
    ["ArrowDown", () => moveSuggestion(1)],
    ["ArrowUp", () => moveSuggestion(-1)],
    [
      "Enter",
      () => {
        const suggestion = activeSuggestionValue()

        if (suggestion) chooseSuggestion(suggestion)

        if (!suggestion) void navigate(input())
      },
    ],
    ["Tab", complete],
  ])

  function handleInputKey(event: KeyboardEvent) {
    const action = keyActions.get(event.key)

    if (!action) return

    if (event.key === "Tab" && event.shiftKey) return
    event.preventDefault()
    action()
  }

  function resolve() {
    const path = policy.result(root(), selected(), rootValid())

    if (!path) return
    props.onSelect(props.multiple ? [path] : path)
    dialog.close()
  }

  onMount(() => {
    const closeSuggestions = (event: PointerEvent) => {
      if (event.target instanceof Node && pathArea?.contains(event.target)) return
      setSuggestionsOpen(false)
      setActiveSuggestion(-1)
    }

    document.addEventListener("pointerdown", closeSuggestions)
    onCleanup(() => document.removeEventListener("pointerdown", closeSuggestions))
    tree = new FileTree({
      paths: [],
      flattenEmptyDirectories: false,
      initialExpansion: "closed",
      stickyFolders: true,
      unsafeCSS: `
        button[data-type="item"] {
          background: transparent !important;
          box-shadow: none !important;
        }
        button[data-type="item"]:hover {
          background: var(--v2-overlay-simple-overlay-hover) !important;
        }
        button[data-type="item"]:focus-visible {
          outline: none !important;
          box-shadow: none !important;
        }
        [data-file-tree-virtualized-scroll] {
          overscroll-behavior: contain;
          scrollbar-width: thin;
        }
      `,
      onExpansionChange(change) {
        if (change.expanded) void load(change.path, navigation)
      },
      onSelectionChange(paths) {
        const path = paths.at(-1)
        setSelected(path ? (policy.selection(root(), path) ?? "") : "")
      },
    })

    if (!container) return
    tree.render({ containerWrapper: container })
    tree.getFileTreeContainer()?.classList.add("directory-picker-tree")
  })

  createEffect(() => {
    const path = start()

    if (!path || !location() || root()) return
    void navigate(path)
  })

  onCleanup(() => {
    navigation++
    tree?.cleanUp()
  })

  return (
    <Dialog size="large" class="directory-picker">
      <DialogHeader>
        <DialogTitle>{props.title ?? language.t("command.project.open")}</DialogTitle>
      </DialogHeader>
      <Divider />
      <DialogBody class="directory-picker-body pt-4!">
        <div class="directory-picker-path" ref={pathArea}>
          <TextInput
            value={input()}
            autofocus
            autocomplete="off"
            spellcheck={false}
            disabled={folder.busy}
            class="!w-full"
            onInput={(event) => {
              setInput(cleanPickerInput(event.currentTarget.value))
              setSelected("")
              setSuggestionsOpen(true)
              setActiveSuggestion(-1)
            }}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={suggestionsOpen()}
            aria-controls="directory-picker-suggestions"
            aria-activedescendant={
              activeSuggestion() >= 0 ? `directory-picker-suggestion-${activeSuggestion()}` : undefined
            }
            onKeyDown={handleInputKey}
          />
          <div class="directory-picker-actions">
            <Button size="small" variant="ghost" disabled={folder.busy} onClick={() => void navigate(home())}>
              ~
            </Button>
            <Button
              size="small"
              variant="ghost"
              disabled={folder.busy}
              onClick={() => void navigate(pickerRoot(root()) || root())}
            >
              {language.t("dialog.directory.root")}
            </Button>
            <Button
              size="small"
              variant="ghost"
              disabled={folder.busy}
              onClick={() => void navigate(pickerParent(root()))}
            >
              {language.t("dialog.directory.parent")}
            </Button>
          </div>
          <Show when={suggestionsOpen() && currentSuggestions().length > 0}>
            <div id="directory-picker-suggestions" role="listbox" class="directory-picker-suggestions">
              <For each={currentSuggestions()}>
                {(suggestion, index) => (
                  <button
                    id={`directory-picker-suggestion-${index()}`}
                    data-directory-path={suggestion.absolute}
                    role="option"
                    aria-selected={index() === activeSuggestion()}
                    data-active={index() === activeSuggestion() ? "" : undefined}
                    onPointerMove={() => setActiveSuggestion(index())}
                    onClick={() => chooseSuggestion(suggestion)}
                  >
                    {displayPickerPath(suggestion.absolute, input(), home())}
                    {suggestion.type === "directory" ? "/" : ""}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
        <Show when={!policy.includeFiles && folder.open}>
          <form
            class="directory-picker-create"
            onSubmit={(event) => {
              event.preventDefault()
              void createFolder()
            }}
          >
            <TextInput
              ref={(element) => queueMicrotask(() => element.focus())}
              class="directory-picker-name"
              aria-label={language.t("dialog.directory.folderName")}
              placeholder={language.t("dialog.directory.folderName")}
              aria-describedby={folder.error ? "directory-picker-create-error" : undefined}
              invalid={!!folder.error}
              value={folder.name}
              disabled={folder.busy}
              autocomplete="off"
              onInput={(event) => setFolder({ name: event.currentTarget.value, error: "" })}
            />
            <Button
              size="small"
              variant="neutral"
              type="button"
              disabled={folder.busy}
              onClick={() => setFolder({ open: false, name: "", error: "" })}
            >
              {language.t("dialog.directory.cancelNewFolder")}
            </Button>
            <Button size="small" variant="contrast" type="submit" disabled={folder.busy || !folder.name.trim()}>
              {language.t(folder.busy ? "dialog.directory.creatingFolder" : "dialog.directory.createFolder")}
            </Button>
            <Show when={folder.error}>
              <div id="directory-picker-create-error" role="alert" class="directory-picker-create-error">
                {folder.error}
              </div>
            </Show>
          </form>
        </Show>
        <div
          class="directory-picker-browser"
          ref={container}
          // The modal's scroll lock sees only the shadow host, not the tree's inner scroller.
          on:touchmove={(event) => event.stopPropagation()}
          onWheel={(event) => {
            const scroller = tree
              ?.getFileTreeContainer()
              ?.shadowRoot?.querySelector<HTMLElement>("[data-file-tree-virtualized-scroll]")

            if (!scroller) return

            const next = nextTreeScrollTop(
              scroller.scrollTop,
              event.deltaY,
              scroller.scrollHeight,
              scroller.clientHeight,
            )

            if (next === scroller.scrollTop) return
            event.preventDefault()
            scroller.scrollTop = next
            scroller.dispatchEvent(new Event("scroll"))
          }}
        >
          <Show when={loading()}>
            <div class="directory-picker-state">{language.t("common.loading")}</div>
          </Show>
          <Show when={!loading() && error()}>
            <div class="directory-picker-state">{language.t("dialog.directory.readError")}</div>
          </Show>
        </div>
        <div class="directory-picker-selection">{policy.result(root(), selected(), rootValid())}</div>
      </DialogBody>
      <DialogFooter>
        <Show when={!policy.includeFiles}>
          <Button
            class="directory-picker-new-folder"
            variant="neutral"
            disabled={folder.open || folder.busy || !rootValid() || loading()}
            onClick={() => setFolder("open", true)}
          >
            {language.t("dialog.directory.newFolder")}
          </Button>
        </Show>
        <Button variant="neutral" onClick={() => dialog.close()}>
          {language.t("common.cancel")}
        </Button>
        <Button
          variant="contrast"
          disabled={folder.busy || !policy.result(root(), selected(), rootValid())}
          onClick={resolve}
        >
          {action[policy.action]}
        </Button>
      </DialogFooter>
    </Dialog>
  )
}
