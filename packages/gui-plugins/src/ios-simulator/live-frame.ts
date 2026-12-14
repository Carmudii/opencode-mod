import { ClientError } from "@opencode/client/promise"
import { Predicate } from "effect"
import { createSignal, onCleanup } from "solid-js"
import { createKeyed, usePanel, type ServerRef } from "@opencode/plugin/gui"
import { capture } from "./api"

type Api = ServerRef["client"]["experimental"]["iosSimulator"]

type VideoUpdate = Awaited<ReturnType<Api["liveFrame"]>>

type VideoQuery = Parameters<Api["liveFrame"]>[0]

const videoBackoff = new WeakMap<Api, number>()

export function missingSimulatorRoute(cause: unknown) {
  return (
    cause instanceof ClientError &&
    ((cause.reason === "UnexpectedStatus" &&
      Predicate.hasProperty(cause.cause, "status") &&
      (cause.cause.status === 404 || cause.cause.status === 405)) ||
      (cause.reason === "UnsupportedContentType" && cause.message.includes("text/html")))
  )
}

// One frame can be decoding while the reader keeps only the newest pending JPEG.
// Missing routes and broken streams fall through to the existing cursor reader.
export function nativeVideo(api: Api, query: VideoQuery, scope: AbortSignal) {
  if (performance.now() < (videoBackoff.get(api) ?? 0)) return
  const controller = new AbortController()
  const signal = AbortSignal.any([scope, controller.signal])
  let latest: { update: VideoUpdate; received: number } | undefined
  let waiting: (() => void) | undefined
  let ended = false
  let failure: unknown
  let deadline = -Infinity
  let connected = false
  let silence = performance.now() + 15_000
  let watchdog = setTimeout(checkSilence, 15_000)

  function checkSilence() {
    const remaining = silence - performance.now()

    if (remaining > 0) watchdog = setTimeout(checkSilence, remaining)
    else controller.abort(new Error("Simulator video stream stopped responding"))
  }

  function close() {
    clearTimeout(watchdog)
    controller.abort()
    waiting?.()
  }

  const wake = () => {
    clearTimeout(watchdog)
    waiting?.()
  }

  signal.addEventListener("abort", wake, { once: true })
  void (async () => {
    try {
      for await (const update of api.liveFrames(query, { signal })) {
        if (signal.aborted) break

        if (update.kind !== "frame" && update.kind !== "idle") throw new Error("Invalid simulator video response")
        const received = performance.now()
        silence = received + 9000

        if (!connected) {
          connected = true
          clearTimeout(watchdog)
          watchdog = setTimeout(checkSilence, 9000)
        }

        if (update.kind === "frame" || latest?.update.kind !== "frame") latest = { update, received }
        waiting?.()
      }
    } catch (cause) {
      failure = cause
    } finally {
      clearTimeout(watchdog)
      signal.removeEventListener("abort", wake)
      ended = true
      waiting?.()
    }
  })()

  return {
    close,
    async take(request: AbortSignal, previousImage?: string) {
      try {
        if (!latest && !ended && !signal.aborted && !request.aborted) {
          const next = Promise.withResolvers<void>()
          waiting = next.resolve
          request.addEventListener("abort", waiting, { once: true })
          await next.promise
          request.removeEventListener("abort", waiting)
          waiting = undefined
        }

        request.throwIfAborted()
        signal.throwIfAborted()
        const item = latest
        latest = undefined

        if (!item) throw failure ?? new Error("Simulator video stream ended")
        const frame = item.update

        if (frame.kind === "frame") {
          if (frame.image !== previousImage) {
            if (!frame.image.startsWith("data:image/jpeg;base64,")) throw new Error("Invalid simulator video image")
            const image = new Image()
            image.src = frame.image
            await image.decode()

            if (image.naturalWidth !== frame.pixelWidth || image.naturalHeight !== frame.pixelHeight)
              throw new Error("Invalid simulator video dimensions")
          }

          const now = performance.now()
          // Carry the deadline across late ticks without building up a catch-up burst.

          if (deadline < now - 1000 / 90) deadline = now
          const remaining = deadline - now
          deadline += 1000 / 90

          if (remaining >= 1) await new Promise((resolve) => setTimeout(resolve, remaining))
          request.throwIfAborted()
          signal.throwIfAborted()
        }

        return item
      } catch (cause) {
        if (!scope.aborted && !request.aborted && (!signal.aborted || signal.reason?.name !== "AbortError"))
          videoBackoff.set(api, missingSimulatorRoute(cause) ? Infinity : performance.now() + 30_000)
        throw cause
      }
    },
  }
}

