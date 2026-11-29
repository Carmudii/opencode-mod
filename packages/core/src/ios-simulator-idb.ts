import { execFile, spawn } from "node:child_process"
import { constants, rmSync } from "node:fs"
import { access, lstat, mkdtemp, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import type { IosSimulator } from "@opencode/schema/ios-simulator"
import { IosSimulatorPointer } from "@opencode/schema/ios-simulator-pointer"
import { Schema } from "effect"
import { forgetPointerGeometry, pointerGeometry } from "./ios-simulator-pointer.js"
import worker from "./ios-simulator-idb.py" with { type: "text" }

const exec = promisify(execFile)
type Action = typeof IosSimulator.Action.Type
type Call =
  | Action
  | { type: "hierarchy" | "pointerReset" | "pointerReady" }
  | ({ type: "pointer" } & IosSimulatorPointer.Input)
type Connection = { call(op: Call, signal: AbortSignal): Promise<unknown> }
type Startup = {
  controller: AbortController
  ready: Promise<Connection | undefined>
  waiting: number
  settled: boolean
}
const connections = new Map<string, Startup>()
const pointerDrivers = new WeakMap<Connection, Promise<boolean>>()
const uuid = /^[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}$/

async function executables() {
  const root = join(homedir(), ".local/share/opencode/ios-simulator/idb")
  const path = (process.env.PATH ?? "").split(":").filter(isAbsolute).join(":")
  const paths =
    process.env.OPENCODE_IOS_IDB || process.env.OPENCODE_IOS_IDB_COMPANION
      ? [[process.env.OPENCODE_IOS_IDB, process.env.OPENCODE_IOS_IDB_COMPANION]]
      : [
          [join(root, "venv/bin/idb"), join(root, "idb_companion")],
          [Bun.which("idb", { PATH: path }), Bun.which("idb_companion", { PATH: path })],
        ]
  for (const [cli, binary] of paths) {
    if (!cli || !binary || !isAbsolute(cli) || !isAbsolute(binary)) continue
    try {
      const python = join(dirname(await realpath(cli)), "python")
      await Promise.all([access(python, constants.X_OK), access(binary, constants.X_OK)])
      return { python, binary }
    } catch {}
  }
}

async function start(udid: string, signal: AbortSignal, forget: () => void): Promise<Connection | undefined> {
  const tools = await executables()
  if (!tools) return
  const help = await exec(tools.binary, ["--help"], { timeout: 3000, signal })
  if (
    !["--grpc-domain-sock", "--terminate-offline", "--idle-shutdown-time"].every((flag) =>
      (help.stdout + help.stderr).includes(flag),
    )
  )
    return
  const directory = await mkdtemp("/tmp/opencode-idb-")
  const socket = join(directory, "socket")
  const companion = spawn(
    tools.binary,
    [
      "--only",
      "simulator",
      "--udid",
      udid,
      "--grpc-domain-sock",
      socket,
      "--terminate-offline",
      "1",
      "--idle-shutdown-time",
      "35",
    ],
    { stdio: "ignore" },
  )
  let client: ReturnType<typeof spawn> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    forget()
    process.off("exit", stop)
    const finish = () => {
      client?.kill("SIGKILL")
      companion.kill("SIGKILL")
      rmSync(directory, { recursive: true, force: true })
    }
    if (!client?.stdin?.writable || client.exitCode !== null || client.signalCode !== null) return finish()
    // EOF lets the worker send finger-up before the companion goes away.
    const grace = setTimeout(finish, 2500)
    grace.unref()
    client.once("exit", () => {
      clearTimeout(grace)
      finish()
    })
    client.stdin.end()
  }
  process.once("exit", stop)
  companion.once("error", stop)
  companion.once("exit", stop)
  try {
    const deadline = Date.now() + 4000
    while (!(await lstat(socket).catch(() => undefined))?.isSocket()) {
      if (stopped || Date.now() >= deadline) throw new Error("idb socket unavailable")
      await delay(20, undefined, { signal })
    }
    signal.throwIfAborted()
    const bridge = spawn(tools.python, ["-I", "-u", "-c", worker, socket, udid], { stdio: ["pipe", "pipe", "ignore"] })
    client = bridge
    bridge.once("error", stop)
    bridge.once("exit", stop)
    bridge.stdin.on("error", stop)
    const lines = createInterface({ input: bridge.stdout })[Symbol.asyncIterator]()
    const read = async () => {
      const line = await lines.next()
      if (line.done) throw new Error("idb connection closed")
      return JSON.parse(line.value)
    }
    timer = setTimeout(stop, 4000)
    signal.addEventListener("abort", stop, { once: true })
    try {
      if ((await read()).ready !== udid) throw new Error("Unexpected idb target")
    } finally {
      signal.removeEventListener("abort", stop)
    }
    let tail = Promise.resolve()
    let pending = 0
    let sequence = 0
    const idle = () => {
      clearTimeout(timer)
      timer = setTimeout(stop, 30000)
      timer.unref()
    }
    idle()
    return {
      async call(op, signal) {
        signal.throwIfAborted()
        if (pending >= 16) throw new Error("Simulator input queue is full")
        pending++
        clearTimeout(timer)
        const result = tail.then(async () => {
          signal.throwIfAborted()
          if (stopped) throw new Error("idb connection closed")
          const deadline = setTimeout(stop, 15000)
          const id = ++sequence
          const cancel = () => {
            bridge.stdin.write(JSON.stringify({ cancel: id }) + "\n")
          }
          signal.addEventListener("abort", cancel, { once: true })
          try {
            bridge.stdin.write(JSON.stringify({ id, op }) + "\n")
            const reply = await read()
            signal.throwIfAborted()
            if (reply.id !== id) {
              stop()
              throw new Error("Unexpected idb response")
            }
            if (reply.error) throw new Error("idb request failed: " + reply.error)
            return reply.result
          } finally {
            clearTimeout(deadline)
            signal.removeEventListener("abort", cancel)
          }
        })
        tail = result.then(
          () => {},
          () => {},
        )
        try {
          return await result
        } finally {
          if (!--pending && !stopped) idle()
        }
      },
    }
  } catch {
    stop()
    signal.throwIfAborted()
  }
}

