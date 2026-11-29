import { createSignal, For, onCleanup, Show } from "solid-js"
import { createKeyed, usePlugin } from "@opencode/plugin/gui"
import { Button } from "@opencode/ui/button"
import Viewport from "./viewport"
import { SimulatorLoading } from "./loading"
import { liveFrame, matchesCalibratedSize, type FrameProps, type Picture } from "./live-frame"
import { simulatorPointer } from "./pointer"
import type Simulator from "./index"
import type { ServerRef } from "@opencode/plugin/gui"

type Api = ServerRef["client"]["experimental"]["iosSimulator"]

type Point = { x: number; y: number }

// The passive encoder can scale or recompress a screen. Compare only on input,
// including the target neighborhoods so a small control is not averaged away.
async function corresponding(
  before: Picture,
  after: Picture,
  targets: Point[],
  decode: (frame: Picture) => Promise<HTMLImageElement>,
) {
  if (!matchesCalibratedSize(before, after)) return false

  if (before.image === after.image) return before.imageWidth === after.imageWidth
  const localWidth = Math.max(1, Math.min(32, Math.round(Math.min(before.imageWidth, after.imageWidth) * 0.08)))

  const localHeight = Math.max(
    1,
    Math.min(32, Math.round(Math.min(before.imageWidth / before.aspect, after.imageWidth / after.aspect) * 0.08)),
  )

  const side = 48

  const samples = await Promise.all(
    [before, after].map(async (frame) => {
      const image = await decode(frame)
      const w = image.naturalWidth
      const h = image.naturalHeight

      if (w !== frame.imageWidth || h !== frame.imageHeight) return
      const canvas = document.createElement("canvas")
      canvas.width = side
      canvas.height = side + localHeight * targets.length
      const context = canvas.getContext("2d", { willReadFrequently: true })

      if (!context) return
      context.imageSmoothingQuality = "high"
      context.drawImage(image, 0, 0, side, side)

      for (const [i, point] of targets.entries()) {
        const sw = w * 0.08
        const sh = h * 0.08
        context.drawImage(
          image,
          Math.max(0, Math.min(w - sw, point.x * w - sw / 2)),
          Math.max(0, Math.min(h - sh, point.y * h - sh / 2)),
          sw,
          sh,
          0,
          side + localHeight * i,
          localWidth,
          localHeight,
        )
      }

      return context.getImageData(0, 0, canvas.width, canvas.height).data
    }),
  )

  const [a, b] = samples

  if (!a || !b) return false

  const difference = (i: number, j: number) =>
    (Math.abs(a[i * 4] - b[j * 4]) + Math.abs(a[i * 4 + 1] - b[j * 4 + 1]) + Math.abs(a[i * 4 + 2] - b[j * 4 + 2])) / 3

  // Limit each cell's vote so a blinking badge cannot dominate the fixed landmarks.
  const pixels = side * side
  let aligned = 0
  let reversed = 0
  let quarter = 0
  let threeQuarters = 0
  const square = Math.abs(before.aspect - 1) < 0.02

  for (let i = 0; i < pixels; i++) {
    aligned += Math.min(48, difference(i, i))
    reversed += Math.min(48, difference(i, pixels - 1 - i))

    if (square) {
      const rotated = (i % side) * side + side - 1 - Math.floor(i / side)
      quarter += Math.min(48, difference(i, rotated))
      threeQuarters += Math.min(48, difference(i, pixels - 1 - rotated))
    }
  }

  const error = aligned / pixels
  const alternate = (square ? Math.min(reversed, quarter, threeQuarters) : reversed) / pixels

  if (error > 10 || alternate + 0.15 < error || (error > 1.5 && alternate <= error * 1.15)) return false

  // Score small neighborhoods separately. A changed button at the intended point
  // must not disappear into the screen-wide average; isolated JPEG noise may.
  for (let n = 0; n < targets.length; n++) {
    const sums = [0, 0, 0, 0]
    const counts = [0, 0, 0, 0]

    for (let y = 0; y < localHeight; y++) {
      for (let x = 0; x < localWidth; x++) {
        const i = (side + n * localHeight + y) * side + x
        const block = Number(x * 2 >= localWidth) + 2 * Number(y * 2 >= localHeight)
        sums[block] += Math.min(100, difference(i, i))
        counts[block]++
      }
    }

    if (
      sums.some((sum, i) => sum > counts[i] * 10) ||
      sums.reduce((total, sum) => total + sum, 0) > localWidth * localHeight * 6
    )
      return false
  }

  return true
}

type DisplayFrame = { image: string; width: number; height: number }