export type FrameProps = { api: Api; udid: string; revision: number; interactive?: boolean }

export type Picture = {
  image: string
  imageWidth: number
  imageHeight: number
  aspect: number
  width?: number
  height?: number
  reference?: { pixelWidth: number; pixelHeight: number; capturedAt: string }
  capturedAt?: number
  live: boolean
  visualOnly?: boolean
  pointer?: boolean
  pointerGeometry?: string
}

/** Official stills are full size. sim-video rounds each 40% encoder axis independently. */
export function matchesCalibratedSize(display: Pick<Picture, "imageWidth" | "imageHeight">, calibrated: Picture) {
  if (display.imageWidth === calibrated.imageWidth && display.imageHeight === calibrated.imageHeight) return true

  return (
    Math.sign(display.imageWidth - display.imageHeight) === Math.sign(calibrated.imageWidth - calibrated.imageHeight) &&
    Math.abs(display.imageWidth - 0.4 * calibrated.imageWidth) <= 2 &&
    Math.abs(display.imageHeight - 0.4 * calibrated.imageHeight) <= 2
  )
}

// Compare the JPEG supplied by the capture backend without a second decode or pixel readback.
const motionPeriod = 1000 / 30

const idlePeriod = 650

const recentReferenceMs = 1000

const hostReferenceMs = 4000

