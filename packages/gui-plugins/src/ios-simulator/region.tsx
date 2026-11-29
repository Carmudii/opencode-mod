import { createSignal, Show } from "solid-js"
import { usePlugin } from "@opencode/plugin/gui"
import type Simulator from "./index"
import type { Component } from "./review-evidence"

type Point = { x: number; y: number }

export function RegionPicker(props: { width: number; height: number; select: (region: Component) => void }) {
  const ctx = usePlugin<typeof Simulator>()
  const [start, anchor] = createSignal<Point>()
  const [cursor, move] = createSignal<Point>({ x: Math.floor(props.width / 2), y: Math.floor(props.height / 2) })

  const bounds = (a: Point, b: Point) => ({
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.max(1, Math.abs(a.x - b.x)),
    height: Math.max(1, Math.abs(a.y - b.y)),
  })

  const constrain = (x: number, y: number) => ({
    x: Math.max(0, Math.min(props.width - 1, Math.round(x))),
    y: Math.max(0, Math.min(props.height - 1, Math.round(y))),
  })

  const point = (e: PointerEvent, target: HTMLElement) => {
    const box = target.getBoundingClientRect()

    return constrain(
      ((e.clientX - box.left) * props.width) / box.width,
      ((e.clientY - box.top) * props.height) / box.height,
    )
  }

  const finish = (p: Point) => {
    const a = start()

    if (!a) return
    props.select({ label: ctx.t("screenRegion"), role: "Region", identifier: "", ...bounds(a, p) })
    anchor(undefined)
  }

  const rect = () => bounds(start() ?? cursor(), cursor())

  return (
    <button
      class="sim-region"
      type="button"
      aria-label={ctx.t("selectScreenRegion")}
      title={ctx.t("regionHelp")}
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0) return
        e.currentTarget.setPointerCapture(e.pointerId)
        const p = point(e, e.currentTarget)
        move(p)
        anchor(p)
      }}
      onPointerMove={(e) => {
        if (e.isPrimary) move(point(e, e.currentTarget))
      }}
      onPointerCancel={() => anchor(undefined)}
      onPointerUp={(e) => {
        if (e.isPrimary) finish(point(e, e.currentTarget))
      }}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 10 : 1
        const p = cursor()

        switch (e.key) {
          case "ArrowLeft":
            move(constrain(p.x - step, p.y))
            break
          case "ArrowRight":
            move(constrain(p.x + step, p.y))
            break
          case "ArrowUp":
            move(constrain(p.x, p.y - step))
            break
          case "ArrowDown":
            move(constrain(p.x, p.y + step))
            break
          case "Enter":
          case " ":
            if (start()) finish(p)
            else anchor(p)
            break
          case "Escape":
            anchor(undefined)
            break
          default:
            return
        }

        e.preventDefault()
      }}
    >
      <span
        class="sim-cross"
        style={{ left: (100 * cursor().x) / props.width + "%", top: (100 * cursor().y) / props.height + "%" }}
      />
      <Show when={start()}>
        <span
          class="sim-region-box"
          style={{
            left: (100 * rect().x) / props.width + "%",
            top: (100 * rect().y) / props.height + "%",
            width: (100 * rect().width) / props.width + "%",
            height: (100 * rect().height) / props.height + "%",
          }}
        />
      </Show>
    </button>
  )
}
