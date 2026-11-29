import { For, Show } from "solid-js"
import type { ExperimentalIosSimulatorSourceMapOutput } from "@opencode/client/promise"
import { connection } from "./layout-geometry"

type Frame = { x: number; y: number; width: number; height: number }

type Match = ExperimentalIosSimulatorSourceMapOutput["matches"][number] & {
  relatedFrames?: Readonly<Record<string, Frame>>
  safeAreaFrame?: Frame
}

export type LayoutState = { match: Match; constraint?: string; guides: boolean }

export default function LayoutOverlay(props: { width: number; height: number; state?: LayoutState }) {
  const edge = () => props.state?.match.constraintDetails?.find((item) => item.id === props.state?.constraint)

  const lines = () => {
    const item = edge()

    return item && props.state ? connection(props.state.match, item) : []
  }

  const safe = () => props.state?.guides && props.state.match.safeAreaFrame

  const label = () => {
    const item = edge()

    if (!item) return ""
    const op = { equal: "=", lessThanOrEqual: "≤", greaterThanOrEqual: "≥" }[item.relation] ?? item.relation

    const term = item.secondItem
      ? [
          item.multiplier !== 1 ? item.multiplier + "×" : "",
          item.secondAttribute,
          item.constant >= 0 ? "+" : "−",
          Math.abs(item.constant) + " pt",
        ]
          .filter(Boolean)
          .join(" ")
      : item.constant + " pt"

    return [item.firstAttribute, op, term, "@" + item.priority].join(" ")
  }

  return (
    <Show when={safe() || lines().length}>
      <svg class="sim-layout-overlay" aria-hidden="true" viewBox={`0 0 ${props.width} ${props.height}`}>
        <Show when={safe()}>
          {(frame) => (
            <rect class="sim-safe-guide" x={frame().x} y={frame().y} width={frame().width} height={frame().height} />
          )}
        </Show>
        <For each={lines()}>
          {(line, index) => (
            <g class="sim-constraint-guide" classList={{ "sim-inactive": !edge()?.isActive }}>
              <line x1={line.a.x} y1={line.a.y} x2={line.b.x} y2={line.b.y} />
              <circle cx={line.a.x} cy={line.a.y} r="3" />
              <circle cx={line.b.x} cy={line.b.y} r="3" />
              <Show when={index() === 0}>
                <text
                  x={Math.max(props.width * 0.22, Math.min(props.width * 0.78, (line.a.x + line.b.x) / 2))}
                  y={Math.max(16, Math.min(props.height - 8, (line.a.y + line.b.y) / 2 - 8))}
                  text-anchor="middle"
                >
                  {label()}
                </text>
              </Show>
            </g>
          )}
        </For>
      </svg>
    </Show>
  )
}
