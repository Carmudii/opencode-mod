import { execFile, spawn } from "node:child_process"
import { rmSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { createInterface } from "node:readline"
import { promisify } from "node:util"
import { IosSimulatorPointer } from "@opencode/schema/ios-simulator-pointer"
import { Schema } from "effect"
import { forgetPointerGeometry, pointerGeometry } from "./ios-simulator-pointer.js"
import { simulatorToolEnvironment } from "./ios-simulator-xcode.js"
import source from "./ios-simulator-native-pointer.m" with { type: "text" }

const exec = promisify(execFile)
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const devices = new Map<string, { cancel: AbortController; ready: Promise<PointerProcess | undefined> }>()
let build: Promise<string> | undefined

function executable() {
  return (build ??= compile().catch((error) => {
    build = undefined
    throw error
  }))
}

async function compile() {
  const env = simulatorToolEnvironment()
  if (!env.DEVELOPER_DIR || !isAbsolute(env.DEVELOPER_DIR)) throw new Error("A full Xcode installation is required")
  const directory = await mkdtemp(join(tmpdir(), "opencode-native-pointer-"))
  const binary = join(directory, "pointer")
  const cleanup = () => rmSync(directory, { recursive: true, force: true })
  process.once("exit", cleanup)
  try {
    const file = join(directory, "pointer.m")
    await writeFile(file, source, { mode: 0o600 })
    await exec(
      "/usr/bin/xcrun",
      [
        "--sdk",
        "macosx",
        "clang",
        "-fobjc-arc",
        "-O2",
        "-framework",
        "AppKit",
        "-framework",
        "Foundation",
        "-o",
        binary,
        file,
      ],
      { env, timeout: 30000 },
    )
    await exec(binary, ["--probe"], { env, timeout: 5000 })
    return binary
  } catch (error) {
    process.off("exit", cleanup)
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

export function nativeTouchSupported(udid: string, reply: string) {
  const prefix = `${udid} com.apple.CoreSimulator.SimRuntime.iOS-`
  if (!reply.startsWith(prefix)) throw new Error("Native simulator pointer could not attach to the requested device")

  // On iOS 27.2 legacy HID can acknowledge both phases without delivering a UIKit tap.
  // Choose XCTest before contact. Never retry a press on the basis of unchanged pixels.
  return !/^27-2(?:-|$)/.test(reply.slice(prefix.length))
}

class PointerProcess {
  readonly child
  readonly replies
  readonly ready
  readonly closed
  touch = false
  stopping = false
  pending = 0
  tail = Promise.resolve()
  timer?: ReturnType<typeof setTimeout>

  constructor(
    readonly udid: string,
    binary: string,
  ) {
    const child = spawn(binary, [udid], { env: simulatorToolEnvironment(), stdio: ["pipe", "pipe", "ignore"] })
    this.child = child
    this.replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    this.closed = new Promise<void>((resolve) =>
      child.once("close", () => {
        clearTimeout(this.timer)
        this.stopping = true
        resolve()
      }),
    )
    child.on("error", () => this.stop())
    child.stdin.on("error", () => this.stop())
    this.ready = this.read(8000)
      .then((reply) => {
        this.touch = nativeTouchSupported(udid, reply)
        this.idle()
      })
      .catch((error) => {
        this.stop()
        throw error
      })
  }

  async read(timeout: number) {
    const deadline = setTimeout(() => this.stop(), timeout)
    try {
      const line = await this.replies.next()
      if (line.done) throw new Error("Native simulator pointer closed")
      return line.value
    } finally {
      clearTimeout(deadline)
    }
  }

  idle() {
    clearTimeout(this.timer)
    if (!this.pending && !this.stopping) this.timer = setTimeout(() => this.stop(), 30000).unref()
  }

  stop() {
    if (!this.stopping) {
      this.stopping = true
      clearTimeout(this.timer)
      // EOF releases an outstanding contact in the helper, including on host exit.
      this.child.stdin.end()
      this.timer = setTimeout(() => this.child.kill("SIGKILL"), 2500).unref()
    }
    return this.closed
  }

  async exchange(packet: object, timeout = 3000): Promise<IosSimulatorPointer.Output> {
    if (this.stopping) throw new Error("Native simulator pointer is stopping")
    this.child.stdin.write(JSON.stringify(packet) + "\n")
    const reply = await this.read(timeout)
    if (reply === "accepted" || reply === "rejected" || reply === "unavailable") return { status: reply }
    this.stop()
    throw new Error("Unexpected native simulator pointer response")
  }

  private enqueue<T>(operation: () => Promise<T>) {
    this.pending++
    clearTimeout(this.timer)
    const result = this.tail.then(operation).finally(() => {
      this.pending--
      this.idle()
    })
    this.tail = result.then(
      () => {},
      () => {},
    )
    return result
  }

  async key(key: string, signal: AbortSignal) {
    if (this.pending >= 16) throw new Error("Simulator input queue is full")
    return this.enqueue(async () => {
      signal.throwIfAborted()
      // The guest keyboard can take time to start. No key is dispatched during preparation.
      const ready = await this.exchange({ phase: "prepareKey", key }, 6000)
      signal.throwIfAborted()
      if (ready.status === "rejected") throw new Error("Release the simulator contact before sending a key")
      if (ready.status === "unavailable") return false
      const reply = await this.exchange({ phase: "key", key })
      signal.throwIfAborted()
      if (reply.status === "rejected") throw new Error("Release the simulator contact before sending a key")
      return reply.status === "accepted"
    })
  }

  async call(op: IosSimulatorPointer.Input, signal: AbortSignal): Promise<IosSimulatorPointer.Output> {
    if (this.pending >= 16) return { status: "rejected" }
    return this.enqueue(async (): Promise<IosSimulatorPointer.Output> => {
      const cancel = { phase: "cancel", gesture: op.gesture }
      const geometry = pointerGeometry(this.udid, op.geometry, op.width, op.height)
      if (signal.aborted || (op.phase !== "cancel" && !geometry)) {
        if (op.phase !== "down" && op.phase !== "scrollBegin") await this.exchange(cancel)
        signal.throwIfAborted()
        return { status: "rejected" }
      }
      // The onset acknowledges four ordered HID writes, each with its own 1s native deadline.
      const reply = await this.exchange(
        { ...op, orientation: geometry?.orientation },
        op.phase === "scrollBegin" ? 5000 : undefined,
      )
      if (signal.aborted) {
        // An aborted write may have reached UIKit. Release this gesture before the next queued write.
        if (op.phase !== "up" && op.phase !== "cancel" && reply.status === "accepted") await this.exchange(cancel)
        signal.throwIfAborted()
      }
      return reply
    })
  }
}

async function connection(udid: string, signal: AbortSignal, open = true) {
  if (process.platform !== "darwin" || !uuid.test(udid)) return
  let entry = devices.get(udid)
  if (!entry) {
    if (!open || devices.size >= 4) return
    const cancel = new AbortController()
    const forget = () => {
      if (devices.get(udid)?.cancel === cancel) devices.delete(udid)
    }
    // Register this generation before the first await. Invalidation during a cold build
    // must fence queued input just as it does input on an already-open HID channel.
    const ready = abortable(executable(), cancel.signal)
      .then(async (binary) => {
        cancel.signal.throwIfAborted()
        const worker = new PointerProcess(udid, binary)
        cancel.signal.addEventListener(
          "abort",
          () => {
            void worker.stop()
          },
          { once: true },
        )
        void worker.closed.then(forget)
        try {
          await worker.ready
          return worker
        } catch {
          await worker.stop()
        }
      })
      .catch(() => {
        forget()
        return undefined
      })
    entry = { cancel, ready }
    devices.set(udid, entry)
  }
  // A cancelled continuation still releases its own retained contact in the worker's FIFO.
  const worker = open ? await abortable(entry.ready, signal) : await entry.ready
  entry.cancel.signal.throwIfAborted()
  if (!worker?.stopping) return worker
}

export async function nativePointerAvailable(udid?: string, signal = new AbortController().signal) {
  signal.throwIfAborted()
  if (process.platform !== "darwin") return false
  try {
    if (udid !== undefined) return (await connection(udid.toUpperCase(), signal))?.touch ?? false
    await abortable(executable(), signal)
    return true
  } catch {
    signal.throwIfAborted()
    return false
  }
}

export async function nativePointer(
  input: IosSimulatorPointer.Input,
  signal: AbortSignal,
): Promise<IosSimulatorPointer.Output> {
  signal.throwIfAborted()
  const op = Schema.decodeUnknownSync(IosSimulatorPointer.Input)(input)
  const udid = op.udid.toUpperCase()
  if (op.x >= op.width || op.y >= op.height) return { status: "rejected" }
  const begin = op.phase === "down" || op.phase === "scrollBegin"
  if (op.phase === "scrollBegin") {
    const { scrollX, scrollY } = op
    if (scrollX === undefined || scrollY === undefined || scrollX >= op.width || scrollY >= op.height)
      return { status: "rejected" }
    if (
      !(scrollX === op.x && Math.abs(scrollY - op.y) === 17) &&
      !(scrollY === op.y && Math.abs(scrollX - op.x) === 17)
    )
      return { status: "rejected" }
  }
  if (begin && (op.sequence !== 0 || !pointerGeometry(udid, op.geometry, op.width, op.height))) {
    return { status: "rejected" }
  }
  const worker = await connection(udid, signal, begin)
  if (!worker?.touch) return { status: begin ? "unavailable" : "rejected" }
  return worker.call(op, signal)
}

export async function invalidateNativePointer(udid: string) {
  forgetPointerGeometry(udid)
  const entry = devices.get(udid.toUpperCase())
  if (!entry) return
  entry.cancel.abort()
  const worker = await entry.ready
  await worker?.stop()
}

/** False means no key DOWN was sent; a transport failure after dispatch is thrown. */
export async function nativeHardwareKey(udid: string, key: string, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted()
  if (!uuid.test(udid)) throw new Error("Select a simulator by its UDID")
  const worker = await connection(udid.toUpperCase(), signal)
  if (!worker) return false
  return worker.key(key, signal)
}
