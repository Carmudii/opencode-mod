import { Show } from "solid-js"
import type { Component } from "./review-evidence"

export type ReviewFrame = Pick<Component, "x" | "y" | "width" | "height">

const points = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })

export function ReviewMeasurements(props: { frame?: ReviewFrame }) {
  return (
    <Show when={props.frame}>
      {(frame) => (
        <div class="text-12-regular tabular-nums">
          <p>
            {points.format(frame().width)} × {points.format(frame().height)} pt
          </p>
          <p class="text-text-weak">
            X {points.format(frame().x)} pt · Y {points.format(frame().y)} pt
          </p>
        </div>
      )}
    </Show>
  )
}
