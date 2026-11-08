import { isShellNotFoundError, type ShellInfo } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { createKeyed, usePlugin, type ServerRef } from "@opencode/plugin/gui"
import type Activity from "./index"
import type { ShellRow } from "./model"

export default function ShellDetails(props: { row: ShellRow; server: ServerRef; visible: boolean }) {
  const ctx = usePlugin<typeof Activity>()

  const [state, setState] = createStore<{
    output: string
    cursor: number
    error: string
    missing: boolean
    busy: boolean
    info?: ShellInfo
  }>({ output: "", cursor: 0, error: "", missing: false, busy: false })

  const [request, setRequest] = createStore({ version: 0 })
  const abort = new AbortController()

  onCleanup(() => abort.abort())
  createKeyed(
    () =>
      props.visible && props.row.id
        ? { id: props.row.id, client: props.server.client, version: request.version }
        : undefined,
    (key) => {
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined

      onCleanup(() => {
        controller.abort()
        clearTimeout(timer)
      })

      const read = async () => {
        const info = await props.server.client.shell.get({ id: key.id, location: { directory: props.row.directory } })

        if (controller.signal.aborted) return

        setState("info", info.data)

        const page = await props.server.client.shell.output({
          id: key.id,
          location: { directory: props.row.directory },
          cursor: state.cursor,
          limit: 65536,
        })

        if (controller.signal.aborted) return

        const bytes = new TextEncoder().encode(state.output + page.data.output)

        setState({
          output: new TextDecoder().decode(bytes.subarray(Math.max(0, bytes.length - 65536))),
          cursor: page.data.cursor,
          error: "",
          missing: false,
        })

        // Skip ahead to the retained tail instead of walking a very large log page by page.
        if (page.data.size - page.data.cursor > 65536) setState("cursor", page.data.size - 65536)

        if (info.data.status === "running" || page.data.cursor < page.data.size)
          timer = setTimeout(poll, info.data.status === "running" ? 1000 : 0)
      }

      const poll = () =>
        void read().catch((error) => {
          if (controller.signal.aborted) return

          setState({
            missing: isShellNotFoundError(error),
            error: isShellNotFoundError(error) ? ctx.t("shellMissing") : ctx.t("shellError"),
          })
        })

      poll()
    },
    {
      equals: (previous, next) =>
        previous.id === next.id && previous.client === next.client && previous.version === next.version,
    },
  )
  const output = () => state.output || props.row.output
  const info = () => state.info ?? props.row.info

  const status = () => {
    const value = info()?.status ?? props.row.status

    if (value === "running") return ctx.t("status.running")

    if (value === "exited") return ctx.t("status.exited")

    if (value === "timeout") return ctx.t("status.timeout")

    if (value === "killed") return ctx.t("status.killed")

    if (value === "error") return ctx.t("status.error")

    return ctx.t("status.completed")
  }

  return (
    <>
      <p role="status">{status()}</p>
      <p>{ctx.t(props.row.mode === "foreground" ? "foreground" : "background")}</p>
      <dl>
        <dt>{ctx.t("command")}</dt>
        <dd>{props.row.title}</dd>
        <dt>{ctx.t("directory")}</dt>
        <dd>{props.row.directory}</dd>
        <Show when={info()?.pid}>
          <dt>{ctx.t("pid")}</dt>
          <dd>{info()?.pid}</dd>
        </Show>
        <Show when={info()?.exit !== undefined}>
          <dt>{ctx.t("exit")}</dt>
          <dd>{info()?.exit}</dd>
        </Show>
        <dt>{ctx.t("started")}</dt>
        <dd>{new Date(props.row.started).toLocaleString(ctx.locale.locale())}</dd>
        <Show when={info()?.time.completed ?? props.row.finished}>
          {(time) => (
            <>
              <dt>{ctx.t("finished")}</dt>
              <dd>{new Date(time()).toLocaleString(ctx.locale.locale())}</dd>
            </>
          )}
        </Show>
      </dl>
      <div class="flex flex-wrap gap-2">
        <Button
          size="small"
          variant="outline"
          onClick={() => void ctx.system.copy(output()).catch(() => setState("error", ctx.t("actionError")))}
        >
          {ctx.t("copy")}
        </Button>
        <Show when={props.row.id && !state.missing && (info()?.status ?? props.row.status) === "running"}>
          <Button
            size="small"
            variant="outline"
            disabled={state.busy}
            onClick={() => {
              const id = props.row.id

              if (!id) return

              setState("busy", true)
              void props.server.client.shell.remove({ id, location: { directory: props.row.directory } }).then(
                () => {
                  if (abort.signal.aborted) return

                  setState({ missing: true, busy: false, error: ctx.t("shellMissing") })
                },
                () => {
                  if (!abort.signal.aborted) setState({ busy: false, error: ctx.t("actionError") })
                },
              )
            }}
          >
            {state.busy ? ctx.t("busy") : ctx.t("stop")}
          </Button>
        </Show>
        <Button size="small" variant="ghost" onClick={() => setRequest("version", (value) => value + 1)}>
          {ctx.t("refreshOutput")}
        </Button>
      </div>
      <Show when={state.error}>
        <div role="alert">{state.error}</div>
      </Show>
      <p class="activity-muted">{ctx.t("outputLimit")}</p>
      <pre aria-label={ctx.t("output")}>{output() || ctx.t("noOutput")}</pre>
    </>
  )
}
