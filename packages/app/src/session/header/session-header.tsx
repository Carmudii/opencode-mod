import { createMediaQuery } from "@solid-primitives/media"
import { Show } from "solid-js"
import { usePlatform } from "@/runtime/platform/platform"

export function SessionHeaderSpacer(props: { visible: boolean }) {
  const isDesktop = createMediaQuery("(min-width: 768px)")
  const platform = usePlatform()

  return (
    <Show when={platform.platform === "desktop" && isDesktop() && props.visible}>
      <div class="size-7 shrink-0" aria-hidden />
    </Show>
  )
}
