import { createSignal, Show, type JSX } from "solid-js"
import { Button } from "@opencode/ui/button"

export default function Viewport(props: {
  passive?: boolean
  aspect?: number
  imageWidth?: number
  children: JSX.Element
}) {
  const [zoom, setZoom] = createSignal(1)
  const [pan, setPan] = createSignal(false)
  let viewport: HTMLDivElement | undefined

  let drag: { x: number; y: number; left: number; top: number } | undefined

  function resize(value: number) {
    setZoom(value)

    if (value === 1) {
      setPan(false)
      viewport?.scrollTo(0, 0)
    }
  }

  return (
    <div class="sim-camera">
      <div
        class="sim-stage"
        ref={viewport}
        role="region"
        aria-label="Simulator image viewport"
        tabindex={0}
        data-pan={!props.passive && pan()}
        onPointerDown={(event) => {
          if (props.passive || !pan() || event.pointerType !== "mouse" || event.button !== 0) return
          const view = event.currentTarget
          view.setPointerCapture(event.pointerId)
          drag = { x: event.clientX, y: event.clientY, left: view.scrollLeft, top: view.scrollTop }
        }}
        onPointerMove={(event) => {
          if (drag && event.currentTarget.hasPointerCapture(event.pointerId))
            event.currentTarget.scrollTo(drag.left + drag.x - event.clientX, drag.top + drag.y - event.clientY)
        }}
        onLostPointerCapture={() => {
          drag = undefined
        }}
        style={{
          "--sim-zoom": zoom(),
          "--sim-image-width": (props.imageWidth ?? 10000) + "px",
          "--sim-aspect": props.aspect ?? 1,
        }}
      >
        {props.children}
      </div>
      <Show when={!props.passive}>
        <div class="sim-zoom" role="group" aria-label="Image zoom and pan">
          <Button size="small" aria-label="Zoom out" disabled={zoom() <= 1} onClick={() => resize(zoom() - 0.5)}>
            −
          </Button>
          <Button size="small" aria-label="Reset image zoom" title="Reset image zoom" onClick={() => resize(1)}>
            {zoom() * 100}%
          </Button>
          <Button size="small" aria-label="Zoom in" disabled={zoom() >= 4} onClick={() => resize(zoom() + 0.5)}>
            +
          </Button>
          <Button size="small" aria-pressed={pan()} disabled={zoom() === 1} onClick={() => setPan(!pan())}>
            Pan
          </Button>
        </div>
      </Show>
    </div>
  )
}
