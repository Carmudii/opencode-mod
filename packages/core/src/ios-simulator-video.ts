import { randomUUID } from "node:crypto"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { constants } from "node:fs"
import { access } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { nativeVideoCommand } from "./ios-simulator-video-build.js"
import { upright, videoGrid, type VideoGrid } from "./ios-simulator-video-orientation.js"

export type SimulatorFrame = {
  reference?: { pixelWidth: number; pixelHeight: number; capturedAt: string }
  image: string
  pixelWidth: number
  pixelHeight: number
  logicalWidth?: number
  logicalHeight?: number
  pointerGeometry?: string
  capturedAt: string
}
export function measuredReference(frame: SimulatorFrame) {
  const age = Date.now() - Date.parse(frame.capturedAt)
  if (!(age >= 0 && age <= 4000 && frame.logicalWidth && frame.logicalHeight)) return
  const { pixelWidth, pixelHeight, capturedAt } = frame
  return { pixelWidth, pixelHeight, capturedAt }
}
type GetStill = (signal: AbortSignal) => Promise<SimulatorFrame>
type Packet = { bytes: Buffer; at: number; wallTime: number; grid?: Promise<VideoGrid> }
const readers = new Map<string, Reader>()
const starting = new Set<{ udid: string; controller: AbortController }>()
const maxPacket = 2 * 1024 * 1024
const soi = Buffer.from([255, 216]),
  eoi = Buffer.from([255, 217])

// The sender emits concatenated JPEGs. Keep at most one partial frame and
// hand off complete frames immediately, even when several arrive in one pipe read.
export class VideoPackets {
  private pending: Buffer = Buffer.alloc(0)
  push(chunk: Buffer, emit: (jpeg: Buffer) => void) {
    let data = Buffer.concat([this.pending, chunk])
    while (data.length) {
      const start = data.indexOf(soi)
      if (start < 0) {
        data = data.subarray(data[data.length - 1] === 255 ? -1 : data.length)
        break
      }
      data = data.subarray(start)
      const end = data.indexOf(eoi, 2)
      if (end < 0) break
      if (end + 2 > maxPacket) throw new Error("Oversized simulator video frame")
      emit(data.subarray(0, end + 2))
      data = data.subarray(end + 2)
    }
    if (data.length > maxPacket) throw new Error("Incomplete simulator video frame")
    this.pending = data
  }
}

type Anchor = { grid: VideoGrid; at: number; geometry?: string; reference: NonNullable<SimulatorFrame["reference"]> }

type LiveResult =
  | { kind: "idle"; cursor: string }
  | ({ kind: "frame"; cursor: string } & Pick<
      SimulatorFrame,
      "image" | "pixelWidth" | "pixelHeight" | "capturedAt" | "reference"
    >)

export type LiveFrameMode = "strict" | "watch" | "responsive"
type LiveChannel = {
  published?: { image: string; cursor: string; confirmed: boolean }
  capture?: Promise<SimulatorFrame | undefined>
}
type DisplayBasis = { width: number; height: number; geometry?: string; measured: number }

class Reader {
  readonly controller = new AbortController()
  private idle?: ReturnType<typeof setTimeout>
  private latest?: Packet
  private anchor?: Anchor
  private verified?: { anchor: Anchor; bytes: Buffer; frame: SimulatorFrame }
  private recovering?: Promise<SimulatorFrame>
  private refreshing?: Promise<SimulatorFrame>
  private refreshStarted = 0
  private watchers = 0
  private liveWatchers = 0
  private generation = 0
  private readonly waiting = new Set<() => void>()
  private readonly strictChannel: LiveChannel = {}
  private readonly displayChannel: LiveChannel = {}
  private readonly responsiveChannel: LiveChannel = {}
  private lastMismatchRefresh = -Infinity
  private displayBasis?: DisplayBasis
  private displayPacket?: { bytes: Buffer; image: string; width: number; height: number }
  private readonly born = performance.now()
  private failedAt?: number

  constructor(
    readonly udid: string,
    readonly child: ChildProcessWithoutNullStreams,
  ) {
    const packets = new VideoPackets()
    this.child.stdout.on("data", (chunk: Buffer) => {
      if (this.failedAt !== undefined) return
      try {
        packets.push(chunk, (bytes) => {
          const changed = this.liveWatchers && !this.latest?.bytes.equals(bytes)
          this.latest = { bytes, at: performance.now(), wallTime: Date.now() }
          if (changed) this.notifyChange()
        })
      } catch {
        this.fail()
      }
    })
    this.child.stderr.resume()
    this.child.on("error", () => this.fail())
    this.child.on("close", () => this.fail())
    this.scheduleIdle()
  }

