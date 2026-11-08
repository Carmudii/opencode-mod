import { PersistentTerminals } from "../terminal/contract"
import { Button } from "@opencode/ui/button"
import { createMemo, For, onCleanup, Show, Switch, Match } from "solid-js"
import { createStore } from "solid-js/store"
import { createLatest, Style, usePlugin, type MountedSession } from "@opencode/plugin/gui"
import type Activity from "./index"
import { activityRows, loadFamily, type ActivityRow } from "./model"
import ShellDetails from "./shell"
import AgentDetails from "./agent"
import css from "./activity.css?inline"

export default function ActivityPanel(props: { session: MountedSession }) {
  const ctx = usePlugin<typeof Activity>()

  ctx.add(Style, css)

  return (
    <Show keyed when={props.session.key}>
      {(_key) => <SessionActivity session={props.session} />}
    </Show>
  )
}

function SessionActivity(props: { session: MountedSession }) {
  const ctx = usePlugin<typeof Activity>()
  const root = () => props.session.server.data.session.root(props.session.id)

  const [view, updateView] = ctx.storage.memory<{
    selected?: ActivityRow
    detail: boolean
    running: boolean
    collapsed: string[]
  }>(`view:${props.session.key}`, {
    initial: { detail: false, running: false, collapsed: [] },
  })

  const [request, setRequest] = createStore({ revision: 0 })
  const refresh = () => setRequest("revision", (value) => value + 1)

  const timer = setInterval(() => {
    if (!inventory.loading) refresh()
  }, 5000)

  onCleanup(() => clearInterval(timer))

  const inventory = createLatest(
    () => ({
      key: props.session.key,
      root: root(),
      client: props.session.server.client,
      revision: request.revision,
      terminals: ctx.use(PersistentTerminals)(),
    }),
    async (input, signal) => {
      const server = props.session.server
      const sessions = await loadFamily(server, input.root, signal)

      if (signal.aborted) return

      const directories = [...new Set(sessions.map((session) => session.location.directory))]

      const hydration = await Promise.allSettled([
        ...sessions.map((session) => server.data.session.message.sync(session.id)),
        ...sessions.flatMap((session) => [
          server.data.session.permission.sync(session.id),
          server.data.session.form.sync(session.id),
        ]),
        ...directories.map((directory) => server.data.shell.sync({ directory })),
      ])

      if (signal.aborted) return

      const terminals = input.terminals

      const results =
        terminals.status === "active"
          ? await Promise.allSettled(sessions.map((session) => terminals.value.list(server, session.id)))
          : []

      if (signal.aborted) return

      return {
        key: input.key,
        root: input.root,
        sessions,
        terminals: results.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
        terminalError: results.some((result) => result.status === "rejected"),
        partial: hydration.some((result) => result.status === "rejected"),
      }
    },
  )

  const snapshot = () => (inventory.latest?.key === props.session.key ? inventory.latest : undefined)

  const rows = createMemo(() =>
    activityRows({
      root: snapshot()?.root ?? root(),
      sessions: snapshot()?.sessions.map((info) => props.session.server.data.session.get(info.id) ?? info) ?? [],
      messages: (id) => props.session.server.data.session.message.list(id),
      shells: (id) => props.session.server.data.shell.listBySession(id),
      terminals: snapshot()?.terminals ?? [],
    }),
  )

  const status = (row: ActivityRow) => {
    if (row.kind === "shell") return row.status

    if (row.kind === "terminal") return row.info.status === "running" ? "open" : "exited"

    const data = props.session.server.data

    if (data.session.permission.list(row.id)?.length || data.session.form.list(row.id)?.length) return "waiting"

    return data.session.status(row.id) === "running" ? "running" : (row.info.outcome ?? "idle")
  }

  const label = (row: ActivityRow) => {
    const value = status(row)

    const labels = {
      running: ctx.t("status.running"),
      idle: ctx.t("status.idle"),
      succeeded: ctx.t("status.succeeded"),
      failed: ctx.t("status.failed"),
      interrupted: ctx.t("status.interrupted"),
      completed: ctx.t("status.completed"),
      exited: ctx.t("status.exited"),
      timeout: ctx.t("status.timeout"),
      killed: ctx.t("status.killed"),
      error: ctx.t("status.error"),
      streaming: ctx.t("status.streaming"),
      open: ctx.t("status.open"),
      waiting: ctx.t("status.waiting"),
    }

    return Object.entries(labels).find(([key]) => key === value)?.[1] ?? ctx.t("status.unavailable")
  }

  const selected = () => rows().find((row) => row.key === view.selected?.key) ?? view.selected

  const agent = () => {
    const row = selected()

    return row?.kind === "agent" ? row : undefined
  }

  const shell = () => {
    const row = selected()

    return row?.kind === "shell" ? row : undefined
  }

  const terminal = () => {
    const row = selected()

    return row?.kind === "terminal" ? row : undefined
  }

  const visible = createMemo(() => {
    const all = rows()
    const byID = new Map(all.flatMap((row) => (row.kind === "agent" ? [[row.id, row] as const] : [])))

    const keep = new Set(
      all.flatMap((row) =>
        !view.running || ["running", "open", "waiting", "streaming"].includes(status(row)) ? [row.key] : [],
      ),
    )

    all.forEach((row) => {
      if (!keep.has(row.key)) return

      let parent = row.parent

      while (parent) {
        const ancestor = byID.get(parent)

        if (!ancestor) break

        keep.add(ancestor.key)
        parent = ancestor.parent
      }
    })

    return all.filter((row) => {
      if (!keep.has(row.key)) return false

      let parent = row.parent

      while (parent) {
        if (view.collapsed.includes(parent)) return false

        parent = byID.get(parent)?.parent
      }

      return true
    })
  })

  const keys = createMemo(() => visible().map((row) => row.key))

  return (
    <section data-component="activity" data-detail={view.detail} aria-label={ctx.t("title")}>
      <div class="activity-toolbar">
        <strong>{ctx.t("title")}</strong>
        <label class="flex items-center gap-2">
          <input
            type="checkbox"
            checked={view.running}
            onChange={(event) =>
              updateView((draft) => {
                draft.running = event.currentTarget.checked
              })
            }
          />
          {ctx.t("running")}
        </label>
        <Button size="small" variant="ghost" disabled={inventory.loading} onClick={refresh}>
          {ctx.t("refresh")}
        </Button>
      </div>
      <Show when={inventory.error}>
        <div role="alert">{ctx.t("loadError")}</div>
      </Show>
      <Show when={snapshot()?.partial}>
        <div role="alert">{ctx.t("partial")}</div>
      </Show>
      <Show when={snapshot()?.terminalError}>
        <div role="status">{ctx.t("terminalUnavailable")}</div>
      </Show>
      <Show when={inventory.loading && !snapshot()}>
        <div role="status">{ctx.t("loading")}</div>
      </Show>
      <div class="activity-body">
        <nav class="activity-tree" aria-label={ctx.t("processes")}>
          <For each={keys()} fallback={<p>{inventory.loading ? ctx.t("loading") : ctx.t("empty")}</p>}>
            {(key) => {
              const row = () => visible().find((item) => item.key === key)!

              return (
                <div class="activity-row" style={{ "padding-inline-start": `${Math.min(row().depth, 8) * 12}px` }}>
                  <Show when={row().kind === "agent"}>
                    <button
                      type="button"
                      aria-label={ctx.t(view.collapsed.includes(row().id ?? "") ? "expand" : "collapse", {
                        name: row().title,
                      })}
                      aria-expanded={!view.collapsed.includes(row().id ?? "")}
                      onClick={() =>
                        updateView((draft) => {
                          const id = row().id

                          if (!id) return

                          draft.collapsed = draft.collapsed.includes(id)
                            ? draft.collapsed.filter((item) => item !== id)
                            : [...draft.collapsed, id]
                        })
                      }
                    >
                      {view.collapsed.includes(row().id ?? "") ? "▸" : "▾"}
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="activity-pick"
                    aria-pressed={selected()?.key === key}
                    onClick={() =>
                      updateView((draft) => {
                        draft.selected = row()
                        draft.detail = true
                      })
                    }
                  >
                    <span class="activity-title">{row().title}</span>
                    <span class="activity-muted">
                      {ctx.t(`kind.${row().kind}`)} · {label(row())}
                    </span>
                  </button>
                </div>
              )
            }}
          </For>
          <p class="activity-muted">{ctx.t("history")}</p>
        </nav>
        <div class="activity-detail" aria-label={ctx.t("details")}>
          <Button
            class="activity-back"
            size="small"
            variant="ghost"
            onClick={() =>
              updateView((draft) => {
                draft.detail = false
              })
            }
          >
            {ctx.t("back")}
          </Button>
          <Show when={selected()} fallback={<p>{ctx.t("select")}</p>}>
            {(row) => (
              <>
                <strong>{row().title}</strong>
                <Show when={row().kind !== "shell"}>
                  <p role="status">{label(row())}</p>
                </Show>
                <Show when={!rows().some((item) => item.key === row().key)}>
                  <p>{ctx.t("retained")}</p>
                </Show>
                <Show keyed when={row().key}>
                  {(_key) => (
                    <Switch>
                      <Match when={agent()}>
                        {(item) => <AgentDetails row={item()} server={props.session.server} />}
                      </Match>
                      <Match when={shell()}>
                        {(item) => (
                          <ShellDetails
                            row={item()}
                            server={props.session.server}
                            visible={!ctx.layout.narrow() || view.detail}
                          />
                        )}
                      </Match>
                      <Match when={terminal()}>
                        {(item) => (
                          <>
                            <p class="activity-muted">{item().info.cwd}</p>
                            <Show
                              when={ctx.use(PersistentTerminals)().status === "active"}
                              fallback={<p>{ctx.t("terminalProvider")}</p>}
                            >
                              {(() => {
                                const terminals = ctx.use(PersistentTerminals)()

                                return terminals.status === "active" ? (
                                  <terminals.value.View
                                    server={props.session.server}
                                    ptyID={item().id}
                                    visible={!ctx.layout.narrow() || view.detail}
                                  />
                                ) : undefined
                              })()}
                            </Show>
                          </>
                        )}
                      </Match>
                    </Switch>
                  )}
                </Show>
              </>
            )}
          </Show>
        </div>
      </div>
    </section>
  )
}
