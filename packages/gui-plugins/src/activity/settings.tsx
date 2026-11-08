import { Switch } from "@opencode/ui/switch"
import { Show } from "solid-js"
import { createStore } from "solid-js/store"
import { usePlugin } from "@opencode/plugin/gui"
import type Activity from "./index"
import { backgroundDelay } from "./scheduler"

export default function ActivitySettings() {
  const ctx = usePlugin<typeof Activity>()
  const [state, setState] = createStore({ error: "" })

  const save = (enabled: boolean) => {
    setState("error", "")
    ctx.stores.background.update((draft) => {
      draft.enabled = enabled
    })
  }

  return (
    <>
      <div data-component="settings-row" data-action="activity-background">
        <div data-slot="settings-row-copy">
          <div data-slot="settings-row-title">{ctx.t("settings.title")}</div>
          <div data-slot="settings-row-description">{ctx.t("settings.description")}</div>
        </div>
        <div data-slot="settings-row-control">
          <Switch
            aria-label={ctx.t("settings.title")}
            checked={ctx.stores.background.value.enabled}
            onChange={save}
            hideLabel
          >
            {ctx.t("settings.title")}
          </Switch>
        </div>
      </div>
      <div data-component="settings-row">
        <div data-slot="settings-row-copy">
          <label for="activity-background-delay" data-slot="settings-row-title">
            {ctx.t("settings.delay")}
          </label>
          <div data-slot="settings-row-description">{ctx.t("settings.delay.description")}</div>
        </div>
        <div data-slot="settings-row-control">
          <input
            id="activity-background-delay"
            type="number"
            min="1"
            max="3600"
            step="1"
            class="w-20 rounded border border-border-base p-2"
            value={backgroundDelay(ctx.stores.background.value.delay)}
            onChange={(event) => {
              const delay = event.currentTarget.valueAsNumber

              if (!Number.isInteger(delay) || delay < 1 || delay > 3600) {
                setState("error", ctx.t("settings.invalid"))

                return
              }

              setState("error", "")
              ctx.stores.background.update((draft) => {
                draft.delay = delay
              })
            }}
          />
        </div>
      </div>
      <Show when={state.error}>
        <div role="alert">{state.error}</div>
      </Show>
    </>
  )
}
