export * as Simulator from "./ios-simulator.js"
import { idbAction, idbHierarchy, idbPointer, idbPointerAvailable } from "./ios-simulator-idb.js"
import { maestroPath, runMaestroAction } from "./ios-simulator-maestro.js"
import { simulatorSystemCapabilities, simulatorSystemCommand } from "./ios-simulator-system.js"
import type { IosSimulatorPointer } from "@opencode/schema/ios-simulator-pointer"
import { IosSimulator } from "@opencode/schema/ios-simulator"
import { Data, Effect } from "effect"
import { once } from "node:events"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const run = promisify(execFile)
export class DeviceSelectionError extends Data.TaggedError("DeviceSelectionError")<{ message: string }> {}
export class SimulatorError extends Data.TaggedError("SimulatorError")<{ message: string }> {}
const unavailable = (cause: unknown) =>
  new SimulatorError({
    message: cause instanceof Error ? cause.message : String(cause),
  })

let knownBooted = new Set<string>()
export async function requireFrameDevice(udid: string, signal: AbortSignal) {
  if (knownBooted.has(udid)) return
  await listBooted(signal)
  if (!knownBooted.has(udid)) throw new DeviceSelectionError({ message: "Select a booted iOS simulator" })
}
async function listBooted(signal: AbortSignal) {
  const { stdout } = await run("/usr/bin/xcrun", ["simctl", "list", "devices", "booted", "--json"], {
    signal,
    timeout: 20000,
  })
  const result: { devices: Record<string, { udid: string; name: string; isAvailable: boolean; state: string }[]> } =
    JSON.parse(stdout)
  const devices = Object.entries(result.devices).flatMap(([runtime, devices]) =>
    runtime.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-")
      ? devices
          .filter((d) => d.isAvailable && d.state === "Booted")
          .map(({ udid, name }) => ({
            udid,
            name,
            runtime: runtime.replace("com.apple.CoreSimulator.SimRuntime.iOS-", "iOS ").replaceAll("-", "."),
          }))
      : [],
  )
  knownBooted = new Set(devices.map((d) => d.udid))
  return { devices }
}
function bootedDevices() {
  return Effect.tryPromise({ try: listBooted, catch: unavailable })
}

export const simulatorDevices = () =>
  bootedDevices().pipe(Effect.map(({ devices }) => ({ devices: devices.map(({ name, udid }) => ({ name, udid })) })))

type View = { attributes: Record<string, string>; children?: View[] }

function bounds(view: View) {
  const match = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(view.attributes.bounds)
  if (!match) return
  const [x, y, right, bottom] = match.slice(1).map(Number)
  if (right > x && bottom > y) return { x, y, width: right - x, height: bottom - y }
}

export function snapshotScreen(root: View, pixelWidth: number, pixelHeight: number) {
  const screen = [root, ...(root.children ?? [])].map(bounds).find((rect) => rect?.x === 0 && rect.y === 0)
  if (!screen) throw new Error("Accessibility hierarchy returned no screen bounds")
  // Allow one physical pixel of rounding when converting logical points.
  if (Math.abs(screen.width * pixelHeight - screen.height * pixelWidth) > Math.max(screen.width, screen.height))
    throw new Error("Screenshot dimensions changed relative to the accessibility hierarchy. Refresh the snapshot.")
  return screen
}

type Ancestor = { path: number[]; label: string; identifier: string; role: string }

export function* snapshotElements(
  root: View,
  detail: "quick" | "full",
  path: number[] = [],
  ancestors: Ancestor[] = [],
): Generator<
  Ancestor & {
    ancestors: Ancestor[]
    attributes: View["attributes"]
    x: number
    y: number
    width: number
    height: number
  }
> {
  const a = root.attributes
  const label = [a.accessibilityText, a.text, a.title, a.value, a.hintText].find((s) => s?.trim()) ?? ""
  const identifier = a["resource-id"] ?? ""
  const role = a.role || a.class || ""
  const identity = { path, label, identifier, role }
  const frame = bounds(root)
  if (frame && (label || identifier || role || (detail === "full" && root.children?.length)))
    yield { ...identity, ...frame, attributes: a, ancestors }
  const parents = [...ancestors, identity]
  for (const [index, child] of (root.children ?? []).entries())
    yield* snapshotElements(child, detail, [...path, index], parents)
}