  private fail() {
    this.failedAt ??= performance.now()
    this.latest = undefined
    this.child.kill("SIGKILL")
    this.notifyChange()
  }

  stop() {
    if (readers.get(this.udid) === this) readers.delete(this.udid)
    clearTimeout(this.idle)
    this.controller.abort()
    this.fail()
  }

  private scheduleIdle() {
    clearTimeout(this.idle)
    this.idle = setTimeout(() => this.stop(), 4500)
    this.idle.unref()
  }

  private refresh(getStill: GetStill) {
    if (this.refreshing) return this.refreshing
    this.refreshStarted = performance.now()
    this.refreshing = getStill(this.controller.signal)
      .then(async (still) => {
        this.controller.signal.throwIfAborted()
        this.anchor = undefined
        const reference = measuredReference(still)
        // A same-aspect rotation cannot be detected from JPEG dimensions. Renew the
        // display-only lease only on a fresh integrated-display orientation measurement.
        if (this.displayBasis) {
          const basis = this.displayBasis
          if (
            !reference ||
            Date.now() - basis.measured > 4000 ||
            Math.abs(reference.pixelWidth * 0.4 - basis.width) > 2 ||
            Math.abs(reference.pixelHeight * 0.4 - basis.height) > 2 ||
            still.pointerGeometry !== basis.geometry
          ) {
            this.displayBasis = undefined
            this.notifyChange()
          } else if (still.pointerGeometry) {
            basis.measured = Date.parse(still.capturedAt)
          }
        }

        if (this.failedAt === undefined && reference) {
          const grid = await videoGrid(Buffer.from(still.image.slice(still.image.indexOf(",") + 1), "base64")).catch(
            () => undefined,
          )
          this.controller.signal.throwIfAborted()
          if (grid && grid.width === reference.pixelWidth && grid.height === reference.pixelHeight)
            this.anchor = { grid, at: performance.now(), reference, geometry: still.pointerGeometry }
        }
        return still
      })
      .catch((cause) => {
        this.anchor = undefined
        this.fail()
        throw cause
      })
      .finally(() => {
        this.refreshing = undefined
      })
    return this.refreshing
  }

  private current(anchor: Anchor) {
    const age = Date.now() - Date.parse(anchor.reference.capturedAt)
    return (
      this.anchor === anchor &&
      this.failedAt === undefined &&
      age >= 0 &&
      age <= 4000 &&
      performance.now() - anchor.at <= 4000
    )
  }

  private async confirmed(packet: Packet, anchor: Anchor) {
    this.controller.signal.throwIfAborted()
    if (!this.current(anchor) || performance.now() - packet.at > 200) return
    const capturedAt = new Date(packet.wallTime).toISOString()
    // A stationary display emits fresh, byte-identical JPEGs at native cadence.
    // Reuse only the pixels proved against this exact calibration, never its packet time.
    const previous = this.verified
    if (previous?.anchor === anchor && previous.bytes.equals(packet.bytes)) return { ...previous.frame, capturedAt }
    const grid = await (packet.grid ??= videoGrid(packet.bytes)).catch(() => {
      this.fail()
      return undefined
    })
    this.controller.signal.throwIfAborted()
    if (!grid || !this.current(anchor) || performance.now() - packet.at > 200 || !upright(anchor.grid, grid)) return
    const frame = {
      image: "data:image/jpeg;base64," + packet.bytes.toString("base64"),
      reference: anchor.reference,
      pixelWidth: grid.width,
      pixelHeight: grid.height,
      capturedAt,
    }
    this.displayBasis = {
      width: grid.width,
      height: grid.height,
      measured: Date.parse(anchor.reference.capturedAt),
      geometry: anchor.geometry,
    }
    this.verified = { anchor, bytes: packet.bytes, frame }
    return frame
  }

  private recover(getStill: GetStill, rejected: Packet, anchor: Anchor) {
    if (this.recovering) return this.recovering
    const still = this.refresh(getStill)
    const done = new AbortController()
    const signal = AbortSignal.any([done.signal, this.controller.signal])
    const retry = async () => {
      let seen = rejected
      // One retry loop per device, capped at sender cadence and the original anchor TTL.
      while (this.current(anchor)) {
        const packet = this.latest
        if (packet && packet !== seen && performance.now() - packet.at <= 200) {
          seen = packet
          const frame = await this.confirmed(packet, anchor)
          if (frame) return frame
        }
        await delay(34, undefined, { signal })
      }
      return still
    }
    this.recovering = Promise.race([still, retry()]).finally(() => {
      done.abort()
      this.recovering = undefined
    })
    return this.recovering
  }

