import { Show } from "solid-js"
import { Loader } from "@opencode/ui/loader"

export function SimulatorLoading(props: { kind: "frame" | "device" | "tree" | "properties"; label: string }) {
  return (
    <div class="sim-loading" data-sim-loading={props.kind} role="status">
      <Show when={props.kind === "frame" || props.kind === "device"}>
        <div class="sim-loading-device" aria-hidden="true">
          <Loader />
        </div>
      </Show>
      <span class="sim-loading-label">{props.label}</span>
      <Show when={props.kind === "tree" || props.kind === "properties"}>
        <div class="sim-loading-rows" aria-hidden="true">
          <i />
          <i />
          <i />
        </div>
      </Show>
    </div>
  )
}
