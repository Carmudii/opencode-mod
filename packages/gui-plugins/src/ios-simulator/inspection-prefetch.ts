import { onCleanup } from "solid-js"
import { createKeyed, type MountedSession, type ServerRef } from "@opencode/plugin/gui"
import { capture, sameTargetGeometry } from "./api"
import type { DisplayFrame } from "./controls"
import { corresponding } from "./gesture-frame"
import type { Capture } from "./resume"

export type InspectionScope = {
  api: ServerRef["client"]["experimental"]["iosSimulator"]
  session: MountedSession
  udid: string
  scene: number
  revision: number
}

export type PairedInspection = InspectionScope & { capture: Capture; displayed: DisplayFrame; started: number }

type Visible = InspectionScope & { displayed: DisplayFrame; afterScroll?: boolean }

const freshFor = 5000

async function decode(image: string) {
  const bitmap = new Image()
  bitmap.src = image
  await bitmap.decode()
  const imageWidth = bitmap.naturalWidth
  const imageHeight = bitmap.naturalHeight

  return { bitmap, image, imageWidth, imageHeight, aspect: imageWidth / imageHeight, live: false }
}

async function head(key: InspectionScope, signal: AbortSignal) {
  const frame = await key.api.liveFrame({ udid: key.udid, visualOnly: true }, { signal, headers: { Priority: "u=1" } })

  if (frame?.kind === "frame") return { image: frame.image, width: frame.pixelWidth, height: frame.pixelHeight }
}

async function read(key: Visible, signal: AbortSignal, foreground: boolean) {
  const started = performance.now()
  const sample = () => capture(key.api, key.udid, signal, "quick", foreground ? "foreground" : undefined)
  const first = await sample()
  let shot = first

  if (signal.aborted || performance.now() - started >= freshFor) return

  if (key.afterScroll) {
    shot = await sample()

    if (
      !sameTargetGeometry(first, shot) ||
      first.image !== shot.image ||
      first.elements.some((before, index) => before.label !== shot.elements[index].label)
    )
      return
  }

  if (signal.aborted || ("udid" in shot && shot.udid !== key.udid) || !shot.elements.length) return
  const [display, paired] = await Promise.all([decode(key.displayed.image), decode(shot.image)])

  if (
    signal.aborted ||
    Math.abs(paired.imageWidth * shot.height - paired.imageHeight * shot.width) > Math.max(shot.width, shot.height)
  )
    return

  // The carousel can occupy very little of the screen. Verify local target pixels
  // after motion without sampling hundreds of overlapping accessibility wrappers.
  const samples = new Map<number, { x: number; y: number }>()

  if (key.afterScroll) {
    for (const row of shot.elements) {
      const x = (row.x + row.width / 2) / shot.width
      const y = (row.y + row.height / 2) / shot.height

      if (row.width <= 0 || row.height <= 0 || x <= 0 || x >= 1 || y <= 0 || y >= 1) continue
      samples.set(Math.floor(x * 8) + 8 * Math.floor(y * 12), { x, y })
    }
  }

  if (
    !(await corresponding(
      display,
      paired,
      [...samples.values()],
      async (f) => (f === display ? display.bitmap : paired.bitmap),
      false,
    )) ||
    signal.aborted
  )
    return

  const observation: PairedInspection = {
    ...key,
    started,
    capture: {
      udid: key.udid,
      scene: key.scene,
      revision: key.revision,
      detail: "quick",
      at: new Date().toISOString(),
      shot,
    },
  }

  if (performance.now() - started < freshFor) return observation
}

type Flight = { promise: Promise<PairedInspection | undefined>; controller: AbortController }

export type InspectionHandoff = { ready?: PairedInspection; flight?: Flight }

// A transferred read retains its original signal. Releasing an Interact panel for any other
// reason aborts the work, including debounce, guest input, changing frames and session switches.
export function prefetchInspection(source: () => Visible | undefined, onMeasured?: (pair: PairedInspection) => void) {
  let take: (() => InspectionHandoff | undefined) | undefined
  createKeyed(
    source,
    (key) => {
      const controller = new AbortController()
      let flight: Flight | undefined
      let ready: PairedInspection | undefined
      let transferred = false

      const timer = setTimeout(() => {
        const promise = read(key, controller.signal, false).catch(() => undefined)
        flight = { promise, controller }
        void promise.then((value) => {
          ready = value
          flight = undefined

          if (value && !controller.signal.aborted) onMeasured?.(value)
        })
      }, 180)

      take = () => {
        if (ready && performance.now() - ready.started < freshFor) return { ready }

        if (flight) {
          transferred = true

          return { flight }
        }
      }

      onCleanup(() => {
        if (!transferred) controller.abort()
        clearTimeout(timer)
        take = undefined
      })
    },
    {
      equals: (a, b) =>
        a.api === b.api &&
        a.session === b.session &&
        a.udid === b.udid &&
        a.scene === b.scene &&
        a.revision === b.revision &&
        a.displayed.image === b.displayed.image,
    },
  )

  return () => take?.()
}

// Motion can outlive the input ACK. Bracket the quick AX+PNG with native pixel heads;
// a moving or mismatched observation defers to the ordinary settled inspection.
export async function finishInspection(
  key: InspectionScope,
  flight: Flight | undefined,
  signal: AbortSignal,
  afterScroll: boolean,
) {
  const adopted = await flight?.promise
  signal.throwIfAborted()
  const before = await head(key, signal)

  if (!before) return

  if (adopted && performance.now() - adopted.started < freshFor && adopted.displayed.image === before.image)
    return { ...adopted, ...key, capture: { ...adopted.capture, scene: key.scene } }
  const measured = await read({ ...key, displayed: before, afterScroll }, signal, true)

  if (!measured || signal.aborted) return
  const after = await head(key, signal)

  if (after?.image === before.image && performance.now() - measured.started < freshFor) return measured
}
