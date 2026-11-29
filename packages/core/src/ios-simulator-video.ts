import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { constants } from "node:fs"
import { access } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { upright, videoGrid, type VideoGrid } from "./ios-simulator-video-orientation.js"

export type SimulatorFrame = {
  reference?: { pixelWidth: number; pixelHeight: number; capturedAt: string }
  image: string
  pixelWidth: number
  pixelHeight: number
  logicalWidth?: number
  logicalHeight?: number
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
const maxPacket = 2 * 1024 * 1024
const soi = Buffer.from([255, 216]),
  eoi = Buffer.from([255, 217])

// The vendor encoder emits concatenated JPEGs. Keep at most one partial frame and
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

type Anchor = { grid: VideoGrid; at: number; reference: NonNullable<SimulatorFrame["reference"]> }

class Reader {
  readonly controller = new AbortController()
  readonly child: ChildProcessWithoutNullStreams
  private idle?: ReturnType<typeof setTimeout>
  private latest?: Packet
  private anchor?: Anchor
  private verified?: { anchor: Anchor; bytes: Buffer; frame: SimulatorFrame }
  private recovering?: Promise<SimulatorFrame>
  private refreshing?: Promise<SimulatorFrame>
  private refreshStarted = 0
  private watchers = 0
  private readonly born = performance.now()
  private failedAt?: number

  constructor(
    readonly udid: string,
    executable: string,
  ) {
    this.child = spawn(
      executable,
      [
        "stream",
        "--set",
        join(homedir(), "Library/Developer/CoreSimulator/Devices"),
        "--udid",
        udid,
        "--fps",
        "30",
        "--scale",
        "0.4",
        "--encoding",
        "mjpeg",
        "-",
      ],
      { stdio: "pipe" },
    )
    const packets = new VideoPackets()
    this.child.stdout.on("data", (chunk: Buffer) => {
      if (this.failedAt !== undefined) return
      try {
        packets.push(chunk, (bytes) => {
          this.latest = { bytes, at: performance.now(), wallTime: Date.now() }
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
        if (this.failedAt === undefined && reference) {
          const grid = await videoGrid(Buffer.from(still.image.slice(still.image.indexOf(",") + 1), "base64")).catch(
            () => undefined,
          )
          this.controller.signal.throwIfAborted()
          if (grid && grid.width === reference.pixelWidth && grid.height === reference.pixelHeight)
            this.anchor = { grid, at: performance.now(), reference }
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

  async read(getStill: GetStill, signal: AbortSignal) {
    signal.throwIfAborted()
    this.watchers++
    clearTimeout(this.idle)
    let rejectAbort: ((cause: unknown) => void) | undefined
    const canceled = new Promise<never>((_, reject) => {
      rejectAbort = reject
    })
    const abort = () => rejectAbort?.(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    const capture = async (): Promise<SimulatorFrame | undefined> => {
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
}

export function invalidateSimulatorVideo(udid: string) {
  readers.get(udid.toUpperCase())?.stop()
}

export async function passiveVideo(udid: string, getStill: GetStill, signal: AbortSignal) {
  let reader = readers.get(udid)
  if (!reader && readers.size < 4) {
    const file =
      process.env.OPENCODE_IOS_SIM_VIDEO ?? join(homedir(), ".local/share/opencode/ios-simulator/idb/sim-video")
    if (!isAbsolute(file)) return
    try {
      await access(file, constants.X_OK)
    } catch {
      return
    }
    signal.throwIfAborted()
    reader = readers.get(udid)
    if (!reader && readers.size < 4) {
      try {
        reader = new Reader(udid, file)
      } catch {
        return
      }
      readers.set(udid, reader)
    }
  }
  return reader?.read(getStill, signal)
}
