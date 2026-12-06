import { createSignal, For, onCleanup, Show } from "solid-js"
import { createKeyed, type ServerRef } from "@opencode/plugin/gui"
import type { IosProject } from "@opencode/schema/ios-project"

export default function Project(props: {
  server: ServerRef
  sessionID: string
  onBuild?: () => void
  onDevice?: (udid: string) => void
  onRelaunch?: (app: { udid: string; bundleId: string }) => void | Promise<void>
}) {
  const [catalog, setCatalog] = createSignal<IosProject.Output>()
  const [project, setProject] = createSignal("")
  const [scheme, setScheme] = createSignal("")
  const [schemes, setSchemes] = createSignal<readonly string[]>([])
  const [udid, setDevice] = createSignal("")
  const [launched, setLaunched] = createSignal<{ udid: string; bundleId: string }>()
  const [override, setOverride] = createSignal<boolean>()
  const [registration, setRegistration] = createSignal<IosProject.Output["inspector"]>()
  const registered = () => registration()?.project === project() && registration()?.scheme === scheme()
  const inspect = () => override() ?? (registered() && (registration()?.sdk ?? true))
  const [pending, setPending] = createSignal("")
  const [log, setLog] = createSignal("")
  const [error, setError] = createSignal("")
  const device = () => catalog()?.devices?.find((d) => d.udid === udid())
  let current: AbortController | undefined

  function reset() {
    current?.abort()
    current = undefined
    setLaunched(undefined)
    setOverride(undefined)
    setRegistration(undefined)
    setCatalog(undefined)
    setProject("")
    setScheme("")
    setSchemes([])
    setDevice("")
    setPending("")
    setLog("")
    setError("")
  }

  createKeyed(() => props.server.id + "\n" + props.sessionID, reset)
  onCleanup(() => current?.abort())

  async function run(command: IosProject.Command) {
    current?.abort()
    const controller = new AbortController()
    current = controller
    setPending(command.action)
    setError("")
    setLog("")

    const request = (command: IosProject.Command) =>
      props.server.client.experimental.iosProject.run(
        { sessionID: props.sessionID, command },
        { signal: controller.signal },
      )

    try {
      const output = await request(command)

      if (controller.signal.aborted) return
      setLog(output.log)

      if (command.action === "build" || command.action === "install" || command.action === "relaunch") props.onBuild?.()

      if (command.action === "relaunch" && output.bundleId) {
        const app = { udid: command.udid, bundleId: output.bundleId }
        setLaunched(app)
        await props.onRelaunch?.(app)
      }

      if (command.action === "discover") {
        setRegistration(output.inspector)
        setCatalog(output)

        if (!output.devices?.some((d) => d.udid === udid())) setDevice("")

        if (!output.projects?.includes(project())) {
          setProject("")
          setScheme("")
          setSchemes([])
        }
      }

      if (command.action === "schemes") {
        const registered = output.inspector ?? registration()
        setRegistration(registered)
        setSchemes(output.schemes ?? [])
        setScheme(
          registered?.project === command.project && output.schemes?.includes(registered.scheme)
            ? registered.scheme
            : (output.schemes?.[0] ?? ""),
        )
      }

      if (command.action === "boot" || command.action === "shutdown") {
        if (command.action === "boot") props.onDevice?.(command.udid)
        const updated = await request({ action: "discover" })

        if (!controller.signal.aborted) setCatalog(updated)
      }
    } catch (cause) {
      if (current === controller)
        setError(controller.signal.aborted ? "Canceled" : cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (current === controller) {
        current = undefined
        setPending("")
      }
    }
  }

  return (
    <section aria-label="Xcode project" class="flex flex-col gap-2">
      <div class="flex flex-wrap items-center gap-2">
        <button disabled={!!pending()} onClick={() => void run({ action: "discover" })}>
          Discover projects and simulators
        </button>
        <Show when={pending()}>
          <span role="status">{pending()}…</span>
          <button onClick={() => current?.abort()}>Cancel</button>
        </Show>
      </div>
      <Show when={catalog()}>
        <div class="sim-project-fields">
          <label>
            Project or workspace
            <select
              aria-label="Xcode project"
              disabled={!!pending()}
              value={project()}
              onChange={(e) => {
                const path = e.currentTarget.value
                setOverride(undefined)
                setProject(path)
                setScheme("")
                setSchemes([])

                if (path) void run({ action: "schemes", project: path })
              }}
            >
              <option value="">Select project or workspace</option>
              <For each={catalog()?.projects}>
                {(path) => (
                  <option value={path} selected={project() === path}>
                    {path}
                  </option>
                )}
              </For>
            </select>
          </label>
          <label>
            Scheme
            <select
              aria-label="Xcode scheme"
              disabled={!!pending() || !schemes().length}
              value={scheme()}
              onChange={(e) => {
                setScheme(e.currentTarget.value)
                setOverride(undefined)
              }}
            >
              <Show when={!schemes().length}>
                <option value="">Select scheme</option>
              </Show>
              <For each={schemes()}>{(name) => <option selected={scheme() === name}>{name}</option>}</For>
            </select>
          </label>
          <label>
            Simulator
            <select
              aria-label="Project simulator"
              disabled={!!pending()}
              value={udid()}
              onChange={(e) => {
                setDevice(e.currentTarget.value)

                if (device()?.state === "Booted") props.onDevice?.(udid())
              }}
            >
              <option value="">Select simulator</option>
              <For each={catalog()?.devices}>
                {(d) => (
                  <option value={d.udid} selected={udid() === d.udid}>
                    {d.name} · {d.runtime.split(".").pop()} · {d.state}
                  </option>
                )}
              </For>
            </select>
          </label>
        </div>
        <label class="sim-project-inspect">
          <input
            type="checkbox"
            disabled={!!pending()}
            checked={inspect()}
            onChange={(e) => setOverride(e.currentTarget.checked)}
          />
          {registered() ? "Build with Inspector SDK" : "Enable inspector on relaunch"}
        </label>
        <div class="flex flex-wrap gap-2">
          <button
            disabled={!!pending() || device()?.state !== "Shutdown"}
            onClick={() => void run({ action: "boot", udid: udid() })}
          >
            Boot
          </button>
          <button
            disabled={!!pending() || device()?.state !== "Booted"}
            onClick={() => void run({ action: "shutdown", udid: udid() })}
          >
            Shut down
          </button>
          <Show when={launched()}>
            {(app) => (
              <button
                disabled={!!pending() || device()?.state !== "Booted" || app().udid !== udid()}
                onClick={() => void run({ action: "runtimeLogs", ...app() })}
              >
                Runtime logs · {app().bundleId}
              </button>
            )}
          </Show>
          <For each={["build", "test", "install", "relaunch"] as const}>
            {(action) => (
              <button
                class="capitalize"
                disabled={
                  !!pending() ||
                  !project() ||
                  !scheme() ||
                  !device() ||
                  (action !== "build" && device()?.state !== "Booted")
                }
                onClick={() => {
                  const selected = { project: project(), scheme: scheme(), udid: udid() }
                  void run(
                    action !== "test" && (action === "relaunch" || registered())
                      ? { action, ...selected, inspect: inspect() }
                      : { action, ...selected },
                  )
                }}
              >
                {action}
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={error()}>
        <pre role="alert" class="max-h-48 overflow-auto whitespace-pre-wrap">
          {error()}
        </pre>
      </Show>
      <Show when={log()}>
        <pre class="max-h-48 overflow-auto whitespace-pre-wrap">{log()}</pre>
      </Show>
    </section>
  )
}
