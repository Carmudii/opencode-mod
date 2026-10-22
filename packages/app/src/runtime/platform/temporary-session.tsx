import { MemoryRouter } from "@solidjs/router"
import { createEffect, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { render } from "solid-js/web"
import { Checkbox } from "@opencode/ui/checkbox"
import { AppBaseProviders, AppInterface } from "@/app"
import { useLanguage, type Locale } from "@/runtime/i18n/language"
import { PlatformProvider } from "./platform"
import { createWebPlatform } from "./web"
import { createApiForServer } from "@/runtime/server/api"
import { ServerConnection } from "@/runtime/server/registry"
import { useTabs } from "@/shell/tabs/tabs"
import { ServerScope } from "@/runtime/server/scope"
import { clearSessionMessageHandoffs } from "@/session/handoff"
import { flushPersisted } from "@/runtime/persistence/persist"
import { retainTemporaryWindow, type TemporaryWindow } from "./temporary-window"
import pkg from "../../../package.json"

const [activity, setActivity] = createStore({ active: false })

let privateTelemetry = false

export const isTemporarySessionActive = () => activity.active

// A late asynchronous failure cannot reliably be attributed after its private owner is disposed.
// Once this document has hosted private work, keep automatic telemetry off until the next reload.
export const temporaryTelemetrySuppressed = () => privateTelemetry

/** Mount a memory-only app scope in the current document; keep the ordinary draft untouched. */
export function openTemporarySession(input: {
  parent: ServerConnection.HttpBase
  directory?: string
  locale: Locale
  failed: (kind: "open" | "close", retry?: () => void) => void
}) {
  if (activity.active) return
  // Start saving the ordinary draft before switching focus, including during its debounce window.
  flushPersisted()
  privateTelemetry = true
  const api = createApiForServer({ server: input.parent })
  const web = createWebPlatform(pkg.version, { temporary: true })
  const root = document.getElementById("root")
  const focus = document.activeElement
  const inert = root?.inert ?? false
  const display = root?.style.display ?? ""
  const overflow = document.body.style.overflow
  const portals = Array.from(document.body.children)
    .filter(
      (element): element is HTMLElement =>
        element instanceof HTMLElement && element !== root && !["SCRIPT", "STYLE", "LINK"].includes(element.tagName),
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
    background: "var(--v2-background-bg-base)",
  })

  if (root) {
    root.inert = true
    root.style.display = "none"
  }

  for (const { element } of portals) {
    element.inert = true
    element.style.visibility = "hidden"
  }

  document.body.style.overflow = "hidden"
  document.body.append(host)

  const [state, setState] = createStore<{ window?: TemporaryWindow }>({})
  let ended = false
  let lease: ReturnType<typeof retainTemporaryWindow> | undefined
  let dispose: (() => void) | undefined

  const leave = () => {
    if (ended) return
    ended = true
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

    if (root) {
      root.inert = inert
      root.style.display = display
    }

    document.body.style.overflow = overflow
    setActivity("active", false)

    if (focus instanceof HTMLElement && focus.isConnected) focus.focus()
  }

  const revoke = (run: () => Promise<void>) => {
    void run().catch(() => input.failed("close", () => revoke(run)))
  }

  const close = () => {
    if (ended) return
    // Local teardown is synchronous. Remote resource cleanup must not hold the checkbox hostage.
    leave()
    if (lease) revoke(lease.close)
  }

  const leavePage = () => {
    lease?.release()
    leave()
  }

  web.platform.closeTemporary = async () => close()
  web.platform.active = () => !ended
  window.addEventListener("pagehide", leavePage, { once: true })
  dispose = render(
    () => (
      <PlatformProvider value={web.platform}>
        <AppBaseProviders locale={input.locale} portalMount={host}>
          <Show when={state.window} keyed fallback={<TemporaryPending close={close} />}>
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
                    failed={() => {
                      close()
                      input.failed("open")
                    }}
                  />
                </AppInterface>
              )
            }}
          </Show>
        </AppBaseProviders>
      </PlatformProvider>
    ),
    host,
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

function TemporaryStart(props: { input: TemporaryWindow; failed: () => void }) {
  const tabs = useTabs()
  // Hydrate the private tab store before routing; an initial asynchronous transition can suspend the draft.
  let started = false
  createEffect(() => {
    if (started || !tabs.ready() || !props.input.directory) return
    started = true
    void tabs
      .newDraft({
        server: ServerConnection.key({ type: "http", http: props.input.server }),
        directory: props.input.directory,
      })
      .catch(props.failed)
  })

  return null
}

function TemporaryPending(props: { close: () => void }) {
  const language = useLanguage()

  return (
    <main class="flex h-full flex-col">
      <div class="flex h-12 shrink-0 items-center justify-end px-4">
        <Checkbox checked onChange={() => props.close()}>
          {language.t("temporary.label")}
        </Checkbox>
      </div>
      <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <h1 class="text-2xl font-medium">{language.t("temporary.chat")}</h1>
        <p role="status" class="text-text-weak">
          {language.t("temporary.starting")}
        </p>
      </div>
    </main>
  )
}