async function connect(udid: string, signal: AbortSignal) {
  signal.throwIfAborted()
  if (process.platform !== "darwin" || !uuid.test(udid)) return
  let job = connections.get(udid)
  if (!job) {
    if (connections.size >= 4) return
    const controller = new AbortController()
    const forget = () => {
      if (connections.get(udid) === job) connections.delete(udid)
    }
    const ready = start(udid, controller.signal, forget).catch(() => undefined)
    job = { controller, ready, waiting: 0, settled: false }
    const entry = job
    connections.set(udid, entry)
    void ready.then((result) => {
      entry.settled = true
      if (!result) forget()
    })
  }
  job.waiting++
  const entry = job
  return new Promise<Connection | undefined>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    entry.ready.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  }).finally(() => {
    if (!--entry.waiting && !entry.settled) entry.controller.abort()
  })
}

type AxNode = {
  children?: AxNode[]
  frame?: { x: number; y: number; width: number; height: number }
  AXLabel?: string
  AXUniqueId?: string
  AXValue?: string
  role?: string
}
type View = { attributes: Record<string, string>; children?: View[] }

function view(node: AxNode): View {
  const attributes: Record<string, string> = {}
  for (const [key, value] of Object.entries(node)) {
    if (value != null && key !== "children") attributes[key] = typeof value === "string" ? value : JSON.stringify(value)
  }
  const b = node.frame
  if (b && [b.x, b.y, b.width, b.height].every(Number.isFinite))
    attributes.bounds = `[${Math.round(b.x)},${Math.round(b.y)}][${Math.round(b.x + b.width)},${Math.round(b.y + b.height)}]`
  attributes.accessibilityText = node.AXLabel ?? ""
  attributes["resource-id"] = node.AXUniqueId ?? ""
  attributes.value = attributes.AXValue ?? ""
  return { attributes, children: node.children?.map(view) }
}

export async function idbHierarchy(udid: string, signal: AbortSignal) {
  try {
    const connection = await connect(udid, signal)
    if (!connection) return
    const roots = (await connection.call({ type: "hierarchy" }, signal)) as AxNode[]
    const root = roots[0]
    if (
      roots.length === 1 &&
      root?.children?.length &&
      root.frame?.x === 0 &&
      root.frame.y === 0 &&
      root.frame.width > 0 &&
      root.frame.height > 0
    )
      return view(root)
  } catch {
    signal.throwIfAborted()
  }
}

export async function idbAction(udid: string, action: Action, signal: AbortSignal) {
  if (action.type === "appearance" || action.type === "scroll") return false
  const connection = await connect(udid, signal)
  if (!connection) return false
  // After dispatch a failed RPC might already have delivered the input. Never replay it.
  return (await connection.call(action, signal)) === true
}

export async function idbPointerAvailable(udid?: string) {
  if (process.platform !== "darwin" || !(await executables())) return false
  if (!udid) return true
  const signal = AbortSignal.timeout(6000)
  const connection = await connect(udid.toUpperCase(), signal)
  if (!connection) return false
  let ready = pointerDrivers.get(connection)
  if (!ready) {
    ready = connection.call({ type: "pointerReady" }, signal).then((ok) => ok === true)
    pointerDrivers.set(connection, ready)
  }
  return ready
}

export async function idbPointer(
  input: IosSimulatorPointer.Input,
  signal: AbortSignal,
): Promise<IosSimulatorPointer.Output> {
  const op = Schema.decodeUnknownSync(IosSimulatorPointer.Input)(input)
  if (op.x >= op.width || op.y >= op.height || (op.phase === "down" && op.sequence !== 0)) return { status: "rejected" }
  const udid = op.udid.toUpperCase()
  signal.throwIfAborted()
  const geometry = pointerGeometry(udid, op.geometry, op.width, op.height)
  if (op.phase === "down" && !geometry) return { status: "rejected" }
  const connection = op.phase === "down" ? await connect(udid, signal) : await connections.get(udid)?.ready
  if (!connection) return { status: op.phase === "down" ? "unavailable" : "rejected" }
  if (op.phase !== "cancel" && (!geometry || !pointerGeometry(udid, op.geometry, op.width, op.height))) {
    if (op.phase !== "down") await connection.call({ ...op, type: "pointer", phase: "cancel" }, signal)
    return { status: "rejected" }
  }
  return Schema.decodeUnknownSync(IosSimulatorPointer.Output)(await connection.call({ ...op, type: "pointer" }, signal))
}

export async function invalidateSimulatorPointer(udid: string) {
  forgetPointerGeometry(udid)
  const connection = await connections.get(udid.toUpperCase())?.ready
  if (connection) await connection.call({ type: "pointerReset" }, AbortSignal.timeout(2000))
}
