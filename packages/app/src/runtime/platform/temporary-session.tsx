import { MemoryRouter } from "@solidjs/router"
import { createEffect, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal, render } from "solid-js/web"
import { TemporaryToggle } from "@/shell/titlebar/temporary-toggle"
import { AppBaseProviders, AppInterface } from "@/app"
import { useLanguage, type Locale } from "@/runtime/i18n/language"
import { PlatformProvider, type Platform } from "./platform"
import { createWebPlatform } from "./web"
import { createApiForServer } from "@/runtime/server/api"
import { ServerConnection } from "@/runtime/server/registry"
import { useTabs } from "@/shell/tabs/tabs"
import { ServerScope } from "@/runtime/server/scope"
import { clearSessionMessageHandoffs } from "@/session/handoff"
import { flushPersisted } from "@/runtime/persistence/persist"
import { Persist } from "@/runtime/persistence/storage"
import { useGlobal } from "@/runtime/server/runtime"
import { initialLayout } from "@/shell/state/layout"
import { defaultSettings, type Settings } from "@/settings/model"
import type { PromptModel } from "@/composer/persistence"
import { retainTemporaryWindow, type TemporaryWindow } from "./temporary-window"
import pkg from "../../../package.json"

const [activity, setActivity] = createStore({ active: false })

let privateTelemetry = false
let endTemporary: (() => void) | undefined

export const isTemporarySessionActive = () => activity.active

/** Ordinary navigation keeps its destination focus instead of returning to the entry toggle. */
export const closeTemporarySession = () => endTemporary?.()

// A late asynchronous failure cannot reliably be attributed after its private owner is disposed.
// Once this document has hosted private work, keep automatic telemetry off until the next reload.
export const temporaryTelemetrySuppressed = () => privateTelemetry

