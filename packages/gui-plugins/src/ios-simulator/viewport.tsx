import { createSignal, onCleanup, onMount, Show, type JSX } from "solid-js"
import { createKeyed } from "@opencode/plugin/gui"
import { Button } from "@opencode/ui/button"
import type { CameraMemory } from "./resume"
import { bindTrackpadZoom } from "./trackpad-zoom"

export default function Viewport(props: {
  memory: CameraMemory
  udid: string
  passive?: boolean
  dragToPan?: boolean
  trackpadZoom?: boolean
  aspect?: number
  imageWidth?: number
  tools?: JSX.Element
  children: JSX.Element
}) {
  const [zoom, setZoom] = createSignal(1)
  const [pan, setPan] = createSignal(false)
  const locked = () => !props.passive && props.dragToPan !== false && pan()
  let viewport: HTMLDivElement | undefined
  let drag: { id: number; x: number; y: number; left: number; top: number } | undefined
  let source: { gesture: number; x: number; y: number } | undefined

  let active: CameraMemory["saved"]
  let restoring = false

  function remember() {
    if (!active || !viewport || restoring) return
    active.zoom = zoom()
    active.pan = pan()
    active.left = viewport.scrollLeft
    active.top = viewport.scrollTop
  }

  function release(event: PointerEvent) {
    if (event.pointerId === drag?.id) drag = undefined
  }

  function resize(value: number, anchor?: { x: number; y: number; gesture: number }) {
    const next = Math.max(1, Math.min(4, value))

    if (next === zoom() && anchor) return
    const screen = anchor && viewport?.querySelector(".sim-screen")

    if (!anchor) source = undefined
    else if (screen && source?.gesture !== anchor.gesture) {
      const rect = screen.getBoundingClientRect()

      if (!rect.width || !rect.height) return
      // Keep the original point even while the centered image is still too small to scroll.
      source = {
        gesture: anchor.gesture,
        x: (anchor.x - rect.left) / rect.width,
        y: (anchor.y - rect.top) / rect.height,
      }
    }

    restoring = false
    setZoom(next)

    if (next === 1) {
      setPan(false)
      viewport?.scrollTo(0, 0)
    } else if (anchor && screen && source) {
      const after = screen.getBoundingClientRect()
      viewport?.scrollBy(after.left + source.x * after.width - anchor.x, after.top + source.y * after.height - anchor.y)
    }

    remember()
  }

  onMount(() => {
    const view = viewport

    if (!view) return
    createKeyed(
      () => {
        const width = props.imageWidth
        const aspect = props.aspect

        return width && aspect ? { width, aspect, udid: props.udid } : undefined
      },
      (key) => {
        const saved = props.memory.saved
        active =
          saved?.udid === key.udid && saved.width === key.width && saved.aspect === key.aspect
            ? saved
            : { ...key, zoom: 1, pan: false, left: 0, top: 0 }
        props.memory.saved = active
        setZoom(active.zoom)
        setPan(active.pan)
        restoring = true

        const restore = () => {
          if (!restoring || !active || !view.clientWidth || !view.querySelector("img")?.naturalWidth) return
          view.scrollTo(active.left, active.top)
          restoring = false
        }

        const raf = requestAnimationFrame(restore)
        view.addEventListener("load", restore, true)
        onCleanup(() => {
          cancelAnimationFrame(raf)
          view.removeEventListener("load", restore, true)
          active = undefined
        })
      },
      { equals: (a, b) => a.udid === b.udid && a.width === b.width && a.aspect === b.aspect },
    )
    createKeyed(
      () => props.trackpadZoom && !props.passive,
      () => {
        source = undefined
        onCleanup(bindTrackpadZoom(view, (factor, x, y, gesture) => resize(zoom() * factor, { x, y, gesture })))
      },
    )
  })

  return (
    <div class="sim-camera">
      <div
        class="sim-stage"
        classList={{ "cursor-grab active:cursor-grabbing": props.dragToPan && zoom() > 1 }}
        ref={viewport}
        onScroll={remember}
        role="region"
        aria-label="Simulator image viewport"
        tabindex={0}
        data-pan={locked()}
        onPointerDown={(event) => {
          if (props.passive || zoom() === 1 || (!props.dragToPan && !locked())) return

          if (event.pointerType !== "mouse" || event.button !== 0) return
          const view = event.currentTarget
          // Keep ordinary clicks on their original control until the pointer starts a drag.
          event.target.setPointerCapture(event.pointerId)
          drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: view.scrollLeft, top: view.scrollTop }
        }}
        onPointerMove={(event) => {
          if (!drag || drag.id !== event.pointerId) return
          const view = event.currentTarget
          const dx = event.clientX - drag.x
          const dy = event.clientY - drag.y

          if (!view.hasPointerCapture(event.pointerId)) {
            if (Math.hypot(dx, dy) < 4) return
            view.setPointerCapture(event.pointerId)
          }

          view.scrollTo(drag.left - dx, drag.top - dy)
        }}
        onPointerUp={release}
        onPointerCancel={release}
        onLostPointerCapture={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) release(event)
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
            {Math.round(zoom() * 100)}%
          </Button>
          <Button size="small" aria-label="Zoom in" disabled={zoom() >= 4} onClick={() => resize(zoom() + 0.5)}>
            +
          </Button>
          <Button
            size="small"
            aria-pressed={locked()}
            disabled={zoom() === 1 || props.dragToPan === false}
            onClick={() => {
              setPan(!pan())
              remember()
            }}
          >
            Pan
          </Button>
          {props.tools}
        </div>
      </Show>
    </div>
  )
}
