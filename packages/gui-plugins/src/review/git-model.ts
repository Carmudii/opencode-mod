import type { GitWorkspace } from "@opencode/schema/git-workspace"
import { batch, createMemo, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { createLatest, usePlugin, type MountedSession } from "@opencode/plugin/gui"
import type Review from "./index"

export type GitTab = "changes" | "branches" | "remotes" | "history" | "stashes"

type Action = {
  label: string
  detail?: string
  danger?: boolean
  request: () => Promise<{ data: GitWorkspace.Status }>
  done?: () => void
}

export function createGitWorkspace(props: { session: MountedSession; onChanged: () => void }) {
  const ctx = usePlugin<typeof Review>()

  const [state, setState] = createStore<{
    tab: GitTab
    revision: number
    pending: string
    error: string
    success: string
    confirm?: Action
    logRef: string
    offset: number
    message: string
  }>({ tab: "changes", revision: 0, pending: "", error: "", success: "", logRef: "", offset: 0, message: "" })

  const lifetime = { ended: false }

  onCleanup(() => {
    lifetime.ended = true
  })
  const alive = () => !lifetime.ended && !ctx.signal.aborted
  const location = { directory: props.session.directory }
  // Always resolve the live client: reconnecting or re-authenticating replaces it under the same ServerRef.
  const api = () => props.session.server.client.git.workspace

  const source = createMemo(
    () =>
      props.session.server.connected && {
        client: api(),
        revision: state.revision,
      },
  )

  const status = createLatest(source, (input, signal) => input.client.status({ location }, { signal }))

  const branches = createLatest(
    createMemo(() => state.tab === "branches" && source()),
    (input, signal) => input.client.branch.list({ location }, { signal }),
  )

  const remotes = createLatest(
    createMemo(() => state.tab === "remotes" && source()),
    (input, signal) => input.client.remote.list({ location }, { signal }),
  )

  const stashes = createLatest(
    createMemo(() => state.tab === "stashes" && source()),
    (input, signal) => input.client.stash.list({ location }, { signal }),
  )

  const history = createLatest(
    createMemo(() => {
      const current = source()

      if (state.tab !== "history" || !current) return undefined

      return { ...current, ref: state.logRef || undefined, offset: state.offset }
    }),
    async (input, signal) => ({
      ...(await input.client.log({ location, ref: input.ref, offset: input.offset, limit: 50 }, { signal })),
      ref: input.ref ?? "",
      offset: input.offset,
    }),
  )

  const active = () => {
    if (state.tab === "branches") return branches

    if (state.tab === "remotes") return remotes

    if (state.tab === "history") return history

    if (state.tab === "stashes") return stashes

    return status
  }

  const error = () => {
    if (state.error) return state.error
    const cause = status.error ?? active().error

    return cause instanceof Error ? cause.message : cause ? ctx.t("common.requestFailed") : undefined
  }

  const busy = () =>
    !!state.pending || status.loading || !!status.error || !status.latest || !props.session.server.connected

  const refresh = () => setState("revision", (revision) => revision + 1)

  const execute = (action: Action) => {
    if (busy()) return
    setState({ pending: action.label, error: "", success: "", confirm: undefined })
    void action
      .request()
      .then(() => {
        if (!alive()) return
        action.done?.()
        setState("success", ctx.t("workspace.completed", { action: action.label }))
      })
      .catch((cause) => {
        if (!alive()) return
        setState("error", cause instanceof Error ? cause.message : ctx.t("common.requestFailed"))
      })
      .finally(() => {
        if (!alive()) return
        batch(() => {
          setState("pending", "")
          refresh()
        })
        // A rejected pull or stash application may still change refs or leave conflicts. Refresh, never retry it.
        props.session.server.data.location.vcs.invalidate(location)
        props.onChanged()
      })
  }

  const stage = (paths: readonly string[], unstage = false) => {
    // A rename occupies two index paths; unstaging only its destination would leave a staged deletion.
    const originals = new Map(status.latest?.data.entries.map((entry) => [entry.path, entry.originalPath]))

    const selected = [
      ...new Set(
        paths.flatMap((path) => {
          const original = originals.get(path)

          return original ? [original, path] : [path]
        }),
      ),
    ]

    const first = selected[0]

    if (first === undefined) return
    execute({
      label: ctx.t(unstage ? "workspace.unstage" : "workspace.stage"),
      request: () => api()[unstage ? "unstage" : "stage"]({ location, paths: [first, ...selected.slice(1)] }),
    })
  }

  return {
    state,
    setState,
    location,
    api,
    status,
    branches,
    remotes,
    stashes,
    history,
    active,
    error,
    busy,
    refresh,
    stage,
    execute,
    confirm: (action: Action) => setState("confirm", action),
    statusValue: () => status.latest?.data,
    entries: () => status.latest?.data.entries ?? [],
  }
}

export type GitModel = ReturnType<typeof createGitWorkspace>