const selectBootedDevice = Effect.fn(function* (requested?: string) {
  const { devices } = yield* bootedDevices()
  const device =
    requested === undefined && devices.length === 1 ? devices[0] : devices.find((d) => d.udid === requested)
  if (!device)
    return yield* new DeviceSelectionError({
      message: devices.length === 0 ? "No booted iOS simulator" : "Specify the UDID of a booted iOS simulator",
    })
  return device
})

export const selectDevice = (requested?: string) =>
  selectBootedDevice(requested).pipe(Effect.map((device) => device.udid))

const fullCaptures = new Map<string, EventTarget>()

// Maestro pretty-prints the root closing brace at column zero before cleaning up
// its XCTest runner. Start the screenshot there, but require a successful exit.
export async function captureFullSnapshot(
  cli: string,
  udid: string,
  signal: AbortSignal,
  screenshot: (signal: AbortSignal) => Promise<Buffer>,
) {
  signal.throwIfAborted()
  let active
  while ((active = fullCaptures.get(udid))) {
    await once(active, "released", { signal })
    signal.throwIfAborted()
  }
  const slot = new EventTarget()
  fullCaptures.set(udid, slot)
  try {
    return await runFullSnapshot(cli, udid, signal, screenshot)
  } finally {
    fullCaptures.delete(udid)
    slot.dispatchEvent(new Event("released"))
  }
}

async function runFullSnapshot(
  cli: string,
  udid: string,
  signal: AbortSignal,
  screenshot: (signal: AbortSignal) => Promise<Buffer>,
) {
  const controller = new AbortController()
  const captureSignal = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(120000)])
  const printed = Promise.withResolvers<void>()
  const command = run(cli, ["--device", udid, "hierarchy", "--no-ansi"], {
    signal: captureSignal,
    maxBuffer: 32 * 1024 * 1024,
  })
  // execFile can reject on abort before the process exits. Keep the device slot
  // through close, allowing Maestro a short grace period for its own cleanup.
  const closed = new Promise<void>((resolve) => command.child.once("close", () => resolve()))
  let escalation: ReturnType<typeof setTimeout> | undefined
  const escalate = () => {
    escalation = setTimeout(() => {
      if (command.child.exitCode === null && command.child.signalCode === null) command.child.kill("SIGKILL")
    }, 500)
  }
  captureSignal.addEventListener("abort", escalate, { once: true })
  let newline = false
  const onData = (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString()
    if ((newline && text.startsWith("}")) || text.includes("\n}")) {
      printed.resolve()
      command.child.stdout?.off("data", onData)
    }
    newline = text.endsWith("\n")
  }
  command.child.stdout?.on("data", onData)
  const hierarchy = command.then(({ stdout }) => {
    // On first use Maestro prints a telemetry notice before the hierarchy.
    const start = stdout.search(/^\{/m)
    const end = stdout.lastIndexOf("\n}")
    if (start < 0 || end < start) throw new Error("Maestro returned no accessibility hierarchy")
    return JSON.parse(stdout.slice(start, end + 2)) as View
  })
  hierarchy.then(() => printed.resolve(), printed.reject)
  const image = printed.promise.then(() => screenshot(captureSignal))
  try {
    const [root, png] = await Promise.all([hierarchy, image])
    return { root, png }
  } finally {
    controller.abort()
    await Promise.allSettled([command, image, closed])
    clearTimeout(escalation)
    captureSignal.removeEventListener("abort", escalate)
  }
}

