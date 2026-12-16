import { Match, Predicate } from "effect"
import { createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js"
import { createKeyed, usePlugin } from "@opencode/plugin/gui"
import { Button } from "@opencode/ui/button"
import Viewport from "./viewport"
import type { CameraMemory } from "./resume"
import { matchesSimulatorImage, type PresentedInspection } from "./inspection-frames"
import { liveFrame, matchesCalibratedSize, type FrameProps, type Picture } from "./live-frame"
import { simulatorPointer } from "./pointer"
import { corresponding } from "./gesture-frame"
import { bindSimulatorKeyboard } from "./keyboard"
import type Simulator from "./index"
import type { ServerRef } from "@opencode/plugin/gui"

type Api = ServerRef["client"]["experimental"]["iosSimulator"]

type Point = { x: number; y: number }

export type DisplayFrame = { image: string; width: number; height: number }

export default function Controls(
  props: FrameProps & {
    paired?: PresentedInspection
    fallback?: DisplayFrame
    still?: DisplayFrame
    camera: CameraMemory
    handoff?: DisplayFrame
    onHandoffReady?: () => void
    draining?: boolean
    onDisplayed?: (read: (() => DisplayFrame | undefined) | undefined) => void
    onPixels?: (read: (() => HTMLImageElement | undefined) | undefined) => void
    watching?: boolean
    drawing?: boolean
    overlay?: JSX.Element
    onInspectPoint?: (event: MouseEvent & { currentTarget: HTMLDivElement }) => void
    tools?: JSX.Element
    onInputQueue?: (drained: Promise<void>) => void
    onScroll?: (drained: Promise<void>) => void
    onObserved?: (read: (() => Picture | undefined) | undefined) => void
    onLoading: (read: (() => boolean) | undefined) => void
    onLastFrame?: (udid: string, frame: DisplayFrame) => void
  },
) {
  const ctx = usePlugin<typeof Simulator>()
  const live = liveFrame(props, () => !!props.handoff)
  const decoded = new WeakMap<Picture, Promise<HTMLImageElement>>()

  const pointerMeasuredAt = createMemo(() => {
    const frame = live.measured()

    if (frame?.pointer && frame.pointerGeometry) return performance.now()
  })

  const decode = (frame: Picture) => {
    const cached = decoded.get(frame)

    if (cached) return cached
    const image = new Image()
    image.src = frame.image
    const ready = image.decode().then(() => image)
    decoded.set(frame, ready)

    return ready
  }

  const warm = () => {
    if (
      live.ready() &&
      live.measured() &&
      pointerMeasuredAt() === undefined &&
      !live.recent() &&
      !live.referenceFor(geometry()?.frame) &&
      !live.recentReference()
    )
      void live.confirm().catch(() => {})
  }

  const [pending, setPending] = createSignal(0)
  const [text, setText] = createSignal("")
  const [sendingText, setSendingText] = createSignal(false)
  let textRevision = 0
  const [surface, setSurface] = createSignal<HTMLDivElement>()
  const [loaded, setLoaded] = createSignal<{ frame: Picture; udid: string; api: Api }>()
  const [simulatorImage, setSimulatorImage] = createSignal<HTMLImageElement>()

  createKeyed(
    () => (live.active() && live.error()) || undefined,
    (message) => {
      ctx.toast.show({ title: message, variant: "error" })
    },
  )

  const paired = createMemo(() => {
    const sample = props.paired
    const physical = loaded()
    const image = simulatorImage()
    const basis = live.measured()

    if (
      !sample ||
      !physical ||
      !image ||
      !basis?.pointer ||
      props.interactive === false ||
      props.draining ||
      !live.active() ||
      !live.ready() ||
      physical.api !== props.api ||
      physical.udid !== props.udid ||
      image.currentSrc !== physical.frame.image ||
      !image.complete ||
      !image.naturalWidth ||
      basis.width !== sample.screen.width ||
      basis.height !== sample.screen.height
    )
      return

    if (matchesSimulatorImage(sample.bitmap, image)) return sample
  })

  props.onDisplayed?.(() => {
    const shown = loaded()

    if (shown?.api !== props.api || shown.udid !== props.udid) return
    const { image, imageWidth, imageHeight } = shown.frame

    return { image, width: imageWidth, height: imageHeight }
  })
  onCleanup(() => props.onDisplayed?.(undefined))
  onCleanup(() => {
    const decoded = loaded()

    if (decoded?.frame.live && decoded.api === props.api) {
      const { image, imageWidth, imageHeight } = decoded.frame
      props.onLastFrame?.(decoded.udid, { image, width: imageWidth, height: imageHeight })
    }
  })

  props.onPixels?.(() => {
    const shown = loaded()
    const image = simulatorImage()

    if (shown && image?.complete && image.currentSrc === shown.frame.image) return image
  })
  onCleanup(() => props.onPixels?.(undefined))

  props.onObserved?.(() => {
    const shown = loaded()
    const current = live.photo()

    if (
      !props.watching ||
      !live.active() ||
      !live.ready() ||
      live.error() ||
      !current?.visualOnly ||
      !shown ||
      shown.udid !== props.udid ||
      shown.api !== props.api ||
      shown.frame.imageWidth !== current.imageWidth ||
      shown.frame.imageHeight !== current.imageHeight
    )
      return

    // The browser reuses an already-decoded fallback if the first native JPEG has identical bytes.
    if (!shown.frame.visualOnly) return shown.frame.image === current.image ? current : undefined

    return shown.frame
  })
  onCleanup(() => props.onObserved?.(undefined))

  const [pinned, pin] = createSignal<Picture>()
  // Switching the toolbar to Inspect keeps the existing input queue alive until its final ACK.
  const interactive = createMemo(() => props.interactive !== false)
  const full = () => pending() >= 8

  const picture = () => {
    const frame = pinned() ?? (props.still || (props.handoff && !live.ready()) ? undefined : live.photo())

    if (frame) return frame
    const fallback = props.handoff ?? props.still ?? props.fallback

    if (
      fallback &&
      fallback.width > 0 &&
      fallback.height > 0 &&
      /^data:image\/(?:png|jpeg);base64,/.test(fallback.image)
    )
      return {
        image: fallback.image,
        imageWidth: fallback.width,
        imageHeight: fallback.height,
        aspect: fallback.width / fallback.height,
      }
  }

  createKeyed(
    () =>
      !!props.handoff &&
      !props.draining &&
      live.ready() &&
      (!interactive() || !!live.measured()) &&
      loaded()?.frame.image === live.photo()?.image,
    () => props.onHandoffReady?.(),
  )
  props.onLoading(() => !live.error() && (!picture() || (interactive() && !live.measured() && !props.handoff)))
  onCleanup(() => props.onLoading(undefined))

  const layout = () => {
    const display = picture()
    const basis = live.measured()

    return display && basis && matchesCalibratedSize(display, basis) ? basis : display
  }

  const geometry = () => {
    const photo = live.photo()
    const decoded = loaded()

    const basis = live.measured()

    if (
      !interactive() ||
      !live.ready() ||
      !basis?.width ||
      !basis.height ||
      (basis.pointer && !basis.pointerGeometry) ||
      !photo ||
      decoded?.udid !== props.udid ||
      decoded.api !== props.api
    )
      return

    // A visual-only image can remain decoded when the first calibrated JPEG has identical bytes.
    if (
      decoded.frame.visualOnly &&
      (photo.visualOnly ||
        decoded.frame.image !== photo.image ||
        decoded.frame.imageWidth !== photo.imageWidth ||
        decoded.frame.imageHeight !== photo.imageHeight)
    )
      return
    const frame = decoded.frame.visualOnly ? photo : decoded.frame

    if ((!frame.live || photo.width !== undefined) && frame.image !== photo.image) return

    if (!matchesCalibratedSize(frame, basis) || !matchesCalibratedSize(photo, basis)) return

    return { width: basis.width, height: basis.height, frame, pointerGeometry: basis.pointerGeometry }
  }

  let start:
    | {
        width: number
        height: number
        frame: Picture
        pointerGeometry: string | undefined
        point: Point
        time: number
        id: number | "wheel"
        clientX: number
        clientY: number
        dragged?: boolean
        field?: AbortController
        stream?: ReturnType<typeof simulatorPointer>
        fallback: ReturnType<typeof Promise.withResolvers<LegacyInput | undefined>>
        rect: DOMRect
      }
    | undefined

  const point = (event: MouseEvent, target: HTMLElement, size: { width: number; height: number }) => {
    const rect = target.getBoundingClientRect()

    return {
      x: Math.max(0, Math.min(size.width - 1, Math.floor(((event.clientX - rect.left) / rect.width) * size.width))),
      y: Math.max(0, Math.min(size.height - 1, Math.floor(((event.clientY - rect.top) / rect.height) * size.height))),
    }
  }

  type Action = Parameters<Api["action"]>[0]["action"]

  type ContactSize = { width: number; height: number; pointerGeometry?: string; frame?: Picture }

  type Evidence = { size?: ContactSize; targets?: Point[]; field?: AbortController }

  type LegacyInput = Evidence & {
    action: Action
    focusSignal?: AbortSignal
    deliverySignal?: AbortSignal
    textRevision?: number
  }

  type Input =
    | LegacyInput
    | { contact: Promise<LegacyInput | undefined> }
    | (Evidence & { stream: ReturnType<typeof simulatorPointer>; fallback: Promise<LegacyInput | undefined> })

  let drained: ReturnType<typeof Promise.withResolvers<void>> | undefined
  let wheelEnd: ReturnType<typeof setTimeout> | undefined
  let wheelPoint: Point | undefined
  let keyboardField: AbortSignal | undefined

  function cancelPointer() {
    clearTimeout(wheelEnd)
    wheelPoint = undefined
    start?.stream?.cancel()
    start?.fallback.resolve(undefined)

    start?.field?.abort()
    start = undefined
    pin(undefined)
  }

  function currentGeometry(down: NonNullable<typeof start>, element: HTMLElement) {
    const basis = live.measured()
    const frame = live.photo()
    const box = element.getBoundingClientRect()

    return (
      live.ready() &&
      basis?.width === down.width &&
      basis.height === down.height &&
      (!down.pointerGeometry || down.pointerGeometry === basis.pointerGeometry) &&
      frame &&
      matchesCalibratedSize(frame, basis) &&
      Math.abs(box.width - down.rect.width) < 1 &&
      Math.abs(box.height - down.rect.height) < 1 &&
      Math.abs(box.left - down.rect.left) < 1 &&
      Math.abs(box.top - down.rect.top) < 1
    )
  }

  let submit: ((input: Input) => void) | undefined

  function begin(
    id: number | "wheel",
    size: NonNullable<ReturnType<typeof geometry>>,
    origin: Point,
    rect: DOMRect,
    time: number,
    clientX: number,
    clientY: number,
  ) {
    const calibration = live.measured()

    const stream =
      calibration?.pointer &&
      calibration.pointerGeometry &&
      Number.isInteger(size.width) &&
      Number.isInteger(size.height)
        ? simulatorPointer(props.udid, size.width, size.height, origin, calibration.pointerGeometry)
        : undefined

    const fallback = Promise.withResolvers<LegacyInput | undefined>()
    const field = id === "wheel" ? undefined : new AbortController()

    if (field) keyboardField = field.signal

    if (!stream) pin(size.frame)
    start = { ...size, id, point: origin, rect, time, clientX, clientY, field, stream, fallback }

    // Reserve the finger's place before a key can be typed into the tapped field.
    if (stream)
      submit?.({
        size: { width: size.width, height: size.height, pointerGeometry: size.pointerGeometry },
        field,
        stream,
        fallback: fallback.promise,
      })
    else submit?.({ contact: fallback.promise })
  }

  function finish(end: Point, drag: boolean, time: number) {
    const down = start

    if (!down) return
    start = undefined
    clearTimeout(wheelEnd)
    wheelPoint = undefined
    pin(undefined)
    const normalized = (p: Point) => ({ x: p.x / down.width, y: p.y / down.height })

    const targets = drag
      ? [down.point, { x: (down.point.x + end.x) / 2, y: (down.point.y + end.y) / 2 }, end]
      : [down.point]

    const action: Action = drag
      ? { type: "swipe", fromX: down.point.x, fromY: down.point.y, toX: end.x, toY: end.y }
      : { type: time - down.time >= 500 ? "longPress" : "tap", ...down.point }

    if ((drag || down.dragged) && drained) props.onScroll?.(drained.promise)

    // XCTest can only send a straight swipe. A drag back to its origin
    // must never activate the button underneath it.
    if (down.dragged && !drag) {
      if (!down.stream) down.field?.abort()
      down.stream?.end(end)
      down.fallback.resolve(undefined)

      return
    }

    // A tap is a screen coordinate. Keep only its geometry while queued, so
    // an animation cannot invalidate the press or retain a JPEG per tap.
    const { width, height, pointerGeometry } = down

    const legacy = {
      action,
      size: { width, height, pointerGeometry, frame: action.type === "tap" ? undefined : down.frame },
      targets: targets.map(normalized),
      field: down.field,
    }

    down.stream?.end(end)
    down.fallback.resolve(legacy)
  }

  function wheel(e: WheelEvent & { currentTarget: HTMLElement }) {
    if (props.draining || e.ctrlKey || (!e.deltaY && !e.deltaX) || !submit || full() || (start && start.id !== "wheel"))
      return
    const element = e.currentTarget

    if (start && !currentGeometry(start, element)) return cancelPointer()
    const size = start ?? geometry()

    if (!size) return
    const origin = wheelPoint ?? point(e, element, size)
    const rect = element.getBoundingClientRect()
    e.preventDefault()

    const scale = Match.value(e.deltaMode).pipe(
      Match.when(WheelEvent.DOM_DELTA_LINE, () => 16),
      Match.when(WheelEvent.DOM_DELTA_PAGE, () => rect.height),
      Match.orElse(() => 1),
    )

    // A positive wheel delta scrolls content up, as a finger moving towards the top does.
    const next = {
      x: Math.max(0, Math.min(size.width - 1, Math.round(origin.x - (e.deltaX * scale * size.width) / rect.width))),
      y: Math.max(0, Math.min(size.height - 1, Math.round(origin.y - (e.deltaY * scale * size.height) / rect.height))),
    }

    if (next.x === origin.x && next.y === origin.y) return

    if (!start) begin("wheel", size, origin, rect, e.timeStamp, e.clientX, e.clientY)
    const down = start

    if (!down) return

    if (drained) props.onScroll?.(drained.promise)
    down.stream?.move(next)
    wheelPoint = next
    clearTimeout(wheelEnd)
    wheelEnd = setTimeout(() => {
      if (currentGeometry(down, element)) finish(next, true, performance.now())
      else cancelPointer()
    }, 90)
  }

  createKeyed(
    () => interactive() && live.active() && { api: props.api, udid: props.udid, revision: props.revision },
    (key) => {
      const controller = new AbortController()
      const signal = controller.signal
      const queue: { input: Input; delivery: AbortSignal; overflow: boolean }[] = []
      let windowInput = new AbortController()
      let recheckPointer = false

      function leaveWindow() {
        windowInput.abort()
        windowInput = new AbortController()
        cancelPointer()
      }

      window.addEventListener("blur", leaveWindow, { signal })
      window.addEventListener("pagehide", leaveWindow, { signal })
      onCleanup(() => {
        controller.abort()
        queue.length = 0
        setSendingText(false)
        drained?.resolve()
        drained = undefined
        submit = undefined
        cancelPointer()
        keyboardField = undefined
        setPending(0)
      })

      async function verifyTouch(
        target: NonNullable<Evidence["size"]>,
        targets: Point[],
        signal: AbortSignal,
        native: boolean,
      ) {
        const sameGeometry = (other: { width?: number; height?: number; pointerGeometry?: string }) =>
          other.width === target.width &&
          other.height === target.height &&
          (!target.pointerGeometry || target.pointerGeometry === other.pointerGeometry)

        if (native) {
          const current = () => {
            const display = geometry()

            return pointerMeasuredAt() !== undefined && !!target.pointerGeometry && !!display && sameGeometry(display)
          }

          const measuredAt = pointerMeasuredAt()

          if (measuredAt === undefined || !current()) return

          // The host checks orientation and scale on every HID phase. Refresh a quiet
          // display before its 10s geometry lease expires, using local elapsed time.
          if (
            recheckPointer ||
            (performance.now() - measuredAt >= 8_000 && !live.referenceFor(live.photo()) && !live.recentReference())
          ) {
            signal.throwIfAborted()
            await live.confirm()
            recheckPointer = false
          }

          return current
        }

        if (!target.frame) {
          return () => {
            const basis = live.measured()
            const photo = live.photo()

            return live.ready() && !!basis && sameGeometry(basis) && !!photo && matchesCalibratedSize(photo, basis)
          }
        }

        const pressed = target.frame

        async function matches(a: Picture, b: Picture) {
          if (a === b) return true
          const [video, still] = a.imageWidth <= b.imageWidth ? [a, b] : [b, a]
          const oriented = !!target.pointerGeometry

          if (await corresponding(video, still, targets, decode, oriented)) return true
          signal.throwIfAborted()

          // Retry only the pixel comparison on the video grid, never the gesture.
          return video.imageWidth < still.imageWidth && corresponding(video, still, targets, decode, oriented, true)
        }

        async function verify(proof: Picture, certified: (checked: ReadonlySet<Picture>) => boolean) {
          const checked = new Set([proof])

          const check = async (frame: Picture) => {
            if (checked.has(frame)) return true

            if (!(await matches(frame, proof))) return false
            checked.add(frame)

            return true
          }

          const stillCurrent = () => {
            const display = geometry()
            const latest = live.photo()

            return (
              !!display &&
              sameGeometry(display) &&
              checked.has(display.frame) &&
              !!latest &&
              checked.has(latest) &&
              certified(checked)
            )
          }

          if (!(await check(pressed))) return

          // A new live frame can arrive while either the calibration request or
          // image decoding is pending. Check both the decoded and newest frames.
          const deadline = performance.now() + 100

          for (let attempt = 0; attempt < 8; attempt++) {
            if (attempt >= 3 && performance.now() >= deadline) return
            signal.throwIfAborted()
            const display = geometry()
            const latest = live.photo()

            if (!display || !sameGeometry(display) || !latest) return

            if (!(await check(display.frame)) || !(await check(latest))) return

            if (stillCurrent()) return stillCurrent
          }
        }

        // A certified frame can supersede the reference during decoding. Check the
        // original press against its replacement once before requesting a still.
        let previous: Picture | undefined

        for (let attempt = 0; attempt < 2; attempt++) {
          signal.throwIfAborted()
          const displayed = geometry()

          if (!displayed || !sameGeometry(displayed)) break
          const proof = live.referenceFor(displayed.frame) ?? live.recentReference()

          if (!proof || proof === previous) break
          previous = proof

          const valid = await verify(proof, (checked) => {
            // A stream can renew its reference while decoding. Only follow it
            // if we also compared that exact picture to the original proof.
            const current = live.referenceFor(live.photo()) ?? live.recentReference()

            return !!current && checked.has(current)
          })

          if (valid) return valid
        }

        const cached = live.recent()

        if (cached && sameGeometry(cached)) {
          const valid = await verify(cached, () => live.recent() === cached)

          if (valid) return valid
        }

        signal.throwIfAborted()
        const confirmed = await live.confirm()
        signal.throwIfAborted()

        if (sameGeometry(confirmed)) {
          const valid = await verify(confirmed, () => live.measured() === confirmed)

          if (valid) return valid
        }

        signal.throwIfAborted()
        live.reveal(confirmed)
      }

      function dequeue() {
        const input = queue.shift()?.input

        if (input && "action" in input && input.textRevision !== undefined) setSendingText(false)
        setPending(queue.length)
      }

      async function drain() {
        while (queue.length && !signal.aborted) {
          const entry = queue[0]
          const head = entry.input
          const input = "contact" in head ? await head.contact : head

          if (signal.aborted) return
          const deliverySignal = entry.delivery

          if (!input || deliverySignal.aborted || input.field?.signal.aborted) {
            dequeue()
            continue
          }

          if (entry.overflow && "action" in input && input.action.type !== "tap") {
            input.field?.abort()
            ctx.toast.show({ title: ctx.t("inputBusy"), variant: "error" })
            dequeue()
            continue
          }

          let attemptedPointer = false

          try {
            if (input.size) {
              const native = "stream" in input
              const valid = await verifyTouch(input.size, input.targets ?? [], deliverySignal, native)

              deliverySignal.throwIfAborted()

              if (!valid?.()) {
                input.field?.abort()
                ctx.toast.show({ title: ctx.t(native ? "gestureUnavailable" : "gestureChanged"), variant: "error" })
                dequeue()
                continue
              }
            }

            if (signal.aborted) return

            if ("stream" in input) {
              attemptedPointer = true

              const supported = await input.stream.run(
                (packet, signal) => key.api.pointer(packet, { signal }),
                deliverySignal,
                live.retry,
              )

              if (!supported) {
                const fallback = await input.fallback

                if (!fallback) input.field?.abort()

                if (fallback && !deliverySignal.aborted) {
                  entry.input = fallback
                  continue
                }
              }
            } else {
              const delivery = key.api.action({ udid: key.udid, action: input.action }, { signal: deliverySignal })

              live.retry()
              await delivery
            }

            deliverySignal.throwIfAborted()

            if ("action" in input && input.textRevision === textRevision) setText("")
            live.retry()
          } catch (cause) {
            if (signal.aborted) return

            input.field?.abort()

            if (!deliverySignal.aborted) {
              if (attemptedPointer) {
                recheckPointer = true
                // Refresh the geometry for the next user press. A lost reply can
                // follow real input, so the failed contact is never sent again.
                void live.confirm().then(
                  () => {
                    recheckPointer = false
                  },
                  () => {},
                )
              }

              const detail =
                Predicate.hasProperty(cause, "data") &&
                Predicate.hasProperty(cause.data, "message") &&
                Predicate.isString(cause.data.message) &&
                cause.data.message

              ctx.toast.show({
                title: detail || (cause instanceof Error && cause.message) || ctx.t("inputFailed"),
                variant: "error",
              })
            }
          }

          dequeue()
        }
      }

      submit = (input) => {
        if (props.draining) return

        if ("action" in input && input.focusSignal) {
          if (input.focusSignal.aborted) return
          const tail = queue.length > 1 && queue.at(-1)?.input

          if (
            tail &&
            "action" in tail &&
            tail.focusSignal === input.focusSignal &&
            tail.action.type === "inputText" &&
            input.action.type === "inputText" &&
            tail.action.text.length + input.action.text.length <= 4096
          ) {
            tail.action = { type: "inputText", text: tail.action.text + input.action.text }

            return
          }
        } else if ("action" in input && full()) return
        const delivery = ("action" in input && input.deliverySignal) || AbortSignal.any([signal, windowInput.signal])
        queue.push({ input, delivery, overflow: "contact" in input && full() })

        if ("action" in input && input.textRevision !== undefined) setSendingText(true)
        setPending(queue.length)

        if (queue.length === 1) {
          const completion = Promise.withResolvers<void>()
          drained = completion
          props.onInputQueue?.(completion.promise)
          void drain().finally(() => {
            completion.resolve()

            if (drained === completion) drained = undefined
          })
        }
      }

      createKeyed(surface, (element) => {
        const binding = new AbortController()

        const dispose = bindSimulatorKeyboard(element, (action, focusSignal) => {
          if (!geometry() || keyboardField?.aborted) return
          const signals = [signal, binding.signal, windowInput.signal]

          if (keyboardField) signals.push(keyboardField)
          // Once admitted, keep these keys in order on ordinary focus transfer.
          // A rejected contact or a device, window or surface change revokes them.
          submit?.({ action, focusSignal, deliverySignal: AbortSignal.any(signals) })
        })

        onCleanup(() => {
          binding.abort()
          dispose()
        })
      })
    },
  )

  return (
    <>
      <Viewport
        memory={props.camera}
        udid={props.udid}
        aspect={layout()?.aspect}
        imageWidth={layout()?.imageWidth}
        passive={!interactive() && !props.watching}
        trackpadZoom={props.watching}
        dragToPan={props.watching ? !props.drawing : undefined}
        tools={props.tools}
      >
        <div class="sim-screen" onClick={(event) => props.onInspectPoint?.(event)}>
          <Show when={picture()}>
            {(photo) => (
              <>
                <img
                  ref={setSimulatorImage}
                  draggable={false}
                  class="block max-w-full max-h-[60vh] w-auto h-auto"
                  style={{ "aspect-ratio": "var(--sim-aspect)" }}
                  src={photo().image}
                  onLoad={(e) => {
                    const image = e.currentTarget.currentSrc
                    // The same PNG may already be decoded when the legacy snapshot replaces the parent fallback.
                    const visible = photo()

                    if (visible.image !== image) return
                    const frame = live.photo()

                    if (frame?.image === image) {
                      if (
                        frame.live &&
                        (e.currentTarget.naturalWidth !== frame.imageWidth ||
                          e.currentTarget.naturalHeight !== frame.imageHeight)
                      )
                        return
                      setLoaded({ frame, udid: props.udid, api: props.api })
                    } else {
                      if (
                        image.startsWith("data:image/jpeg;base64,") &&
                        (e.currentTarget.naturalWidth !== visible.imageWidth ||
                          e.currentTarget.naturalHeight !== visible.imageHeight)
                      )
                        return
                      setLoaded({ frame: { ...visible, live: false }, udid: props.udid, api: props.api })
                    }
                  }}
                  alt={ctx.t("screenshot")}
                />
                <Show when={paired()} keyed>
                  {(sample) => {
                    const image = sample.bitmap
                    image.draggable = false
                    image.alt = ""
                    image.className = "absolute inset-0 h-full w-full pointer-events-none"

                    return image
                  }}
                </Show>
                {props.overlay}
                <Show when={interactive() && !live.staleRevision()}>
                  <div
                    class="absolute inset-0 touch-none select-none"
                    role="region"
                    inert={props.draining}
                    tabIndex={0}
                    contentEditable={true}
                    inputmode="none"
                    spellcheck={false}
                    style={{ "caret-color": "transparent" }}
                    ref={(element) => {
                      onMount(() => setSurface(element))
                      onCleanup(() => {
                        if (surface() === element) setSurface(undefined)
                      })
                    }}
                    aria-disabled={props.draining || !geometry()}
                    aria-label={ctx.t("gesture")}
                    onContextMenu={(e) => e.preventDefault()}
                    on:wheel={wheel}
                    onPointerEnter={warm}
                    onPointerDown={(e) => {
                      const size = geometry()

                      if (props.draining || !e.isPrimary || e.button !== 0) return

                      if (!submit || !size || start) {
                        e.preventDefault()
                        // Keep typing at the clicked surface. A press that was never
                        // delivered cannot select an iOS field or return focus to chat.
                        keyboardField = AbortSignal.abort()
                        e.currentTarget.focus({ preventScroll: true })

                        return
                      }

                      e.currentTarget.focus({ preventScroll: true })
                      warm()
                      const origin = point(e, e.currentTarget, size)
                      e.currentTarget.setPointerCapture(e.pointerId)
                      begin(
                        e.pointerId,
                        size,
                        origin,
                        e.currentTarget.getBoundingClientRect(),
                        e.timeStamp,
                        e.clientX,
                        e.clientY,
                      )
                    }}
                    onPointerMove={(e) => {
                      const down = start

                      if (!down || down.id !== e.pointerId) return

                      if (!currentGeometry(down, e.currentTarget)) return cancelPointer()

                      if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) >= 6) down.dragged = true
                      down.stream?.move(point(e, e.currentTarget, down))
                    }}
                    onLostPointerCapture={(e) => {
                      if (start?.id === e.pointerId) cancelPointer()
                    }}
                    onPointerCancel={(e) => {
                      if (start?.id === e.pointerId) cancelPointer()
                    }}
                    onPointerUp={(e) => {
                      const down = start

                      if (!down || down.id !== e.pointerId) return

                      if (!currentGeometry(down, e.currentTarget)) return cancelPointer()
                      finish(
                        point(e, e.currentTarget, down),
                        Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) >= 6,
                        e.timeStamp,
                      )
                    }}
                  />
                </Show>
              </>
            )}
          </Show>
        </div>
      </Viewport>
      <Show when={live.error()}>
        <Button size="small" onClick={live.retry}>
          {ctx.t("refresh")}
        </Button>
      </Show>
      <Show when={interactive()}>
        <div class="sim-keys" inert={props.draining} style={{ visibility: props.draining ? "hidden" : undefined }}>
          <form
            onSubmit={(e) => {
              e.preventDefault()

              if (text() && !sendingText()) submit?.({ action: { type: "inputText", text: text() }, textRevision })
            }}
          >
            <input
              placeholder={ctx.t("text")}
              class="rounded border px-2 py-1"
              maxlength={4096}
              aria-label={ctx.t("text")}
              value={text()}
              onInput={(e) => {
                textRevision++
                setText(e.currentTarget.value)
              }}
            />
            <Button type="submit" size="small" disabled={full() || sendingText() || !text()}>
              {ctx.t("send")}
            </Button>
          </form>
          <For each={["Home", "Enter"] as const}>
            {(key) => (
              <Button
                size="small"
                variant="outline"
                type="button"
                class="rounded border px-2 py-1"
                disabled={full()}
                onClick={() => submit?.({ action: { type: "key", key } })}
              >
                {key}
              </Button>
            )}
          </For>
        </div>
      </Show>
    </>
  )
}
