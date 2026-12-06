import { createSignal, onCleanup, Show } from "solid-js"
import { createKeyed, type ServerRef } from "@opencode/plugin/gui"
import type { IosProject } from "@opencode/schema/ios-project"

const labels = {
  "app-missing": "App not installed",
  "sdk-missing": "SDK missing",
  installed: "Installed",
  active: "Active",
  unknown: "Status unavailable",
}

export default function InspectorStatus(props: {
  server: ServerRef
  sessionID: string
  udid?: string
  revision: number
  receiving?: { bundleId: string; buildId: string; runtimeSessionId: string }
}) {
  const [registration, setRegistration] = createSignal<IosProject.Output["inspector"]>()

  createKeyed(
    () => {
      const udid = props.udid

      return udid ? { server: props.server, sessionID: props.sessionID, udid, revision: props.revision } : undefined
    },
    ({ server, sessionID, udid }) => {
      setRegistration(undefined)
      const controller = new AbortController()
      const signal = controller.signal
      let retry = true
      let timer: ReturnType<typeof setTimeout>

      async function check() {
        try {
          const output = await server.client.experimental.iosProject.run(
            { sessionID, command: { action: "inspectorStatus", udid } },
            { signal },
          )

          if (signal.aborted) return
          retry = true
          setRegistration(output.inspector)

          if (output.inspector) timer = setTimeout(() => void check(), 15_000)
        } catch {
          if (signal.aborted || !registration()) return
          setRegistration((last) => last && { ...last, state: "unknown" })

          // The GUI bridge can erase the HTTP status. Retry once per successful
          // registration so a transient failure recovers without a permission loop.
          if (!retry) return
          retry = false
          timer = setTimeout(() => void check(), 15_000)
        }
      }

      void check()
      onCleanup(() => {
        controller.abort()
        clearTimeout(timer)
      })
    },
    { otherwise: () => setRegistration(undefined) },
  )

  function label(app: NonNullable<IosProject.Output["inspector"]>) {
    const frame = props.receiving

    if (
      app.state === "active" &&
      frame &&
      app.bundleId === frame.bundleId &&
      app.buildId === frame.buildId &&
      app.runtimeSessionId === frame.runtimeSessionId
    )
      return "Receiving frames"

    if (app.state === "sdk-missing" && app.sdk === false) return "Installed without SDK"

    return labels[app.state ?? "unknown"]
  }

  return (
    <Show when={registration()}>
      {(app) => (
        <div class="px-2 py-1 text-xs break-words" role="status" aria-label="Inspector SDK">
          Inspector SDK · {label(app())}
          <Show when={app().targetFPS}>{(rate) => <span> · Target {rate()} fps</span>}</Show>
        </div>
      )}
    </Show>
  )
}
