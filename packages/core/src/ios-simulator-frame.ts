import { simulatorToolEnvironment } from "./ios-simulator-xcode.js"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { Effect } from "effect"
import { requireFrameDevice, DeviceSelectionError, SimulatorError } from "./ios-simulator.js"
import { forgetPointerGeometry, recordPointerGeometry } from "./ios-simulator-pointer.js"
import {
  liveVideo,
  measuredReference,
  passiveVideo,
  type LiveFrameMode,
  type SimulatorFrame as Frame,
} from "./ios-simulator-video.js"

export const isFrameDeviceId = (udid: string) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(udid)

const run = promisify(execFile)
type Capture = { controller: AbortController; result: Promise<Frame>; watchers: number }
const active = new Map<string, Capture>()
async function capture(udid: string, signal: AbortSignal): Promise<Frame> {
  await requireFrameDevice(udid, signal)
  const directory = await mkdtemp(join(tmpdir(), "opencode-frame-"))
  try {
    const limit = 16 * 1024 * 1024
    const args = ["simctl", "io", udid]
    const options = { signal, env: simulatorToolEnvironment(), timeout: 10000, killSignal: "SIGKILL" as const }
    const [photo, display] = await Promise.allSettled([
      // Asking simctl to ignore the hardware mask can briefly remove the Dynamic
      // Island from the running framebuffer, including the concurrent MJPEG stream.
      run("/usr/bin/xcrun", [...args, "screenshot", "--type=jpeg", "--mask=black", "-"], {
        ...options,
        cwd: directory,
        encoding: "buffer",
        maxBuffer: limit,
      }),
      run("/usr/bin/xcrun", [...args, "enumerate"], options),
    ])
    signal.throwIfAborted()
    if (photo.status === "rejected") throw photo.reason
    let bytes: Buffer = photo.value.stdout
    if (!bytes.length) {
      // Some Xcode releases treat the documented stdout selector as a filename.
      const path = join(directory, "-")
      const size = (await stat(path)).size
      if (!size || size > limit) throw new Error("Simulator returned an empty or oversized frame")
      bytes = await readFile(path, { signal })
    }
    const { width, height } = await new Bun.Image(bytes).metadata()
    const screens = display.status === "fulfilled" ? display.value.stdout.split(/^\s*Screen ID:/m) : []
    const integrated = screens.filter((screen) => /^\s*Screen Type: Integrated\s*$/m.test(screen))
    const screen = integrated.length === 1 ? integrated[0] : ""
    const pixels = screen?.match(/Pixel Size: \{(\d+),\s*(\d+)\}/)
    const scale = Number(screen?.match(/Preferred UI Scale: ([\d.]+)/)?.[1])
    const fits =
      pixels && ((+pixels[1] === width && +pixels[2] === height) || (+pixels[2] === width && +pixels[1] === height))
    signal.throwIfAborted()
    const geometry = fits && scale > 0 ? { logicalWidth: width / scale, logicalHeight: height / scale } : undefined
    if (!geometry) forgetPointerGeometry(udid)
    const pointerGeometry =
      geometry && recordPointerGeometry(udid, screen, geometry.logicalWidth, geometry.logicalHeight)
    return {
      image: "data:image/jpeg;base64," + bytes.toString("base64"),
      ...geometry,
      ...(pointerGeometry && { pointerGeometry }),
      pixelWidth: width,
      pixelHeight: height,
      capturedAt: new Date().toISOString(),
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function waitForCapture(result: Promise<Frame>, signal: AbortSignal) {
  return new Promise<Frame>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    result.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

export async function sharedFrame(udid: string, signal: AbortSignal, read = capture) {
  signal.throwIfAborted()
  let current = active.get(udid)
  if (current?.controller.signal.aborted) {
    // The old capture retains its slot until both child processes and cleanup finish.
    await waitForCapture(current.result, signal).catch(() => signal.throwIfAborted())
    signal.throwIfAborted()
    current = active.get(udid)
  }
  if (!current) {
    if (active.size >= 4) throw new Error("Too many simultaneous simulator frame captures")
    const controller = new AbortController()
    const result = read(udid, controller.signal).finally(() => active.delete(udid))
    current = { controller, result, watchers: 0 }
    active.set(udid, current)
  }
  const job = current
  if (job.controller.signal.aborted) throw new Error("The previous simulator capture is stopping")
  job.watchers++
  return waitForCapture(job.result, signal).finally(() => {
    if (--job.watchers === 0) job.controller.abort()
  })
}

export const simulatorFrame = Effect.fn(function* (requested: string, mode: "calibrated" | "passive" = "calibrated") {
  const udid = requested.toUpperCase()
  if (!isFrameDeviceId(udid)) return yield* new DeviceSelectionError({ message: "Specify a simulator UDID" })
  return yield* Effect.tryPromise({
    try: async (signal) => {
      if (mode !== "passive") return sharedFrame(udid, signal)
      await requireFrameDevice(udid, signal)
      const read = (cancel: AbortSignal) => sharedFrame(udid, cancel)
      const result = await passiveVideo(udid, read, signal)
      signal.throwIfAborted()
      const frame = result ?? (await read(signal))
      const { image, pixelWidth, pixelHeight, capturedAt } = frame
      const reference = frame.reference ?? measuredReference(frame)
      return { image, pixelWidth, pixelHeight, capturedAt, ...(reference && { reference }) }
    },
    catch: (cause) =>
      cause instanceof DeviceSelectionError
        ? cause
        : new SimulatorError({ message: cause instanceof Error ? cause.message : String(cause) }),
  })
})

export const simulatorLiveFrame = Effect.fn(function* (
  requested: string,
  after?: string,
  mode: LiveFrameMode = "strict",
) {
  const udid = requested.toUpperCase()
  if (!isFrameDeviceId(udid)) return yield* new DeviceSelectionError({ message: "Specify a simulator UDID" })
  return yield* Effect.tryPromise({
    try: async (signal) => {
      await requireFrameDevice(udid, signal)
      return liveVideo(udid, (cancel) => sharedFrame(udid, cancel), after, signal, mode)
    },
    catch: (cause) =>
      cause instanceof DeviceSelectionError
        ? cause
        : new SimulatorError({ message: cause instanceof Error ? cause.message : "Native live frames unavailable" }),
  })
})