async function screenshot(udid: string, signal: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), "opencode-simulator-"))
  try {
    const path = join(dir, "screen.png")
    await run("/usr/bin/xcrun", ["simctl", "io", udid, "screenshot", path], { signal, timeout: 20000 })
    return await readFile(path, { signal })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function readSnapshot(
  udid: string,
  detail: "quick" | "full",
  allowFullFallback: boolean,
  signal: AbortSignal,
  quickReader: (target: string, cancel: AbortSignal) => Promise<View | undefined> = idbHierarchy,
  fullReader = async (target: string, cancel: AbortSignal) =>
    captureFullSnapshot(await maestroPath(), target, cancel, (s) => screenshot(target, s)),
) {
  const quick = detail === "quick" ? await quickReader(udid, signal) : undefined
  signal.throwIfAborted()
  if (quick) return { root: quick, png: await screenshot(udid, signal), hierarchyKind: "accessibility" as const }
  if (detail === "quick" && !allowFullFallback)
    throw new Error("Accessibility snapshot unavailable. Check idb and the selected simulator.")
  return { ...(await fullReader(udid, signal)), hierarchyKind: "full" as const }
}

export const simulatorSnapshot = Effect.fn(function* (
  requested?: string,
  detail: "quick" | "full" = "full",
  allowFullFallback = true,
) {
  const { udid, runtime } = yield* selectBootedDevice(requested)
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const { root, png, hierarchyKind } = await readSnapshot(udid, detail, allowFullFallback, signal)
      const screen = snapshotScreen(root, png.readUInt32BE(16), png.readUInt32BE(20))
      return {
        udid,
        runtime,
        hierarchyKind,
        hierarchy: root,
        image: "data:image/png;base64," + png.toString("base64"),
        width: screen.width,
        height: screen.height,
        elements: Array.from(snapshotElements(root, hierarchyKind === "accessibility" ? "quick" : "full")),
      }
    },
    catch: unavailable,
  })
})

function maestroCommand(action: Exclude<typeof IosSimulator.Action.Type, { type: "appearance" }>) {
  switch (action.type) {
    case "tap":
      return { tapOn: { point: `${action.x},${action.y}` } }
    case "longPress":
      return { longPressOn: { point: `${action.x},${action.y}` } }
    case "swipe":
      return {
        swipe: {
          start: `${action.fromX},${action.fromY}`,
          end: `${action.toX},${action.toY}`,
          ...(action.durationMs !== undefined && { duration: action.durationMs }),
        },
      }
    case "scroll":
      return { swipe: { direction: action.direction.toUpperCase() } }
    case "key":
      // Maestro's iOS driver implements Home, Return and Backspace. Navigation
      // and forward deletion need the hardware keyboard route.
      if (action.key !== "Home" && action.key !== "Enter" && action.key !== "Backspace")
        throw new Error(`The ${action.key} key requires the native idb simulator input driver.`)
      return { pressKey: action.key }
    // Pass user text as data so Maestro cannot evaluate embedded expressions.
    case "inputText":
      return { inputText: "${MAESTRO_IOS_SIMULATOR_INPUT}" }
  }
}

export const simulatorAction = Effect.fn(function* (input: typeof IosSimulator.ActionInput.Type) {
  const action = input.action
  if (yield* Effect.tryPromise({ try: (signal) => idbAction(input.udid, action, signal), catch: unavailable }))
    return { ok: true as const }
  const udid = yield* selectDevice(input.udid)
  yield* Effect.tryPromise({
    try: async (signal) => {
      if (action.type === "appearance") {
        await simulatorSystemCommand(udid, { action: "appearance", value: action.mode }, signal)
        return
      }
      await runMaestroAction(
        udid,
        maestroCommand(action),
        signal,
        action.type === "inputText" ? action.text : undefined,
      )
    },
    catch: unavailable,
  })
  return { ok: true as const }
})

export const simulatorPointer = (input: IosSimulatorPointer.Input) =>
  Effect.tryPromise({ try: (signal) => idbPointer(input, signal), catch: unavailable })

export const capabilities = Effect.fn(function* (requested: string) {
  const udid = yield* selectDevice(requested)
  const [capabilities, pointer] = yield* Effect.tryPromise({
    try: (signal) => Promise.all([simulatorSystemCapabilities(udid, signal), idbPointerAvailable()]),
    catch: unavailable,
  })
  return { capabilities: { ...capabilities, frame: capabilities.screenshot, pointer } }
})
export const system = Effect.fn(function* (input: typeof IosSimulator.SystemInput.Type) {
  const udid = yield* selectDevice(input.udid)
  return yield* Effect.tryPromise({
    try: (signal) => simulatorSystemCommand(udid, input.command, signal),
    catch: unavailable,
  })
})