  private async capture(getStill: GetStill): Promise<SimulatorFrame | undefined> {
    if (this.failedAt !== undefined) {
      // Reprobe a failed optional helper only after a cooldown.
      if (performance.now() - this.failedAt > 5000) this.stop()
      return
    }
    const packet = this.latest
    if (performance.now() - (packet?.at ?? this.born) > 3000) {
      this.fail()
      return
    }
    if (!packet || performance.now() - packet.at > 200 || !this.anchor || performance.now() - this.anchor.at > 4000)
      return this.refresh(getStill)
    if (performance.now() - this.refreshStarted > 1800)
      void this.refresh(getStill).catch(() => {
        this.anchor = undefined
      })
    const anchor = this.anchor
    const frame = await this.confirmed(packet, anchor)
    if (frame || this.failedAt !== undefined) return frame
    if (!this.current(anchor)) return this.refresh(getStill)
    return this.recover(getStill, packet, anchor)
  }

  private async acquireDisplay(getStill: GetStill) {
    const frame = await this.capture(getStill)
    const anchor = this.anchor
    const packet = this.latest
    if (frame?.logicalWidth && anchor?.reference.capturedAt === frame.capturedAt && packet) {
      // The still may finish after the sender has already delivered the right
      // picture. Use those native pixels when they pass this exact measurement.
      return (await this.confirmed(packet, anchor)) ?? frame
    }
    return frame
  }

  // This path has no input authority. Only a visually confirmed native frame seeds
  // its dimensions; a changed aspect, invalidation or expired orientation lease
  // returns to strict acquisition. Ordinary repaints do not require image matching.
  private async display(getStill: GetStill, responsive: boolean): Promise<SimulatorFrame | undefined> {
    const packet = this.latest
    const basis = this.displayBasis
    if (
      packet &&
      basis &&
      this.failedAt === undefined &&
      performance.now() - packet.at <= 200 &&
      Date.now() >= basis.measured &&
      Date.now() - basis.measured < 4000
    ) {
      if (performance.now() - this.refreshStarted > 1800) void this.refresh(getStill).catch(() => {})
      if (responsive && this.anchor && this.current(this.anchor)) {
        const trusted = await this.confirmed(packet, this.anchor)
        if (trusted) return trusted
        if (this.failedAt !== undefined) return
        if (performance.now() - this.lastMismatchRefresh > 500) {
          this.lastMismatchRefresh = performance.now()
          // The authoritative still restores input proof. Rendering the new pixels
          // never waits for that recapture, even while strict observers also wait.
          void this.refresh(getStill).then(
            () => this.notifyChange(),
            () => {},
          )
        }
      }
      const previous = this.displayPacket
      let image =
        previous?.width === basis.width && previous.height === basis.height && previous.bytes.equals(packet.bytes)
          ? previous.image
          : undefined
      if (!image) {
        // Read just the JPEG header. The packet parser already caps compressed bytes.
        const meta = await new Bun.Image(packet.bytes).metadata()
        this.controller.signal.throwIfAborted()
        if (meta.format !== "jpeg" || meta.width !== basis.width || meta.height !== basis.height) {
          this.displayBasis = undefined
          return this.acquireDisplay(getStill)
        }
        image = "data:image/jpeg;base64," + packet.bytes.toString("base64")
        this.displayPacket = { bytes: packet.bytes, image, width: meta.width, height: meta.height }
      }
      if (this.displayBasis === basis && performance.now() - packet.at <= 200 && Date.now() - basis.measured < 4000)
        return {
          image,
          pixelWidth: basis.width,
          pixelHeight: basis.height,
          capturedAt: new Date(packet.wallTime).toISOString(),
        }
    }
    return this.acquireDisplay(getStill)
  }