export function liveFrame(props: FrameProps, hasHandoff: () => boolean) {
  const panel = usePanel()
  const [visible, setVisible] = createSignal(!document.hidden)
  const [last, setLast] = createSignal<{ api: Api; udid: string; revision: number; picture: Picture }>()
  const [measured, setMeasured] = createSignal<Picture>()
  const [ready, setReady] = createSignal(false)
  const [error, setError] = createSignal("")
  const visibility = () => setVisible(!document.hidden)
  const active = () => visible() && panel.visible()

  const photo = () => {
    const saved = last()

    return saved?.udid === props.udid && saved.api === props.api ? saved.picture : undefined
  }

  type Sample = { picture: Picture; received: number; geometry?: string }

  let sample: Sample | undefined
  let previousSample: Sample | undefined
  let referenceFloor = -Infinity

  function compatible(display: Picture, basis: Picture) {
    const ref = display.reference

    return (
      matchesCalibratedSize(display, basis) &&
      (!ref || (ref.pixelWidth === basis.imageWidth && ref.pixelHeight === basis.imageHeight))
    )
  }

  function referenced(display: Picture | undefined) {
    const basis = measured()
    const source = sample?.picture
    const ref = source?.reference

    if (
      !active() ||
      !ready() ||
      last()?.revision !== props.revision ||
      !sample ||
      !basis ||
      !display ||
      !source ||
      !ref ||
      sample.geometry !== basis.pointerGeometry ||
      Date.parse(ref.capturedAt) < referenceFloor ||
      photo()?.image !== display.image ||
      display.image !== source.image ||
      display.imageWidth !== source.imageWidth ||
      display.imageHeight !== source.imageHeight ||
      !compatible(source, basis)
    )
      return false
    const elapsed = performance.now() - sample.received
    const age = (source.capturedAt ?? NaN) - Date.parse(ref.capturedAt)

    return elapsed <= 2500 && age >= -500 && Math.max(0, age) + elapsed <= 4500
  }

  // The browser may still be decoding the newest packet. Return the current host-
  // confirmed picture so the caller can compare the actual touched pixels.
  function referenceFor(display: Picture | undefined) {
    const current = sample

    if (!display || !current || !referenced(current.picture)) return

    if (referenced(display)) return current.picture
    const prior = previousSample
    const basis = measured()

    if (
      prior?.picture === display &&
      prior.geometry &&
      prior.geometry === current.geometry &&
      prior.picture.reference?.capturedAt === current.picture.reference?.capturedAt &&
      performance.now() - prior.received <= 100 &&
      (current.picture.capturedAt ?? Infinity) - (display.capturedAt ?? -Infinity) <= 100 &&
      basis &&
      compatible(display, basis)
    )
      return current.picture
  }

  let measuredAt = -Infinity
  let recentReference: (() => Picture | undefined) | undefined
  let reveal: ((picture: Picture) => void) | undefined
  let confirm: (() => Promise<Picture>) | undefined
  let refresh: (() => void) | undefined
  document.addEventListener("visibilitychange", visibility)
  onCleanup(() => document.removeEventListener("visibilitychange", visibility))
  createKeyed(
    () =>
      active() && {
        api: props.api,
        udid: props.udid,
        revision: props.revision,
        interactive: props.interactive !== false,
      },
    (key) => {
      const controller = new AbortController()
      const signal = controller.signal
      let timer: ReturnType<typeof setTimeout> | undefined
      let running = false
      let again = false
      let fastUntil = 0
      let started = -Infinity
      let unchanged = 0
      let failures = 0
      let legacy = false
      let monitorAfter = 0
      let monitorFailures = 0
      let cursor: string | undefined
      let waiting: AbortController | undefined
      let feed: ReturnType<typeof nativeVideo>
      let receivedAt: number | undefined
      let calibratedOnly = false
      let displayedThisActivation = false
      let lastAttempt = -Infinity
      let pending: ReturnType<typeof Promise.withResolvers<Picture>> | undefined
      let confirmation: Promise<Picture> | undefined
      let holdUntil = 0
      let certified: Sample | undefined
      let expiry: ReturnType<typeof setTimeout> | undefined

      function forgetReference() {
        clearTimeout(expiry)
        expiry = undefined
        certified = undefined
      }

      const streamPicture = () =>
        cursor &&
        monitorAfter === 0 &&
        !calibratedOnly &&
        !legacy &&
        displayedThisActivation &&
        sample?.picture.image === photo()?.image
          ? sample?.picture
          : undefined

      // Only the last certified sender JPEG is useful for a local pixel comparison.
      // Once it leaves the screen, release it even if the next read stays pending.
      function rememberReference(picture: Picture) {
        const basis = measured()

        if (
          streamPicture() !== picture ||
          !key.interactive ||
          !basis?.pointerGeometry ||
          picture.imageWidth >= basis.imageWidth ||
          !compatible(picture, basis)
        ) {
          forgetReference()

          return
        }

        if (picture.reference) {
          forgetReference()

          if (referenced(picture)) certified = sample
        } else if (certified && !expiry) {
          const left = recentReferenceMs - (performance.now() - certified.received)

          if (left <= 0) forgetReference()
          else expiry = setTimeout(forgetReference, left)
        }
      }

      recentReference = () => {
        const current = streamPicture()
        const basis = measured()
        const anchor = certified?.picture.reference

        if (
          !active() ||
          !ready() ||
          key.revision !== props.revision ||
          !current ||
          current.reference ||
          !sample ||
          !certified ||
          !anchor ||
          !basis?.pointerGeometry ||
          certified.geometry !== basis.pointerGeometry ||
          sample.geometry !== certified.geometry ||
          current.imageWidth !== certified.picture.imageWidth ||
          current.imageHeight !== certified.picture.imageHeight ||
          !compatible(certified.picture, basis)
        )
          return
        const now = performance.now()
        const at = current.capturedAt ?? NaN
        const verifiedAt = certified.picture.capturedAt ?? NaN
        const gap = at - verifiedAt
        const origin = Date.parse(anchor.capturedAt)
        const elapsed = now - certified.received

        if (
          elapsed <= recentReferenceMs &&
          now - sample.received <= recentReferenceMs &&
          gap >= 0 &&
          gap <= recentReferenceMs &&
          origin >= referenceFloor &&
          Math.max(0, verifiedAt - origin) + elapsed <= hostReferenceMs &&
          Math.max(0, at - origin) + (now - sample.received) <= hostReferenceMs
        )
          return certified.picture
      }

      const showStill = (picture: Picture) => {
        feed?.close()
        feed = undefined
        forgetReference()
        previousSample = undefined
        sample = undefined
        cursor = undefined
        holdUntil = performance.now() + idlePeriod
        setLast({ ...key, picture })

        if (!running) schedule(idlePeriod)
      }

      reveal = (picture) => {
        const current = streamPicture()

        if (current && compatible(current, picture)) return
        showStill(picture)
      }

      function measure(picture: Picture) {
        const display = streamPicture()

        // A still taken before rotation may finish after video has shown the new orientation.
        if (
          display &&
          !compatible(display, picture) &&
          !((picture.capturedAt ?? -Infinity) > (display.capturedAt ?? Infinity))
        )
          return false
        const before = measured()

        // A calibrated orientation also supports pixel-verified XCTest gestures
        // when this runtime cannot deliver native pointer events.
        if (!picture.pointerGeometry) forgetReference()

        const changed =
          before &&
          (before.pointerGeometry !== picture.pointerGeometry ||
            before.width !== picture.width ||
            before.height !== picture.height)

        if (changed || (sample && !compatible(sample.picture, picture))) {
          referenceFloor = picture.capturedAt ?? -Infinity
          showStill(picture)
        }

        measuredAt = performance.now()
        setMeasured(picture.width && picture.height ? picture : undefined)

        return true
      }

      function calibrate() {
        return (confirmation ??= (async () => {
          for (let attempt = 0; attempt < 2; attempt++) {
            const picture = await read("calibrated")
            signal.throwIfAborted()

            if (picture && measure(picture)) return picture
          }

          throw new Error("Simulator calibration is unavailable.")
        })()
          .catch((cause) => {
            forgetReference()
            throw cause
          })
          .finally(() => {
            confirmation = undefined
          }))
      }

      confirm = () => {
        if (pending) return pending.promise

        // Keep the native sender running during an independent input check.
        if (confirmation || streamPicture()) return calibrate()

        pending = Promise.withResolvers<Picture>()

        waiting?.abort()

        if (!running) schedule(0)

        return pending.promise
      }

      let frameSupported = photo()?.live === true

      const schedule = (ms: number) => {
        clearTimeout(timer)
        timer = setTimeout(() => void next(), ms)
      }

      refresh = () => {
        fastUntil = performance.now() + 500

        if (running) again = true
        else schedule(Math.max(0, started + motionPeriod - performance.now()))
      }

      onCleanup(() => {
        forgetReference()
        recentReference = undefined
        previousSample = undefined
        sample = undefined
        referenceFloor = -Infinity
        feed?.close()
        controller.abort()
        waiting?.abort()
        clearTimeout(timer)
        pending?.reject(new DOMException("Simulator selection changed", "AbortError"))
        reveal = undefined
        confirm = undefined
        setMeasured(undefined)
        refresh = undefined
        setReady(false)
      })
      setError("")

      async function changed() {
        const request = new AbortController()
        waiting = request

        try {
          const query = {
            udid: key.udid,
            after: cursor,
            ...(key.interactive ? { responsive: true } : { visualOnly: true }),
          }

          let result: VideoUpdate | undefined
          receivedAt = undefined

          const active = (feed ??= nativeVideo(key.api, query, signal))

          if (active) {
            try {
              const item = await active.take(request.signal, photo()?.image)
              result = item.update
              receivedAt = item.received

              if (active !== feed) return
            } catch (cause) {
              if (signal.aborted || request.signal.aborted) throw cause

              if (active !== feed) return
              active.close()
              feed = undefined
              result = undefined
              receivedAt = undefined
            }
          }

          result ??= await key.api.liveFrame(query, { signal: request.signal })
          signal.throwIfAborted()
          request.signal.throwIfAborted()
          // Older hosts can answer unknown API paths with their HTML shell.

          if (result?.kind !== "idle" && result?.kind !== "frame") {
            forgetReference()
            monitorAfter = Infinity

            return
          }

          monitorAfter = 0
          monitorFailures = 0
          calibratedOnly = false
          legacy = false
          // Fetch the current head again if these pixels were suppressed by a calibrated reveal.
          cursor = performance.now() >= holdUntil ? result.cursor : undefined

          return result
        } catch (cause) {
          forgetReference()

          if (signal.aborted) throw cause

          if (request.signal.aborted) return
          cursor = undefined

          monitorAfter = missingSimulatorRoute(cause)
            ? Infinity
            : performance.now() + Math.min(30_000, 1000 * 2 ** Math.min(5, monitorFailures++))
        } finally {
          waiting = undefined
        }
      }

      const reconnecting = () => monitorAfter > 0 && started >= monitorAfter

      async function read(mode: "passive" | "calibrated"): Promise<Picture | undefined> {
        if (!legacy || reconnecting()) {
          try {
            const update = mode === "passive" && started >= monitorAfter ? await changed() : undefined
            signal.throwIfAborted()

            if (update?.kind === "idle" || (pending && mode === "passive")) return

            if (!update && mode === "passive" && confirmation && !measured()) {
              // A host without a live stream can display the still already in flight.
              await confirmation

              return
            }

            let frame = update ?? (await key.api.frame({ udid: key.udid, mode }, { signal }))
            signal.throwIfAborted()

            // Orientation can be unavailable during a display change. Retry before
            // using the existing pixel-verified tap path on a host without a token.
            if (mode === "calibrated" && "pointer" in frame && frame.pointer && !frame.pointerGeometry) {
              frame = await key.api.frame({ udid: key.udid, mode }, { signal })
              signal.throwIfAborted()
            }

            if (!frame.image.startsWith("data:image/jpeg;base64,") || !(frame.pixelWidth > 0 && frame.pixelHeight > 0))
              throw new Error("Invalid simulator frame")
            const w = "logicalWidth" in frame ? frame.logicalWidth : undefined
            const h = "logicalHeight" in frame ? frame.logicalHeight : undefined

            // Some older servers ignore mode and include geometry on every response.
            // Use explicit calibrated requests there; passive replies never authorize input.
            if (mode === "passive" && (w !== undefined || h !== undefined)) calibratedOnly = true

            const calibrated =
              mode === "calibrated" &&
              w !== undefined &&
              h !== undefined &&
              Number.isFinite(w) &&
              Number.isFinite(h) &&
              w > 0 &&
              h > 0 &&
              Math.abs(frame.pixelWidth - (w * frame.pixelHeight) / h) <= 1

            frameSupported = true

            return {
              image: frame.image,
              imageWidth: frame.pixelWidth,
              imageHeight: frame.pixelHeight,
              aspect: frame.pixelWidth / frame.pixelHeight,
              live: true,
              capturedAt: Date.parse(frame.capturedAt),
              ...(!key.interactive && { visualOnly: true }),
              ...(key.interactive && mode === "passive" && { reference: frame.reference }),
              ...(calibrated && {
                width: w,
                height: h,
                pointer: "pointer" in frame && frame.pointer === true && !!frame.pointerGeometry,
                pointerGeometry: "pointerGeometry" in frame ? frame.pointerGeometry : undefined,
              }),
            }
          } catch (cause) {
            if (signal.aborted || frameSupported || props.interactive === false) throw cause
            const result = await key.api.capabilities({ udid: key.udid }, { signal })
            signal.throwIfAborted()

            if (result.capabilities.frame) {
              frameSupported = true
              throw cause
            }

            legacy = true
          }
        }

        const shot = await capture(key.api, key.udid, signal)

        return {
          image: shot.image,
          imageWidth: shot.width,
          imageHeight: shot.height,
          aspect: shot.width / shot.height,
          width: shot.width,
          height: shot.height,
          live: false,
        }
      }

      async function next() {
        running = true
        started = performance.now()

        const interactive = props.interactive !== false

        const mode =
          interactive &&
          (pending ||
            (!confirmation &&
              !reconnecting() &&
              (calibratedOnly || (!measured() && started - lastAttempt >= idlePeriod))))
            ? "calibrated"
            : "passive"

        if (mode === "calibrated") lastAttempt = started

        try {
          const picture = await read(mode)

          if (signal.aborted || !picture) return
          // A cached still can arrive after a newer video packet. Keep the displayed
          // sample and its evidence together until a new observation or a capture reset.

          if (
            mode === "passive" &&
            (picture.capturedAt ?? NaN) < Math.max(referenceFloor, sample?.picture.capturedAt ?? -Infinity)
          ) {
            if (picture.reference) forgetReference()
            unchanged = Math.min(unchanged + 1, 7)

            return
          }

          const display = photo()

          const separate =
            mode === "calibrated" &&
            displayedThisActivation &&
            display?.live &&
            last()?.revision === key.revision &&
            !calibratedOnly &&
            !legacy

          if (!picture.live || mode === "calibrated") {
            if (!measure(picture)) {
              pending?.reject(new Error("Simulator geometry changed before input."))
              pending = undefined

              return
            }

            if (pending) {
              pending.resolve(picture)
              pending = undefined
            }
          } else {
            const basis = measured()

            if (performance.now() >= holdUntil) {
              const received =
                sample && sample.picture.capturedAt === picture.capturedAt
                  ? sample.received
                  : (receivedAt ?? performance.now())

              if (sample?.picture.image !== picture.image) previousSample = sample
              sample = { picture, received, geometry: basis?.pointerGeometry }
            }

            if (basis && !compatible(picture, basis)) {
              previousSample = undefined
              referenceFloor = picture.capturedAt ?? -Infinity
              setMeasured(undefined)
              lastAttempt = -Infinity
            }
          }

          const previous = photo()
          const same = previous?.image === picture.image
          unchanged = same ? Math.min(unchanged + 1, 7) : 0

          if (
            !separate &&
            performance.now() >= holdUntil &&
            (!same ||
              previous.visualOnly !== picture.visualOnly ||
              previous.width !== picture.width ||
              previous.height !== picture.height ||
              previous.aspect !== picture.aspect ||
              previous.imageWidth !== picture.imageWidth ||
              last()?.revision !== key.revision)
          )
            setLast({ ...key, picture })
          displayedThisActivation = true
          setReady(true)

          if (mode === "passive") rememberReference(picture)
          setError("")
          failures = 0
        } catch (cause) {
          if (signal.aborted) return
          forgetReference()
          previousSample = undefined
          sample = undefined
          pending?.reject(cause)
          pending = undefined
          setReady(false)
          setError(String(cause))
          failures++
        } finally {
          running = false

          if (!signal.aborted) {
            if (failures) schedule(Math.min(6000, 400 * 2 ** Math.min(4, failures - 1)))
            else if (pending) schedule(0)
            else if (feed && cursor && !calibratedOnly && performance.now() >= holdUntil)
              queueMicrotask(() => {
                if (!signal.aborted && !running) void next()
              })
            else if (monitorAfter === 0 && cursor && !calibratedOnly)
              schedule(Math.max(0, started + motionPeriod - performance.now(), holdUntil - performance.now()))
            else if (again || !legacy) {
              const now = performance.now()
              const elapsed = now - started
              const ceiling = now < fastUntil ? 90 : idlePeriod
              const period = again ? motionPeriod : Math.min(ceiling, motionPeriod * 2 ** Math.max(0, unchanged - 2))
              // Slow simctl captures need a rest even when every returned frame changed.
              const rest = elapsed >= 100 ? Math.min(idlePeriod, elapsed / 2) : 0
              schedule(Math.max(rest, period - elapsed, holdUntil - now, 0))
            } else if (Number.isFinite(monitorAfter) && monitorAfter > 0)
              schedule(Math.max(0, monitorAfter - performance.now()))

            again = false
          }
        }
      }

      if (key.interactive && hasHandoff()) {
        // The prior mode supplies the initial picture. Let motion replace it while
        // obtaining the new input geometry, which can take longer than many frames.
        lastAttempt = performance.now()
        void calibrate().then(
          (picture) => {
            if (signal.aborted) return

            if (!streamPicture()) setLast({ ...key, picture })
            displayedThisActivation = true
            setReady(true)
            setError("")
          },
          (cause) => {
            if (!signal.aborted) setError(String(cause))
          },
        )
      }

      void next()
    },
    {
      // A viewing-mode transition cancels the old cursor and establishes a fresh input basis.
      equals: (before, after) =>
        before.api === after.api &&
        before.udid === after.udid &&
        before.revision === after.revision &&
        before.interactive === after.interactive,
    },
  )

  return {
    photo,
    measured,
    referenced,
    referenceFor,
    recentReference: () => recentReference?.(),
    recent: () =>
      ready() && last()?.revision === props.revision && performance.now() - measuredAt <= 1000 ? measured() : undefined,
    reveal: (picture: Picture) => reveal?.(picture),
    confirm: () => confirm?.() ?? Promise.reject(new Error("Simulator input is unavailable.")),
    error,
    active,
    staleRevision: () => !!photo() && last()?.revision !== props.revision,
    ready: () => ready() && last()?.revision === props.revision && !!photo(),
    retry: () => refresh?.(),
  }
}
