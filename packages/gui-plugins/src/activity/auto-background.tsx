import { useShowToast } from "@opencode/ui/toast"
import { createMemo, For, onCleanup } from "solid-js"
import { createKeyed, createLatest, usePlugin, type SessionRef } from "@opencode/plugin/gui"
import type Activity from "./index"
import { loadFamily } from "./model"
import { backgroundCandidates, createBackgroundScheduler } from "./scheduler"

export default function AutoBackground() {
  const ctx = usePlugin<typeof Activity>()

  const keys = createMemo(() =>
    ctx.sessions
      .list()
      .flatMap((session) =>
        session.server.data.session.status(session.id) === "running" &&
        !session.server.data.session.get(session.id)?.parentID
          ? [session.key]
          : [],
      ),
  )

  return (
    <For each={keys()}>
      {(key) => {
        const session = () => ctx.sessions.list().find((item) => item.key === key)

        return <SessionBackground session={session} />
      }}
    </For>
  )
}

function SessionBackground(props: { session: () => SessionRef | undefined }) {
  const showToast = useShowToast()
  const ctx = usePlugin<typeof Activity>()

  const family = () => {
    const session = props.session()

    return session ? [...new Set([session.id, ...session.server.data.session.family(session.id)])].sort() : []
  }

  const ready = createLatest(
    () => {
      const session = props.session()

      return session && !session.pending && session.server.connected && ctx.stores.background.value.enabled
        ? { session, client: session.server.client, family: family().join("\n") }
        : undefined
    },
    async (input, signal) => {
      const session = input.session
      const sessions = await loadFamily(session.server, session.id, signal)

      if (signal.aborted) return

      if (sessions[0]?.parentID) return

      await Promise.all(
        sessions.flatMap((item) => [
          session.server.data.session.permission.sync(item.id),
          session.server.data.session.form.sync(item.id),
          session.server.data.session.message.sync(item.id),
        ]),
      )

      if (signal.aborted) return

      await session.server.data.session.form.sync("global", session.location)

      if (signal.aborted) return

      return { key: session.key, client: input.client, family: family().join("\n") }
    },
  )

  const controller = createBackgroundScheduler({
    background: async () => {
      const session = props.session()

      if (session) await session.server.client.session.background({ sessionID: session.id })
    },
    onError: () => showToast({ variant: "error", title: ctx.t("background.error") }),
  })

  onCleanup(controller.dispose)
  // Updates an external timer, preserving its request/retry budget across tab and delay changes.
  createKeyed(() => {
    const session = props.session()
    const data = session?.server.data
    const ids = family()

    const hydrated =
      !ready.loading &&
      !ready.error &&
      ready.latest?.key === session?.key &&
      ready.latest?.client === session?.server.client &&
      ready.latest?.family === ids.join("\n")

    return {
      enabled:
        !!session &&
        ctx.stores.background.value.enabled &&
        session.server.connected &&
        hydrated &&
        !data?.session.get(session.id)?.parentID,
      delay: ctx.stores.background.value.delay,
      blocked:
        ids.some((id) => !!data?.session.permission.list(id)?.length || !!data?.session.form.list(id)?.length) ||
        !!data?.session.form.list("global", session?.location)?.length,
      candidates: session && data ? backgroundCandidates(data.session.message.list(session.id)) : [],
    }
  }, controller.update)
  createKeyed(
    () => !!ready.error,
    () => showToast({ variant: "error", title: ctx.t("background.waiting") }),
  )

  return null
}
