import { TextField } from "@opencode/ui/text-field"
import { usePlugin } from "@opencode/plugin/gui"
import { createSignal, Show } from "solid-js"
import type Activity from "./index"
import { backgroundDelay } from "./scheduler"

export default function ActivitySettings() {
  const ctx = usePlugin<typeof Activity>()
  const ui = ctx.ui
  const preferences = ctx.stores.background
  const [error, setError] = createSignal<"settings.invalid" | "settings.failed">()

  const [draftDelay, setDraftDelay] = createSignal<string>()

  const save = (mutate: (draft: { enabled: boolean; delay: number }) => undefined) => {
    try {
      preferences.update(mutate)
      setError(undefined)
    } catch {
      setError("settings.failed")
    }
  }

  return (
    <>
      <ui.SettingsRow
        id="activity-background"
        title={ctx.t("settings.title")}
        description={ctx.t("settings.description")}
      >
        <ui.Switch
          label={ctx.t("settings.title")}
          hideLabel
          disabled={!preferences.ready()}
          checked={preferences.value?.enabled ?? true}
          onChange={(enabled) =>
            save((draft) => {
              draft.enabled = enabled
            })
          }
        />
      </ui.SettingsRow>
      <ui.SettingsRow
        id="activity-background-delay"
        title={ctx.t("settings.delay")}
        description={ctx.t("settings.delay.description")}
      >
        <div class="w-20 shrink-0">
          <TextField
            label={ctx.t("settings.delay")}
            hideLabel
            validationState={error() === "settings.invalid" ? "invalid" : undefined}
            aria-describedby={error() ? "activity-background-error" : undefined}
            type="number"
            min="1"
            max="3600"
            step="1"
            disabled={!preferences.ready()}
            value={draftDelay() ?? String(backgroundDelay(preferences.value?.delay ?? 5))}
            onChange={setDraftDelay}
            on:change={(event: Event & { currentTarget: HTMLInputElement }) => {
              const delay = event.currentTarget.valueAsNumber

              if (!Number.isInteger(delay) || delay < 1 || delay > 3600) {
                setError("settings.invalid")

                return
              }

              save((draft) => {
                draft.delay = delay
              })
              if (!error()) setDraftDelay(undefined)
            }}
          />
        </div>
      </ui.SettingsRow>
      <Show when={error()}>
        {(key) => (
          <div id="activity-background-error" role="alert">
            {ctx.t(key())}
          </div>
        )}
      </Show>
    </>
  )
}