  private async watch<T>(signal: AbortSignal, capture: () => Promise<T>) {
    signal.throwIfAborted()
    this.watchers++
    clearTimeout(this.idle)
    let rejectAbort: ((cause: unknown) => void) | undefined
    const canceled = new Promise<never>((_, reject) => {
      rejectAbort = reject
    })
    const abort = () => rejectAbort?.(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    try {
      return await Promise.race([capture(), canceled])
    } finally {
      signal.removeEventListener("abort", abort)
      if (--this.watchers === 0 && readers.get(this.udid) === this) {
        if (signal.aborted) this.stop()
        else this.scheduleIdle()
      }
    }
  }
  read(getStill: GetStill, signal: AbortSignal) {
    return this.watch(signal, () => this.capture(getStill))
  }

  private notifyChange() {
    this.generation++
    for (const wake of this.waiting) wake()
  }

  private waitForChange(signal: AbortSignal, ms: number) {
    signal.throwIfAborted()
    return new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer)
        this.waiting.delete(wake)
        signal.removeEventListener("abort", wake)
        resolve()
      }
      const timer = setTimeout(wake, ms)
      this.waiting.add(wake)
      signal.addEventListener("abort", wake, { once: true })
    })
  }

  async live(
    getStill: GetStill,
    after: string | undefined,
    signal: AbortSignal,
    mode: LiveFrameMode,
  ): Promise<LiveResult> {
    if (this.liveWatchers >= 32) throw new Error("Too many live frame requests for this simulator")
    const stop = AbortSignal.any([signal, this.controller.signal])
    const deadline = performance.now() + 1500
    let timer: ReturnType<typeof setTimeout> | undefined
    const channel =
      mode === "watch" ? this.displayChannel : mode === "responsive" ? this.responsiveChannel : this.strictChannel
    const following = after !== undefined && after === channel.published?.cursor
    const heartbeat = following
      ? new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 1500)
        })
      : undefined
    this.liveWatchers++
    try {
      return await this.watch(stop, async () => {
        while (true) {
          stop.throwIfAborted()
          const generation = this.generation
          // All live observers of a device verify the same packet or share its authoritative still.
          const capture = (channel.capture ??= (
            mode === "strict" ? this.capture(getStill) : this.display(getStill, mode === "responsive")
          ).finally(() => {
            channel.capture = undefined
          }))
          const frame = await (heartbeat ? Promise.race([capture, heartbeat]) : capture)
          stop.throwIfAborted()
          if (frame === null && after !== undefined) return { kind: "idle" as const, cursor: after }
          if (!frame) throw new Error("Native simulator video is unavailable")
          const previous = channel.published
          const reference =
            mode === "watch"
              ? undefined
              : (frame.reference ?? (mode === "strict" ? measuredReference(frame) : undefined))
          const confirmed = mode === "responsive" && !!reference
          const cursor =
            previous?.image === frame.image && previous.confirmed === confirmed ? previous.cursor : randomUUID()
          channel.published = { image: frame.image, cursor, confirmed }
          if (after !== cursor) {
            const { image, pixelWidth, pixelHeight, capturedAt } = frame
            return {
              kind: "frame" as const,
              cursor,
              image,
              pixelWidth,
              pixelHeight,
              capturedAt,
              ...(reference && { reference }),
            }
          }
          const remaining = deadline - performance.now()
          if (remaining <= 0) return { kind: "idle" as const, cursor }
          if (generation === this.generation) await this.waitForChange(stop, remaining)
          stop.throwIfAborted()
          if (performance.now() >= deadline) return { kind: "idle" as const, cursor }
        }
      })
    } finally {
      clearTimeout(timer)
      this.liveWatchers--
    }
  }
}

export function invalidateSimulatorVideo(udid: string) {
  const key = udid.toUpperCase()
  for (const start of starting) if (start.udid === key) start.controller.abort()
  readers.get(key)?.stop()
}

async function videoCommand(udid: string, signal: AbortSignal) {
  const file = process.env.OPENCODE_IOS_SIM_VIDEO
  if (file === undefined) return nativeVideoCommand(udid, signal)
  if (!isAbsolute(file)) return
  try {
    await access(file, constants.X_OK)
  } catch {
    return
  }
  const set = join(homedir(), "Library/Developer/CoreSimulator/Devices")
  return {
    file,
    args: ["stream", "--set", set, "--udid", udid, "--fps", "30", "--scale", "0.4", "--encoding", "mjpeg", "-"],
    env: process.env,
  }
}

async function findReader(udid: string, signal: AbortSignal) {
  const active = readers.get(udid)
  if (active || readers.size >= 4) return active
  const start = { udid, controller: new AbortController() }
  starting.add(start)
  try {
    const stop = AbortSignal.any([signal, start.controller.signal])
    const command = await videoCommand(udid, stop)
    stop.throwIfAborted()
    const existing = readers.get(udid)
    if (existing || !command || readers.size >= 4) return existing
    try {
      const reader = new Reader(udid, spawn(command.file, command.args, { stdio: "pipe", env: command.env }))
      readers.set(udid, reader)
      return reader
    } catch {
      return
    }
  } finally {
    starting.delete(start)
  }
}

export async function passiveVideo(udid: string, getStill: GetStill, signal: AbortSignal) {
  return (await findReader(udid, signal))?.read(getStill, signal)
}
export async function liveVideo(
  udid: string,
  getStill: GetStill,
  after: string | undefined,
  signal: AbortSignal,
  mode: LiveFrameMode = "strict",
) {
  const reader = await findReader(udid, signal)
  if (!reader) throw new Error("Native simulator video is unavailable")
  return reader.live(getStill, after, signal, mode)
}
