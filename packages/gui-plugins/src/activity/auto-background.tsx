import { createKeyed, createLatest, usePlugin, type SessionRef } from "@opencode/plugin/gui"
import { createMemo, For, onCleanup } from "solid-js"
import type Activity from "./index"
import { backgroundCandidates, createBackgroundScheduler } from "./scheduler"

function runningRoot(session: SessionRef) {
  if (session.pending || !session.server.connected || !session.server.compatible) return false

  const data = session.server.data.session
  const root = data.get(session.id)

  return !!root && !root.parentID && data.status(session.id) === "running"
}

export default function AutoBackground() {
  const ctx = usePlugin<typeof Activity>()

  const keys = createMemo(() =>
    ctx.sessions
      .list()
      .filter(runningRoot)
      .map((session) => session.key),
  )

  return (
    <For each={keys()}>
      {(key) => <SessionBackground session={() => ctx.sessions.list().find((session) => session.key === key)} />}
    </For>
  )
}

function SessionBackground(props: { session: () => SessionRef | undefined }) {
  const ctx = usePlugin<typeof Activity>()
  const preferences = ctx.stores.background

  const scope = createMemo(
    () => {
      const session = props.session()

      if (!session || !runningRoot(session)) return

      const { client, data } = session.server
      const location = data.session.get(session.id)?.location

      if (!location) return

      const family = [...new Set([session.id, ...data.session.family(session.id)])].sort()
      const running = family.filter((id) => data.session.status(id) === "running").join("\n")

      return { id: session.id, client, data, location, family, running, generation: Symbol() }
    },
    undefined,
    {
      equals: (a, b) =>
        a === b ||
        (!!a &&
          !!b &&
          a.id === b.id &&
          a.client === b.client &&
          a.data === b.data &&
          a.location.directory === b.location.directory &&
          a.running === b.running &&
          a.family.join("\n") === b.family.join("\n")),
    },
  )

  const ready = createLatest(
    () => (preferences.ready() && preferences.value?.enabled ? scope() : undefined),
    async (current, signal) => {
      const { client, data, id, location } = current
      // The open-tab cache can lack descendants that already existed when this window connected.
      const ids = new Set(current.family)

      for (const parentID of ids) {
        let cursor: string | undefined

        do {
          const page = await client.session.list({ parentID, order: "asc", limit: 100, cursor }, { signal })
          signal.throwIfAborted()
          page.data.forEach((child) => {
            if (child.parentID === parentID) ids.add(child.id)
          })
          cursor = page.cursor.next ?? undefined
        } while (cursor)
      }

      // Recheck requests on a new connection, family, or enable. Other host consumers share these reads.
      // Idle descendants can outlive their worktrees. Only active sessions or cached requests need a read.
      const members = Array.from(ids).filter(
        (member) =>
          member === id ||
          data.session.status(member) === "running" ||
          !!data.session.permission.list(member)?.length ||
          !!data.session.form.list(member)?.length,
      )

      data.session.form.invalidate("global", location)
      await Promise.all([
        data.session.message.sync(id),
        data.session.form.sync("global", location),
        ...members.flatMap((member) => {
          data.session.permission.invalidate(member)
          data.session.form.invalidate(member)

          return [data.session.permission.sync(member), data.session.form.sync(member)]
        }),
      ])
      signal.throwIfAborted()

      return { generation: current.generation, ids: Array.from(ids) }
    },
  )

  const snapshot = createMemo(() => {
    const current = scope()
    const data = current?.data.session
    const family = ready.latest

    return {
      enabled:
        !!current &&
        preferences.ready() &&
        !!preferences.value?.enabled &&
        !ready.loading &&
        !ready.error &&
        family?.generation === current.generation,
      delay: preferences.value?.delay ?? 5,
      blocked:
        !!data &&
        (family?.ids.some((id) => !!data.permission.list(id)?.length || !!data.form.list(id)?.length) ||
          !!data.form.list("global", current?.location)?.length),
      candidates: current ? backgroundCandidates(current.data.session.message.list(current.id)) : [],
    }
  })

  const controller = createBackgroundScheduler({
    background: async () => {
      const current = scope()
      const state = snapshot()

      if (current && state.enabled && !state.blocked && state.candidates.length)
        await current.client.session.background({ sessionID: current.id })
    },
    onError: () => ctx.toast.show({ variant: "error", title: ctx.t("background.error") }),
  })

  onCleanup(controller.dispose)
  createKeyed(snapshot, controller.update)
  createKeyed(
    () => !!ready.error,
    () => ctx.toast.show({ variant: "error", title: ctx.t("background.waiting") }),
  )

  return null
}