export default function Controls(
  props: FrameProps & {
    fallback?: DisplayFrame
    onLastFrame?: (udid: string, frame: DisplayFrame) => void
  },
) {
  const ctx = usePlugin<typeof Simulator>()
  const live = liveFrame(props)
  const decoded = new WeakMap<Picture, Promise<HTMLImageElement>>()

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
    if (live.ready() && live.measured() && !live.recent() && !live.referenced(geometry()?.frame))
      void live.confirm().catch(() => {})
  }

  const [pending, setPending] = createSignal(0)
  const [error, setError] = createSignal("")
  const [text, setText] = createSignal("")
  const [loaded, setLoaded] = createSignal<{ frame: Picture; udid: string; api: Api }>()
  onCleanup(() => {
    const decoded = loaded()

    if (decoded?.frame.live && decoded.api === props.api) {
      const { image, imageWidth, imageHeight } = decoded.frame
      props.onLastFrame?.(decoded.udid, { image, width: imageWidth, height: imageHeight })
    }
  })

  const [pinned, pin] = createSignal<Picture>()
  const interactive = () => props.interactive !== false
  const full = () => pending() >= 8

  const picture = () => {
    const frame = pinned() ?? live.photo()

    if (frame) return frame
    const fallback = props.fallback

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

    return { width: basis.width, height: basis.height, frame }
  }

  let start:
    | {
        width: number
        height: number
        frame: Picture
        point: Point
        time: number
        id: number | "wheel"
        clientX: number
        clientY: number
        stream?: ReturnType<typeof simulatorPointer>
        fallback?: ReturnType<typeof Promise.withResolvers<LegacyInput | undefined>>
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

  type Evidence = { size?: { width: number; height: number; frame: Picture }; targets?: Point[] }
  type LegacyInput = Evidence & { action: Action }
  type Input =
    | LegacyInput
    | (Evidence & { stream: ReturnType<typeof simulatorPointer>; fallback: Promise<LegacyInput | undefined> })
  let wheelEnd: ReturnType<typeof setTimeout> | undefined
  let wheelPoint: Point | undefined

  function cancelPointer() {
    clearTimeout(wheelEnd)
    wheelPoint = undefined
    start?.stream?.cancel()
    start?.fallback?.resolve(undefined)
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
      (!down.stream || down.stream.geometry === basis.pointerGeometry) &&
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
    const fallback = stream ? Promise.withResolvers<LegacyInput | undefined>() : undefined
    if (!stream) pin(size.frame)
    start = { ...size, id, point: origin, rect, time, clientX, clientY, stream, fallback }
    if (stream && fallback)
      submit?.({
        size,
        targets: [{ x: origin.x / size.width, y: origin.y / size.height }],
        stream,
        fallback: fallback.promise,
      })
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
    const legacy = { action, size: down, targets: targets.map(normalized) }
    if (down.stream) {
      down.stream.end(end)
      down.fallback?.resolve(legacy)
    } else submit?.(legacy)
  }

  function wheel(e: WheelEvent & { currentTarget: HTMLElement }) {
    if (e.ctrlKey || (!e.deltaY && !e.deltaX) || !submit || full() || (start && start.id !== "wheel")) return
    const element = e.currentTarget
    if (start && !currentGeometry(start, element)) return cancelPointer()
    const size = start ?? geometry()
    if (!size) return
    const origin = wheelPoint ?? point(e, element, size)
    const rect = element.getBoundingClientRect()
    e.preventDefault()
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1
    // A positive wheel delta scrolls content up, as a finger moving towards the top does.
    const next = {
      x: Math.max(0, Math.min(size.width - 1, Math.round(origin.x - (e.deltaX * scale * size.width) / rect.width))),
      y: Math.max(0, Math.min(size.height - 1, Math.round(origin.y - (e.deltaY * scale * size.height) / rect.height))),
    }
    if (next.x === origin.x && next.y === origin.y) return
    if (!start) begin("wheel", size, origin, rect, e.timeStamp, e.clientX, e.clientY)
    const down = start
    if (!down) return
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
      const queue: Input[] = []
      window.addEventListener("blur", cancelPointer, { signal })
      window.addEventListener("pagehide", cancelPointer, { signal })
      setError("")
      onCleanup(() => {
        controller.abort()
        queue.length = 0
        submit = undefined
        cancelPointer()
        setPending(0)
      })

      async function drain() {
        while (queue.length && !signal.aborted) {
          const input = queue[0]

          try {
            if (input.size) {
              const target = input.size

              const targets = input.targets ?? []

              const matches = (candidate: Picture) =>
                candidate.width === target.width &&
                candidate.height === target.height &&
                corresponding(target.frame, candidate, targets, decode)

              const cached = live.recent()
              const current = live.photo()
              // Check both the gesture's pinned frame and the current view when reusing a prior calibration.

              const displayed = geometry()

              const attested =
                displayed &&
                displayed.width === target.width &&
                displayed.height === target.height &&
                live.referenced(displayed.frame) &&
                (target.frame.image === displayed.frame.image ||
                  (await corresponding(
                    target.frame.imageWidth <= displayed.frame.imageWidth ? target.frame : displayed.frame,
                    target.frame.imageWidth <= displayed.frame.imageWidth ? displayed.frame : target.frame,
                    targets,
                    decode,
                  ))) &&
                live.referenced(displayed.frame)

              const reuse =
                attested ||
                (cached &&
                  current &&
                  (await matches(cached)) &&
                  (current.image === target.frame.image || (await corresponding(current, cached, targets, decode))) &&
                  live.recent() === cached)

              if (signal.aborted) return

              if (!reuse) {
                const confirmed = await live.confirm()

                if (signal.aborted) return
                const valid = await matches(confirmed)

                if (signal.aborted) return

                if (!valid) {
                  live.reveal(confirmed)
                  setError("The simulator screen changed. Repeat the gesture on the current frame.")
                  queue.shift()
                  setPending(queue.length)
                  continue
                }
              }
            }

            if ("stream" in input) {
              const supported = await input.stream.run(
                (packet, signal) => key.api.pointer(packet, { signal }),
                signal,
                live.retry,
              )
              if (!supported) {
                const fallback = await input.fallback
                if (fallback && !signal.aborted) {
                  queue[0] = fallback
                  continue
                }
              }
            } else {
              const delivery = key.api.action({ udid: key.udid, action: input.action }, { signal })
              live.retry()
              await delivery
            }

            if (signal.aborted) return
            live.retry()
          } catch (cause) {
            if (signal.aborted) return
            setError(String(cause))
          }

          queue.shift()
          setPending(queue.length)
        }
      }

      submit = (input) => {
        if (queue.length >= 8) return
        queue.push(input)
        setPending(queue.length)

        if (queue.length === 1) {
          setError("")
          void drain()
        }
      }
    },
  )

  return (
    <>
      <Viewport aspect={layout()?.aspect} imageWidth={layout()?.imageWidth} passive={!interactive()}>
        <div class="sim-screen">
          <Show
            when={picture()}
            fallback={
              <Show when={!live.error()}>
                <SimulatorLoading kind="frame" label={ctx.t("loading")} />
              </Show>
            }
          >
            {(photo) => (
              <>
                <img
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
                <Show when={interactive() && !live.staleRevision()}>
                  <div
                    class="absolute inset-0 touch-none select-none"
                    role="region"
                    aria-disabled={!geometry() || full()}
                    aria-label={ctx.t("gesture")}
                    onContextMenu={(e) => e.preventDefault()}
                    on:wheel={wheel}
                    onPointerEnter={warm}
                    onPointerDown={(e) => {
                      const size = geometry()

                      if (!submit || start || !size || full() || !e.isPrimary || e.button !== 0) return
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
                      if (!down?.stream || down.id !== e.pointerId) return
                      if (!currentGeometry(down, e.currentTarget)) return cancelPointer()
                      down.stream.move(point(e, e.currentTarget, down))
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
      <Show when={interactive() && live.photo() && !live.measured()?.width}>
        <p role="status">Screen input is waiting for measured simulator dimensions.</p>
      </Show>
      <Show when={live.error()}>
        {(message) => (
          <p role="alert">
            {message()}{" "}
            <Button size="small" onClick={live.retry}>
              {ctx.t("refresh")}
            </Button>
          </p>
        )}
      </Show>
      <Show when={interactive()}>
        <div class="sim-keys">
          <form
            onSubmit={(e) => {
              e.preventDefault()

              if (text()) submit?.({ action: { type: "inputText", text: text() } })
            }}
          >
            <input
              placeholder={ctx.t("text")}
              class="rounded border px-2 py-1"
              maxlength={4096}
              aria-label={ctx.t("text")}
              value={text()}
              onInput={(e) => setText(e.currentTarget.value)}
            />
            <Button type="submit" size="small" disabled={full() || !text()}>
              {ctx.t("type")}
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
          <Show when={error()}>
            <p role="alert">{error()}</p>
          </Show>
        </div>
      </Show>
    </>
  )
}
