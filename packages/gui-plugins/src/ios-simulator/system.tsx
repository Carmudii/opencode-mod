import { createSignal, For, onCleanup, Show, Switch, Match } from "solid-js"
import { createLatest, usePlugin, type ServerRef } from "@opencode/plugin/gui"
import { Button } from "@opencode/ui/button"
import type Simulator from "./index"

type Api = ServerRef["client"]["experimental"]["iosSimulator"]

const actions = [
  "listApps",
  "launch",
  "terminate",
  "openUrl",
  "appearance",
  "contrast",
  "orientation",
  "statusBar",
  "clearStatusBar",
  "location",
  "clearLocation",
  "screenshot",
  "video",
  "pasteboardRead",
  "pasteboardWrite",
] as const

type Action = (typeof actions)[number]

function choices(action: Action) {
  switch (action) {
    case "appearance":
      return ["light", "dark"]
    case "contrast":
      return ["disabled", "enabled"]
    case "orientation":
      return ["portrait", "landscapeLeft", "landscapeRight", "portraitUpsideDown"]
  }
}

function command(action: Action, fields: FormData): Parameters<Api["system"]>[0]["command"] {
  const field = (key: string) => String(fields.get(key) ?? "")

  switch (action) {
    case "launch":
    case "terminate":
      return { action, bundleId: field("bundleId") }
    case "openUrl":
      return { action, url: field("url") }
    case "appearance":
      return { action, value: field("value") === "dark" ? ("dark" as const) : ("light" as const) }
    case "contrast":
      return { action, value: field("value") === "enabled" ? ("enabled" as const) : ("disabled" as const) }
    case "orientation": {
      const value = (["portrait", "landscapeLeft", "landscapeRight", "portraitUpsideDown"] as const).find(
        (item) => item === field("value"),
      )

      if (!value) throw new Error("Select an orientation")

      return { action, value }
    }

    case "statusBar": {
      const time = field("time")
      const level = field("batteryLevel")

      if (!time && !level) throw new Error("Enter a time or battery level")

      return level ? { action, batteryLevel: Number(level), ...(time && { time }) } : { action, time }
    }

    case "location":
      return { action, latitude: Number(field("latitude")), longitude: Number(field("longitude")) }
    case "video":
      return { action, seconds: Number(field("seconds")) }
    case "pasteboardWrite":
      return { action, text: field("text") }
    default:
      return { action }
  }
}

export default function System(props: { api: Api; udid: string; refresh(): void }) {
  const ctx = usePlugin<typeof Simulator>()
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  const [revision, reload] = createSignal(0)

  const capabilities = createLatest(
    () => ({ udid: props.udid, api: props.api, revision: revision() }),
    async (input, signal) => (await input.api.capabilities({ udid: input.udid }, { signal })).capabilities,
  )

  const supported = (action: Action) =>
    !capabilities.loading && !capabilities.error && capabilities.latest?.[action] === true

  const [selected, select] = createSignal<Action>()
  const current = () => actions.find((item) => item === selected() && supported(item)) ?? actions.find(supported)
  const [busy, setBusy] = createSignal(false)
  const [result, setResult] = createSignal("")
  const [error, setError] = createSignal("")

  async function submit(form: HTMLFormElement) {
    const action = current()

    if (busy() || !action || !supported(action)) return
    setError("")
    setResult("")
    const fields = new FormData(form)
    setBusy(true)

    try {
      const output = await props.api.system(
        { udid: props.udid, command: command(action, fields) },
        { signal: lifetime.signal },
      )

      if (lifetime.signal.aborted) return
      setResult([output.text, output.path].filter(Boolean).join("\n") || ctx.t("completed"))
      props.refresh()
    } catch (cause) {
      if (!lifetime.signal.aborted) setError(String(cause))
    } finally {
      if (!lifetime.signal.aborted) setBusy(false)
    }
  }

  return (
    <fieldset class="flex flex-col gap-2 min-w-0" disabled={busy()}>
      <legend class="sr-only">{ctx.t("system")}</legend>
      <Show when={capabilities.error}>
        {(cause) => (
          <div role="alert">
            {String(cause())}{" "}
            <button type="button" onClick={() => reload((v) => v + 1)}>
              {ctx.t("refresh")}
            </button>
          </div>
        )}
      </Show>
      <Show when={capabilities.loading}>
        <p role="status">{ctx.t("loading")}</p>
      </Show>
      <Show when={capabilities.latest && !capabilities.loading && !capabilities.error}>
        <form
          class="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void submit(e.currentTarget)
          }}
        >
          <select
            aria-label={ctx.t("systemAction")}
            onChange={(e) => {
              select(actions.find((item) => item === e.currentTarget.value))
              setError("")
              setResult("")
            }}
          >
            <For each={actions}>
              {(action) => (
                <option value={action} selected={current() === action} disabled={!supported(action)}>
                  {ctx.t(action === "screenshot" ? "saveScreenshot" : action)}
                </option>
              )}
            </For>
          </select>
          <Show keyed when={current()} fallback={<p>{ctx.t("unsupported")}</p>}>
            {(action) => (
              <>
                <Switch>
                  <Match when={action === "launch" || action === "terminate"}>
                    <label>
                      {ctx.t("bundle")} <input required name="bundleId" placeholder="com.example.app" />
                    </label>
                  </Match>
                  <Match when={action === "openUrl"}>
                    <label>
                      URL <input type="url" required name="url" />
                    </label>
                  </Match>
                  <Match when={choices(action)}>
                    {(options) => (
                      <select name="value" aria-label={ctx.t("value")}>
                        <For each={options()}>{(value) => <option>{value}</option>}</For>
                      </select>
                    )}
                  </Match>
                  <Match when={action === "statusBar"}>
                    <label>
                      {ctx.t("time")} <input name="time" type="time" />
                    </label>
                    <label>
                      {ctx.t("battery")} <input name="batteryLevel" type="number" min="0" max="100" />
                    </label>
                  </Match>
                  <Match when={action === "location"}>
                    <label>
                      {ctx.t("latitude")} <input required name="latitude" type="number" step="any" min="-90" max="90" />
                    </label>
                    <label>
                      {ctx.t("longitude")}{" "}
                      <input required name="longitude" type="number" step="any" min="-180" max="180" />
                    </label>
                  </Match>
                  <Match when={action === "video"}>
                    <label>
                      {ctx.t("seconds")} <input required type="number" min="1" max="30" name="seconds" value="5" />
                    </label>
                  </Match>
                  <Match when={action === "pasteboardWrite"}>
                    <textarea aria-label={ctx.t("clipboard")} name="text" maxlength={1048576} />
                  </Match>
                </Switch>
                <Button size="small" type="submit" class="self-start">
                  {ctx.t("run")}
                </Button>
              </>
            )}
          </Show>
        </form>
      </Show>
      <Show when={busy()}>
        <p role="status">{ctx.t("running")}</p>
      </Show>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
      <Show when={result()}>
        <pre role="status" class="max-h-48 overflow-auto whitespace-pre-wrap break-words">
          {result()}
        </pre>
      </Show>
    </fieldset>
  )
}
