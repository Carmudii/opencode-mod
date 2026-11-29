import { lazy, Show, Suspense } from "solid-js"
import { SettingsPage, Slot, type Plugin } from "@opencode/plugin/gui"
import type Activity from "./index"

const setup: Plugin.Setup<typeof Activity> = (ctx) => {
  const Settings = lazy(() => import("./settings"))
  const AutoBackground = lazy(() => import("./auto-background"))

  ctx.add(SettingsPage, {
    id: "background",
    page: "general",
    section: "general",
    get title() {
      return ctx.t("settings.title")
    },
    get entries() {
      return [
        { id: "activity-background", title: ctx.t("settings.title"), keywords: "shell subagent background commands" },
        { id: "activity-background-delay", title: ctx.t("settings.delay"), keywords: "timeout seconds shell subagent" },
      ]
    },
    render: () => (
      <Suspense>
        <Settings />
      </Suspense>
    ),
  })
  // Idle sessions never load the controller chunk or hydrate process inventories.
  ctx.add(Slot, {
    at: "window.bottom",
    render: () => (
      <Show
        when={ctx.sessions.list().some((session) => {
          if (session.pending || !session.server.connected || !session.server.compatible) return false

          const data = session.server.data.session
          const root = data.get(session.id)

          return !!root && !root.parentID && data.status(session.id) === "running"
        })}
      >
        <Suspense>
          <AutoBackground />
        </Suspense>
      </Show>
    ),
  })
}

export default setup
