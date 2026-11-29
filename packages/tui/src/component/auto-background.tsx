import { createEffect, createMemo, createSignal, For, onCleanup, untrack } from "solid-js"
import { useConfig } from "../config"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { Keymap } from "../context/keymap"
import { useRoute } from "../context/route"
import { useSessionTabs } from "../context/session-tabs"
import { useToast } from "../ui/toast"
import { createAutoBackground } from "../util/auto-background"
import { autoBackgroundCandidates } from "../util/auto-background-candidates"

export function AutoBackground() {
  const route = useRoute()
  const tabs = useSessionTabs()
  const sessions = createMemo(() => [
    ...new Set([
      ...(tabs.enabled() ? tabs.tabs().map((tab) => tab.sessionID) : []),
      ...(route.data.type === "session" && route.data.sessionID !== "dummy" ? [route.data.sessionID] : []),
    ]),
  ])
  // Stay mounted across tab switches and setting changes, including while a
  // request is in flight. Closing a tab or the TUI disposes its timers.
  return <For each={sessions()}>{(sessionID) => <SessionAutoBackground sessionID={sessionID} />}</For>
}

function SessionAutoBackground(props: { sessionID: string }) {
  const config = useConfig()
  const client = useClient()
  const data = useData()
  const toast = useToast()
  const shortcut = Keymap.useShortcut("session.background")
  const enabled = () =>
    process.env.OPENCODE_AUTO_BACKGROUND_DISABLED !== "1" && config.data.experimental?.auto_background === true
  const [hydrated, setHydrated] = createSignal(false)
  const family = createMemo(() =>
    [...new Set([props.sessionID, ...data.session.family(props.sessionID)])].sort().join("\n"),
  )
  createEffect(() => {
    const active = enabled()
    const connected = client.connection.status() === "connected"
    family()
    const location = data.session.get(props.sessionID)?.location
    setHydrated(false)
    if (!active || !connected) return
    let stale = false
    // Restored inactive tabs may never have seen ephemeral child permission or
    // question events. Read those inventories before treating them as clear.
    void untrack(async () => {
      await data.session.sync(props.sessionID, { children: true })
      if (stale) return
      const ref = data.session.get(props.sessionID)?.location ?? location
      await Promise.all([
        ...family()
          .split("\n")
          .flatMap((id) => [data.session.permission.sync(id), data.session.form.sync(id)]),
        data.session.form.sync("global", ref),
      ])
      if (!stale) setHydrated(true)
    }).catch(() => {
      if (!stale)
        toast.show({
          variant: "warning",
          title: "Auto-background is waiting for session state",
          message: "Reconnect or use the manual background shortcut.",
        })
    })
    onCleanup(() => {
      stale = true
    })
  })
  const controller = createAutoBackground({
    background: () => client.api.session.background({ sessionID: props.sessionID }),
    onError: () =>
      toast.show({
        variant: "warning",
        title: "Auto-background could not move running work",
        message: shortcut() ? `Press ${shortcut()} to try manually.` : "Use Background blocking tools to try manually.",
      }),
  })
  createEffect(() => {
    const session = data.session.get(props.sessionID)
    controller.update({
      enabled: enabled() && client.connection.status() === "connected" && hydrated(),
      delay: (config.data.session.auto_background_delay ?? 5) * 1_000,
      blocked:
        family()
          .split("\n")
          .some(
            (id) =>
              (data.session.permission.list(id)?.length ?? 0) > 0 || (data.session.form.list(id)?.length ?? 0) > 0,
          ) || (data.session.form.list("global", session?.location)?.length ?? 0) > 0,
      candidates: autoBackgroundCandidates(data.session.message.list(props.sessionID)),
    })
  })
  onCleanup(controller.dispose)
  return null
}