/** Mount a memory-only app scope in the current document; keep the ordinary draft untouched. */
export function openTemporarySession(input: {
  parent: ServerConnection.HttpBase
  directory?: string
  projectDirectory?: string
  worktree?: string
  branch?: string
  model?: PromptModel
  sidebarOpen: boolean
  navigation: NonNullable<Platform["parentNavigation"]>
  appearance: Settings["appearance"]
  anchor: HTMLElement
  locale: Locale
  failed: (kind: "open" | "close", retry?: () => void) => void
}) {
  if (activity.active) return
  // Start saving the ordinary draft before switching focus, including during its debounce window.
  flushPersisted()
  privateTelemetry = true
  const api = createApiForServer({ server: input.parent })
  const web = createWebPlatform(pkg.version, { temporary: true })
  // Copy presentation preferences only, never the ordinary conversation or draft stores.
  const layout = initialLayout()
  const target = Persist.global("layout")
  void web.platform
    .storage?.(target.storage)
    ?.setItem(
      target.key,
      JSON.stringify({ ...layout, sidebar: { ...layout.sidebar, webCollapsed: !input.sidebarOpen } }),
    )
  void web.platform
    .storage?.()
    ?.setItem("settings.v3", JSON.stringify({ ...defaultSettings, appearance: input.appearance }))
  const root = document.getElementById("root")
  const column = root?.querySelector<HTMLElement>(".web-shell-column")
  const surface = column ?? root
  const focus = document.activeElement
  const inert = surface?.inert ?? false
  const ariaHidden = surface?.getAttribute("aria-hidden")
  const visibility = surface?.style.visibility ?? ""
  const overflow = document.body.style.overflow
  const portals = Array.from(document.body.children)
    .filter(
      (element): element is HTMLElement =>
        element instanceof HTMLElement &&
        element !== root &&
        !["SCRIPT", "STYLE", "LINK"].includes(element.tagName) &&
        !element.matches(".chat-navigation-drawer, .chat-navigation-overlay") &&
        !element.querySelector(".chat-navigation-drawer, .chat-navigation-overlay"),
    )
    .map((element) => ({ element, inert: element.inert, visibility: element.style.visibility }))
  setActivity("active", true)
  const host = document.createElement("div")
  host.dataset.temporaryRoot = ""
  Object.assign(host.style, {
    position: "fixed",
    inset: "0",
    display: "flex",
    "flex-direction": "column",
    zIndex: "1",
    padding: column ? "0" : "1px",
    "box-sizing": "border-box",
  })
  const position = () => {
    if (!column) return
    const rect = column.getBoundingClientRect()
    Object.assign(host.style, {
      inset: "auto",
      top: `${rect.top}px`,
      left: `${rect.left}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    })
  }
  const observer = new ResizeObserver(position)
  if (column) {
    web.platform.parentNavigation = input.navigation
    observer.observe(column)
    observer.observe(document.documentElement)
    window.addEventListener("resize", position)
    position()
  }
  const app = document.createElement("div")
  Object.assign(app.style, {
    display: "flex",
    flex: "1",
    minHeight: "0",
    flexDirection: "column",
    visibility: "hidden",
  })
  host.append(app)

  if (surface) {
    surface.inert = true
    surface.setAttribute("aria-hidden", "true")
  }

  for (const { element } of portals) {
    element.inert = true
    element.style.visibility = "hidden"
  }

  document.body.style.overflow = "hidden"
  document.body.append(host)

  const [state, setState] = createStore<{
    window?: TemporaryWindow
    ready: boolean
    startupReady: boolean
    composerReady: boolean
  }>({ ready: false, startupReady: false, composerReady: false })
  let ended = false
  let lease: ReturnType<typeof retainTemporaryWindow> | undefined
  let dispose: (() => void) | undefined

  const leave = (restoreFocus = true) => {
    if (ended) return
    ended = true
    endTemporary = undefined
    observer.disconnect()
    window.removeEventListener("resize", position)
    window.removeEventListener("pagehide", leavePage)
    dispose?.()
    web.dispose()

    if (state.window)
      clearSessionMessageHandoffs(
        ServerScope.fromServerKey(ServerConnection.key({ type: "http", http: state.window.server })),
      )
    host.remove()

    for (const { element, inert, visibility } of portals) {
      element.inert = inert
      element.style.visibility = visibility
    }

    if (surface) {
      surface.inert = inert
      surface.style.visibility = visibility
      if (ariaHidden === null || ariaHidden === undefined) surface.removeAttribute("aria-hidden")
      else surface.setAttribute("aria-hidden", ariaHidden)
    }

    document.body.style.overflow = overflow
    setActivity("active", false)

    if (!restoreFocus) return
    if (focus instanceof HTMLElement && focus.isConnected) focus.focus()
    // Suspending the entry tooltip recreates its button; resolve the replacement after reactivation.
    if (!(focus instanceof HTMLElement) || !focus.isConnected)
      queueMicrotask(() => {
        if (!activity.active && input.anchor.isConnected)
          input.anchor.querySelector<HTMLButtonElement>("button[aria-pressed]")?.focus()
      })
  }

  const revoke = (run: () => Promise<void>) => {
    void run().catch(() => input.failed("close", () => revoke(run)))
  }

  const close = (restoreFocus = true) => {
    if (ended) return
    // Local teardown is synchronous. Remote resource cleanup must not hold the toggle hostage.
    leave(restoreFocus)
    if (lease) revoke(lease.close)
  }

  const leavePage = () => {
    lease?.release()
    leave()
  }

  web.platform.closeTemporary = async () => close()
  endTemporary = () => close(false)
  web.platform.active = () => !ended && state.ready && !web.platform.parentNavigation?.opened()
  const ready = () => {
    if (ended || state.ready || !state.startupReady || !state.composerReady) return
    setState("ready", true)
    app.style.visibility = ""
    host.style.background = "var(--v2-background-bg-base)"

    if (surface) surface.style.visibility = "hidden"
    // Navigation remains interactive during startup. Do not take focus back from its search or drawer.
    const focused = document.activeElement
    if (
      web.platform.active?.() !== false &&
      (!(focused instanceof HTMLElement) ||
        focused === document.body ||
        host.contains(focused) ||
        surface?.contains(focused))
    )
      app.querySelector<HTMLElement>('[data-component="composer-editor"]')?.focus()
  }
  web.platform.readyTemporary = (composerReady) => {
    if (ended || state.ready) return
    setState("composerReady", composerReady)
    ready()
  }
  const failed = () => {
    if (ended || state.ready) return
    close()
    input.failed("open")
  }
  // Error boundaries can report during render; dispose after their current render finishes.
  web.platform.failTemporary = () => queueMicrotask(failed)

  window.addEventListener("pagehide", leavePage, { once: true })
  dispose = render(
    () => (
      <PlatformProvider value={web.platform}>
        <AppBaseProviders locale={input.locale} portalMount={app}>
          <Show when={!state.ready}>
            <Portal mount={host}>
              <TemporaryPending close={close} anchor={input.anchor} />
            </Portal>
          </Show>
          <Show when={state.window} keyed>
            {(value) => {
              const connection: ServerConnection.Http = { type: "http", http: value.server }

              return (
                <AppInterface
                  router={MemoryRouter}
                  canonicalLocalServer={ServerConnection.key(connection)}
                  servers={[connection]}
                >
                  <TemporaryStart
                    input={value}
                    projectDirectory={input.projectDirectory}
                    worktree={input.worktree}
                    branch={input.branch}
                    model={input.model}
                    ready={() => {
                      if (ended) return
                      setState("startupReady", true)
                      ready()
                    }}
                    failed={failed}
                  />
                </AppInterface>
              )
            }}
          </Show>
        </AppBaseProviders>
      </PlatformProvider>
    ),
    app,
  )

  void api.temporary.create().then(
    (value) => {
      if (ended) {
        revoke(() => api.temporary.close({ id: value.id }))

        return
      }

      const privateWindow: TemporaryWindow = {
        type: "opencode.temporary.opened",
        id: value.id,
        parent: input.parent,
        server: { ...input.parent, url: `${input.parent.url.replace(/\/$/, "")}${value.basePath}` },
        directory: input.directory,
      }

      lease = retainTemporaryWindow(privateWindow, () => {
        leave()
        input.failed("open")
      })
      setState("window", privateWindow)
    },
    () => {
      if (ended) return
      leave()
      input.failed("open")
    },
  )
}

function TemporaryStart(props: {
  input: TemporaryWindow
  projectDirectory?: string
  worktree?: string
  branch?: string
  model?: PromptModel
  ready: () => void
  failed: () => void
}) {
  const tabs = useTabs()
  const global = useGlobal()
  // Hydrate the private tab store before routing; an initial asynchronous transition can suspend the draft.
  let started = false
  createEffect(() => {
    if (started || !tabs.ready() || !props.input.directory) return
    started = true
    const connection: ServerConnection.Http = { type: "http", http: props.input.server }
    const context = global.ensureServerCtx(connection)
    const directory = props.projectDirectory ?? props.input.directory
    context.projects.open(directory)
    context.projects.touch(directory)
    const location = { directory: props.input.directory }
    // The composer can appear ready before its agents or workspace resolve. Join their
    // cached loads before revealing it, and retain failures for startup recovery.
    void Promise.all([
      context.data.location.syncInfo(location),
      context.data.project.sync(),
      context.data.location.vcs.sync(location),
      props.worktree && props.worktree !== "main" && props.worktree !== "create"
        ? context.data.location.vcs.sync({ directory: props.worktree })
        : undefined,
      context.data.location.config.sync(location),
      context.data.location.provider.sync(location),
      context.data.location.model.sync(location),
      context.data.location.agent.sync(location),
      tabs.newDraft(
        {
          server: ServerConnection.key(connection),
          directory: props.input.directory,
          worktree: props.worktree,
          branch: props.branch,
        },
        undefined,
        props.model,
      ),
    ])
      .then(props.ready)
      .catch(props.failed)
  })

  return null
}

function TemporaryPending(props: { close: () => void; anchor: HTMLElement }) {
  const language = useLanguage()
  const bounds = () => {
    const rect = props.anchor.getBoundingClientRect()

    return { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
  }
  const [position, setPosition] = createStore(bounds())
  const update = () => setPosition(bounds())
  const observer = new ResizeObserver(update)
  observer.observe(document.documentElement)
  observer.observe(props.anchor)
  window.addEventListener("resize", update)
  onCleanup(() => {
    observer.disconnect()
    window.removeEventListener("resize", update)
  })

  return (
    <div
      class="fixed flex items-center bg-v2-background-bg-deep"
      style={{
        top: `${position.top}px`,
        left: `${position.left}px`,
        width: `${position.width}px`,
        height: `${position.height}px`,
      }}
    >
      <TemporaryToggle label={language.t("temporary.label")} active busy onClick={props.close} />
      <span role="status" class="sr-only">
        {language.t("temporary.starting")}
      </span>
    </div>
  )
}
