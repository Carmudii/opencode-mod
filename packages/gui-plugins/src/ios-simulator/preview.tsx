import { createSignal, For, onCleanup, Show } from "solid-js"
import { createKeyed, type ServerRef } from "@opencode/plugin/gui"
import type { IosPreview } from "@opencode/schema/ios-preview"

import type { ExperimentalIosSimulatorSourceMapOutput } from "@opencode/client/promise"

type Apply = Extract<IosPreview.Target["command"], { action: "apply" }>

export type PreviewField = Apply["field"]

type Context = {
  server: ServerRef
  sessionID: string
  udid: string
  bundleId: string
  buildId: string
  runtimeSessionId: string
}

export default function Preview(props: Context & { targetId: string; fields: readonly PreviewField[] }) {
  const [field, setField] = createSignal<PreviewField>()
  const [raw, setRaw] = createSignal("")
  const [edit, setEdit] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)
  const [message, setMessage] = createSignal("")
  const selected = () => props.fields.find((f) => f === field()) ?? props.fields[0]
  const flag = () => selected() === "isEnabled" || selected() === "isHidden"

  const bounds = () => {
    switch (selected()) {
      case "alpha":
        return [0, 1]
      case "priority":
        return [1, 1000]
      default:
        return [-10000, 10000]
    }
  }

  let pending: AbortController | undefined

  const abort = () => {
    pending?.abort()
    pending = undefined
  }

  createKeyed(
    () =>
      JSON.stringify([
        props.server.id,
        props.sessionID,
        props.udid,
        props.bundleId,
        props.buildId,
        props.runtimeSessionId,
        props.targetId,
      ]),
    () => {
      abort()
      setField(undefined)
      setRaw("")
      setEdit(undefined)
      setMessage("")
      setBusy(false)
    },
  )
  onCleanup(abort)

  async function send(command: IosPreview.Target["command"]) {
    if (busy()) return
    const controller = new AbortController()
    pending = controller
    setBusy(true)
    setMessage("")

    try {
      const result = await props.server.client.experimental.iosPreview.run(
        {
          sessionID: props.sessionID,
          udid: props.udid,
          bundleId: props.bundleId,
          buildId: props.buildId,
          runtimeSessionId: props.runtimeSessionId,
          command,
        },
        { signal: controller.signal },
      )

      if (pending !== controller) return
      setEdit(result.editId)
      setMessage(
        result.previewActive ? "Temporary preview acknowledged. Edits expire within 45 seconds." : "Preview restored.",
      )
    } catch (error) {
      if (pending === controller)
        setMessage(
          controller.signal.aborted
            ? "Canceled. Unacknowledged edits expire automatically."
            : error instanceof Error
              ? error.message
              : String(error),
        )
    } finally {
      if (pending === controller) {
        pending = undefined
        setBusy(false)
      }
    }
  }

  function apply() {
    const key = selected()

    if (!key) return
    const targetId = props.targetId

    if (key === "isEnabled" || key === "isHidden")
      return send({ action: "apply", targetId, field: key, value: raw() === "true" })

    if (raw().trim() === "" || !Number.isFinite(Number(raw()))) return

    return send({ action: "apply", targetId, field: key, value: Number(raw()) })
  }

  return (
    <Show when={props.fields.length}>
      <details>
        <summary>Temporary UIKit preview</summary>
        <form
          class="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void apply()
          }}
        >
          <select
            aria-label="Preview property"
            disabled={busy()}
            value={selected()}
            onChange={(e) => {
              setField(props.fields.find((f) => f === e.currentTarget.value))
              setRaw("")
            }}
          >
            <For each={props.fields}>{(f) => <option value={f}>{f}</option>}</For>
          </select>
          <Show
            when={flag()}
            fallback={
              <input
                required
                type="number"
                aria-label="Preview value"
                step="any"
                min={bounds()[0]}
                max={bounds()[1]}
                value={raw()}
                onInput={(e) => setRaw(e.currentTarget.value)}
              />
            }
          >
            <select aria-label="Preview value" value={raw() || "false"} onChange={(e) => setRaw(e.currentTarget.value)}>
              <option>false</option>
              <option>true</option>
            </select>
          </Show>
          <button type="submit" disabled={busy()}>
            Apply preview
          </button>
          <button
            type="button"
            disabled={busy() || !edit()}
            onClick={() => {
              const id = edit()

              if (id) void send({ action: "undo", editId: id })
            }}
          >
            Undo preview
          </button>
          <button type="button" disabled={busy()} onClick={() => void send({ action: "reset" })}>
            Reset previews
          </button>
          <Show when={busy()}>
            <button type="button" onClick={() => pending?.abort()}>
              Cancel
            </button>
          </Show>
        </form>
        <Show when={message()}>
          <p role="status">{message()}</p>
        </Show>
      </details>
    </Show>
  )
}

export function MappedPreview(props: Context & { match: ExperimentalIosSimulatorSourceMapOutput["matches"][number] }) {
  const [id, choose] = createSignal("")

  const targets = () => {
    const view = props.match
    const fields: PreviewField[] = []

    if (view.appearance) fields.push("alpha", "isHidden")

    if (view.properties?.isEnabled === true || view.properties?.isEnabled === false) fields.push("isEnabled")
    const list: { id: string; label: string; fields: readonly PreviewField[] }[] = []

    if (view.instanceId && fields.length) list.push({ id: view.instanceId, label: view.className, fields })

    for (const edge of view.constraintDetails ?? []) {
      list.push({
        id: edge.id,
        label: edge.identifier ?? edge.firstAttribute + " · " + edge.id.slice(0, 8),
        fields: ["constant", "priority"],
      })
    }

    return list
  }

  const selection = () => targets().find((t) => t.id === id()) ?? targets()[0]

  return (
    <Show when={selection()}>
      {(selected) => (
        <div>
          <label>
            Preview target{" "}
            <select value={selected().id} onChange={(e) => choose(e.currentTarget.value)}>
              <For each={targets()}>{(item) => <option value={item.id}>{item.label}</option>}</For>
            </select>
          </label>
          <Preview {...props} targetId={selected().id} fields={selected().fields} />
        </div>
      )}
    </Show>
  )
}
