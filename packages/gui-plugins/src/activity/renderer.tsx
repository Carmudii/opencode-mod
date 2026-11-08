import { lazy, Show, Suspense } from "solid-js"
import { Command, Panel, SettingsPage, Slot, type PanelTab, type Plugin, usePanel } from "@opencode/plugin/gui"
import type Activity from "./index"

const setup: Plugin.Setup<typeof Activity> = (ctx) => {
  const ActivityPanel = lazy(() => import("./panel"))
  const Settings = lazy(() => import("./settings"))
  const AutoBackground = lazy(() => import("./auto-background"))

  const tab: PanelTab = {
    id: "main",
    pinned: true,
    closable: false,
    get title() {
      return ctx.t("title")
    },
  }

  ctx.add(Panel, {
    id: "main",
    region: "side",
    mobile: {
      get title() {
        return ctx.t("title")
      },
      order: 25,
      kind: "menu",
      icon: "terminal",
    },
    list: () => [tab],
    render: (props) => {
      const frame = usePanel()

      return (
        <Show when={frame.visible()}>
          <Suspense fallback={<div role="status">{ctx.t("loading")}</div>}>
            <ActivityPanel session={props.session} />
          </Suspense>
        </Show>
      )
    },
  })
  ctx.add(
    Command,
    (): Command => ({
      id: "open",
      title: ctx.t("open"),
      group: ctx.t("command.category.view"),
      featured: true,
      enabled: !!ctx.sessions.current(),
      run() {
        const session = ctx.sessions.current()

        if (session) ctx.layout.open("activity:main", session)
      },
    }),
  )
  ctx.add(SettingsPage, {
    id: "background",
    page: "general",
    section: "general",
    get title() {
      return ctx.t("settings.title")
    },
    get entries() {
      return [{ id: "activity-background", title: ctx.t("settings.title"), keywords: "shell subagent delay" }]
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
        when={
          ctx.stores.background.value.enabled &&
          ctx.sessions
            .list()
            .some(
              (session) =>
                session.server.data.session.status(session.id) === "running" &&
                !session.server.data.session.get(session.id)?.parentID,
            )
        }
      >
        <Suspense>
          <AutoBackground />
        </Suspense>
      </Show>
    ),
  })
}

export default setup
