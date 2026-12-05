import { For, Show } from "solid-js"
import type { Component } from "./review-evidence"

export type ReviewFrame = Pick<Component, "x" | "y" | "width" | "height">

const points = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })

export type ReviewFacts = {
  frame?: ReviewFrame
  screen?: Pick<ReviewFrame, "width" | "height">
  source?: string
  role?: string
  identifier?: string
  label?: string
  path?: readonly number[]
}

function size(rect: Pick<ReviewFrame, "width" | "height">) {
  return points.format(rect.width) + " × " + points.format(rect.height) + " pt"
}

export function ReviewMeasurements(props: ReviewFacts) {
  const facts = () => {
    const { frame, screen, path } = props
    const full =
      frame &&
      screen &&
      frame.x === 0 &&
      frame.y === 0 &&
      frame.width === screen.width &&
      frame.height === screen.height
    return [
      ["Size", frame && size(frame)],
      ["Position", frame && `X ${points.format(frame.x)} pt · Y ${points.format(frame.y)} pt`],
      ["Screen", screen && size(screen)],
      ["Coverage", full && "Matches screen bounds"],
      ["Source", props.source],
      [props.source === "UIKit SDK" ? "Class" : "Role", props.role],
      ["Identifier", props.identifier === "" ? "No identifier" : props.identifier],
      ["Accessibility label", props.label],
      ["Hierarchy path", path && ["root", ...path].join(" / ")],
    ]
  }
  return (
    <dl
      class="mt-1 grid gap-x-3 gap-y-1 text-12-regular tabular-nums"
      style={{ "grid-template-columns": "repeat(auto-fit, minmax(min(100%, 7rem), 1fr))", "overflow-wrap": "anywhere" }}
    >
      <For each={facts()}>
        {([name, value]) => (
          <Show when={value}>
            <div class="min-w-0">
              <dt class="text-text-weak">{name}</dt>
              <dd class="m-0">{value}</dd>
            </div>
          </Show>
        )}
      </For>
    </dl>
  )
}
