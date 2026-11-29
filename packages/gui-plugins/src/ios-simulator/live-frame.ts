import { createSignal, onCleanup } from "solid-js"
import { createKeyed, usePanel, type ServerRef } from "@opencode/plugin/gui"
import { capture } from "./api"

type Api = ServerRef["client"]["experimental"]["iosSimulator"]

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
}

/** Official stills are full size. sim-video rounds each 40% encoder axis independently. */
export function matchesCalibratedSize(display: Picture, calibrated: Picture) {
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

export function liveFrame(props: FrameProps) {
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

  let sample: { picture: Picture; received: number } | undefined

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

  let measuredAt = -Infinity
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
      let calibratedOnly = false
      let displayedThisActivation = false
      let lastAttempt = -Infinity
      let pending: ReturnType<typeof Promise.withResolvers<Picture>> | undefined
      let holdUntil = 0
      reveal = (picture) => {
        sample = undefined
        holdUntil = performance.now() + idlePeriod
        setLast({ ...key, picture })

        if (!running) schedule(idlePeriod)
      }

      confirm = () => {
        pending ??= Promise.withResolvers<Picture>()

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
        sample = undefined
        controller.abort()
        clearTimeout(timer)
        pending?.reject(new DOMException("Simulator selection changed", "AbortError"))
        reveal = undefined
        confirm = undefined
        setMeasured(undefined)
        refresh = undefined
        setReady(false)
      })
      setError("")

      async function read(mode: "passive" | "calibrated"): Promise<Picture> {
        if (!legacy) {
          try {
            const frame = await key.api.frame({ udid: key.udid, mode }, { signal })
            signal.throwIfAborted()

            if (!frame.image.startsWith("data:image/jpeg;base64,") || !(frame.pixelWidth > 0 && frame.pixelHeight > 0))
              throw new Error("Invalid simulator frame")
            const w = frame.logicalWidth
            const h = frame.logicalHeight

            // Some older servers ignore mode and include geometry on every response.
            // Use explicit calibrated requests there; passive replies never authorize input.
            if (mode === "passive" && (w !== undefined || h !== undefined)) calibratedOnly = true

            const measured =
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
              ...(mode === "passive" && { reference: frame.reference }),
              ...(measured && { width: w, height: h }),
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
          interactive && (pending || calibratedOnly || (!measured() && started - lastAttempt >= idlePeriod))
            ? "calibrated"
            : "passive"

        if (mode === "calibrated") lastAttempt = started

        try {
          const picture = await read(mode)

          if (signal.aborted) return
          const display = photo()

          const separate =
            mode === "calibrated" &&
            displayedThisActivation &&
            display?.live &&
            last()?.revision === key.revision &&
            !calibratedOnly &&
            !legacy

          if (!picture.live || mode === "calibrated") {
            measuredAt = performance.now()
            setMeasured(
              picture.width && picture.height && (!separate || compatible(sample?.picture ?? display, picture))
                ? picture
                : undefined,
            )

            if (pending) {
              pending.resolve(picture)
              pending = undefined
            }
          } else {
            const basis = measured()

            if (performance.now() >= holdUntil) {
              const received =
                sample && sample.picture.capturedAt === picture.capturedAt ? sample.received : performance.now()

              sample = { picture, received }
            }

            if (basis && !compatible(picture, basis)) {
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
              previous.width !== picture.width ||
              previous.height !== picture.height ||
              previous.aspect !== picture.aspect ||
              previous.imageWidth !== picture.imageWidth ||
              last()?.revision !== key.revision)
          )
            setLast({ ...key, picture })
          displayedThisActivation = true
          setReady(true)
          setError("")
          failures = 0
        } catch (cause) {
          if (signal.aborted) return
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
            else if (again || !legacy) {
              const now = performance.now()
              const elapsed = now - started
              const ceiling = now < fastUntil ? 90 : idlePeriod
              const period = again ? motionPeriod : Math.min(ceiling, motionPeriod * 2 ** Math.max(0, unchanged - 2))
              // Slow simctl captures need a rest even when every returned frame changed.
              const rest = elapsed >= 100 ? Math.min(idlePeriod, elapsed / 2) : 0
              schedule(Math.max(rest, period - elapsed, holdUntil - now, 0))
            }

            again = false
          }
        }
      }

      void next()
    },
    {
      // Enabling gestures can reuse an in-flight passive JPEG. Entering passive mode
      // cancels any legacy AX work unless this device already has a working JPEG feed.
      equals: (before, after) =>
        before.api === after.api &&
        before.udid === after.udid &&
        before.revision === after.revision &&
        (after.interactive || photo()?.live === true),
    },
  )

  return {
    photo,
    measured,
    referenced,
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
