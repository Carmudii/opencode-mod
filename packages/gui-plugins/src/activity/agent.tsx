import { Button } from "@opencode/ui/button"
import { For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { usePlugin, type ServerRef } from "@opencode/plugin/gui"
import type Activity from "./index"
import type { AgentRow } from "./model"

export default function AgentDetails(props: { row: AgentRow; server: ServerRef }) {
  const ctx = usePlugin<typeof Activity>()
  const [state, setState] = createStore({ busy: false, error: false })
  const abort = new AbortController()

  onCleanup(() => abort.abort())

  const latest = () =>
    props.server.data.session.message.list(props.row.id).findLast((message) => message.type === "assistant")

  const text = () =>
    latest()
      ?.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n") ?? ""

  const permissions = () => props.server.data.session.permission.list(props.row.id) ?? []
  const forms = () => props.server.data.session.form.list(props.row.id) ?? []
  const open = () => ctx.tabs.open({ server: props.server.id, id: props.row.id }, { focus: true })

  return (
    <>
      <dl>
        <dt>{ctx.t("agent")}</dt>
        <dd>{props.row.info.agent ?? props.row.title}</dd>
        <dt>{ctx.t("session")}</dt>
        <dd>{props.row.id}</dd>
        <dt>{ctx.t("directory")}</dt>
        <dd>{props.row.info.location.directory}</dd>
        <dt>{ctx.t("started")}</dt>
        <dd>{new Date(props.row.info.time.created).toLocaleString(ctx.locale.locale())}</dd>
      </dl>
      <Button size="small" variant="outline" onClick={open}>
        {ctx.t("conversation")}
      </Button>
      <For each={permissions()}>
        {(request) => (
          <div role="status">
            <strong>{ctx.t("permission")}</strong>
            <p>{request.message ?? request.action}</p>
            <p>{request.resources.join("\n")}</p>
            <Button size="small" variant="outline" onClick={open}>
              {ctx.t("reviewPermission")}
            </Button>
          </div>
        )}
      </For>
      <For each={forms()}>
        {(form) => (
          <div role="status">
            <strong>{ctx.t("question")}</strong>
            <p>{form.title}</p>
            <For each={form.fields}>{(field) => <p>{field.description ?? field.title}</p>}</For>
            <Button size="small" variant="outline" onClick={open}>
              {ctx.t("answerQuestion")}
            </Button>
          </div>
        )}
      </For>
      <Show when={props.server.data.session.status(props.row.id) === "running"}>
        <Button
          size="small"
          variant="outline"
          disabled={state.busy}
          onClick={() => {
            setState({ busy: true, error: false })
            void props.server.client.session.interrupt({ sessionID: props.row.id }).then(
              () => {
                if (!abort.signal.aborted) setState("busy", false)
              },
              () => {
                if (!abort.signal.aborted) setState({ busy: false, error: true })
              },
            )
          }}
        >
          {state.busy ? ctx.t("busy") : ctx.t("interrupt")}
        </Button>
      </Show>
      <Show when={state.error}>
        <p role="alert">{ctx.t("actionError")}</p>
      </Show>
      <Show when={text()}>
        <pre>{text()}</pre>
      </Show>
    </>
  )
}
