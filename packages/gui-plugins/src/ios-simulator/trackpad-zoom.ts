type Gesture = Event & { scale: number; clientX?: number; clientY?: number }

/** Handle trackpad magnification locally, leaving ordinary wheel and touch input to the surface. */
export function bindTrackpadZoom(
  element: HTMLElement,
  zoom: (factor: number, clientX: number, clientY: number, gesture: number) => void,
  enabled = () => true,
) {
  const listeners = new AbortController()
  const options = { signal: listeners.signal, passive: false }
  const observe = { signal: listeners.signal, passive: true }
  let previous: number | undefined
  let pointer: PointerEvent | undefined
  let gesture = 0
  let wheel: { time: number; x: number; y: number } | undefined

  function consume(event: Event) {
    event.preventDefault()
    event.stopPropagation()
  }

  function reset() {
    previous = undefined
    pointer = undefined
    wheel = undefined
  }

  element.addEventListener(
    "wheel",
    (event) => {
      if (!event.ctrlKey) {
        wheel = undefined

        return
      }

      if (event.defaultPrevented) return
      consume(event)

      if (previous !== undefined || !enabled()) return
      const mode = event.deltaMode
      let delta = event.deltaY

      if (!delta) return

      if (mode === WheelEvent.DOM_DELTA_LINE) delta *= 16
      else if (mode === WheelEvent.DOM_DELTA_PAGE) delta *= element.clientHeight

      // Wheel has no gesturestart/end. A pause or a new cursor position starts a fresh image anchor.
      if (!wheel || event.timeStamp - wheel.time > 200 || wheel.x !== event.clientX || wheel.y !== event.clientY)
        gesture++
      wheel = { time: event.timeStamp, x: event.clientX, y: event.clientY }
      zoom(Math.exp(-Math.max(-30, Math.min(30, delta)) / 100), event.clientX, event.clientY, gesture)
    },
    options,
  )

  element.addEventListener(
    "gesturestart",
    (event) => {
      consume(event)
      gesture++
      wheel = undefined
      previous = 1
    },
    options,
  )
  element.addEventListener(
    "gesturechange",
    (event) => {
      if (previous === undefined) return
      consume(event)
      // SAFETY: WebKit's gesturechange carries scale; its client coordinates can be absent.
      const { scale, clientX, clientY } = event as Gesture

      if (!Number.isFinite(scale) || scale <= 0) return

      // WebKit reports scale from the start of the gesture, including after a zoom limit is reached.
      const factor = scale / previous
      previous = scale

      if (factor === 1 || !enabled()) return

      if (clientX !== undefined && clientY !== undefined && (clientX || clientY))
        return zoom(factor, clientX, clientY, gesture)

      if (pointer) return zoom(factor, pointer.clientX, pointer.clientY, gesture)
      const box = element.getBoundingClientRect()
      zoom(factor, box.left + box.width / 2, box.top + box.height / 2, gesture)
    },
    options,
  )
  element.addEventListener(
    "gestureend",
    (event) => {
      if (previous === undefined) return
      consume(event)
      previous = undefined
    },
    options,
  )
  element.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerType === "mouse") pointer = event
    },
    observe,
  )
  element.addEventListener(
    "pointerleave",
    () => {
      pointer = undefined
    },
    observe,
  )
  element.ownerDocument.defaultView?.addEventListener("blur", reset, observe)

  return () => listeners.abort()
}
