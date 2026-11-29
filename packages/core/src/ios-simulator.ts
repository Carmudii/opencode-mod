export * as Simulator from "./ios-simulator.js"
import { idbAction, idbHierarchy, idbPointer, idbPointerAvailable } from "./ios-simulator-idb.js"
import { maestroPath, runMaestroAction } from "./ios-simulator-maestro.js"
import { simulatorSystemCapabilities, simulatorSystemCommand } from "./ios-simulator-system.js"
import type { IosSimulatorPointer } from "@opencode/schema/ios-simulator-pointer"
import { IosSimulator } from "@opencode/schema/ios-simulator"
import { Data, Effect } from "effect"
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
  for (const [index, child] of (root.children ?? []).entries()) yield* snapshotElements(child, detail, [...path, index], parents)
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

async function hierarchy(udid: string, signal: AbortSignal): Promise<View> {
  const maestro = await maestroPath()
  const { stdout } = await run(maestro, ["--device", udid, "hierarchy", "--no-ansi"], {
    signal,
    timeout: 120000,
    maxBuffer: 32 * 1024 * 1024,
  })
  // On first use Maestro prints a telemetry notice before the hierarchy.
  const start = stdout.search(/^\{/m)
  const end = stdout.lastIndexOf("\n}")
  if (start < 0 || end < start) throw new Error("Maestro returned no accessibility hierarchy")
  return JSON.parse(stdout.slice(start, end + 2))
}

export const simulatorSnapshot = Effect.fn(function* (requested?: string, detail: "quick" | "full" = "full") {
  const { udid, runtime } = yield* selectBootedDevice(requested)
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const quick = detail === "quick" ? await idbHierarchy(udid, signal) : undefined
      const root: View = quick ?? (await hierarchy(udid, signal))
      const dir = await mkdtemp(join(tmpdir(), "opencode-simulator-"))
      try {
        const path = join(dir, "screen.png")
        await run("/usr/bin/xcrun", ["simctl", "io", udid, "screenshot", path], { signal, timeout: 20000 })
        const png = await readFile(path)
        const screen = snapshotScreen(root, png.readUInt32BE(16), png.readUInt32BE(20))
        return {
          udid,
          runtime,
          hierarchyKind: quick ? ("accessibility" as const) : ("full" as const),
          hierarchy: root,
          image: "data:image/png;base64," + png.toString("base64"),
          width: screen.width,
          height: screen.height,
          elements: Array.from(snapshotElements(root, quick ? "quick" : "full")),
        }
      } finally {
        await rm(dir, { recursive: true, force: true })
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
