export * as Simulator from "./ios-simulator.js"
import { nativeHardwareKey, nativePointer, nativePointerAvailable } from "./ios-simulator-native-pointer.js"
import { nativeAction, nativeSnapshot, type View } from "./ios-simulator-xctest.js"
import { simulatorToolEnvironment } from "./ios-simulator-xcode.js"
import { simulatorSystemCapabilities, simulatorSystemCommand } from "./ios-simulator-system.js"
import type { IosSimulatorPointer } from "@opencode/schema/ios-simulator-pointer"
import { IosSimulator } from "@opencode/schema/ios-simulator"
import { Data, Effect } from "effect"
import { execFile } from "node:child_process"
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
    env: simulatorToolEnvironment(),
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

export async function readSnapshot(
  udid: string,
  detail: "quick" | "full",
  allowFullFallback: boolean,
  signal: AbortSignal,
  capture = nativeSnapshot,
) {
  signal.throwIfAborted()
  if (detail === "quick") {
    try {
      const shot = await capture(udid, signal, "quick")
      signal.throwIfAborted()
      return { ...shot, hierarchyKind: "accessibility" as const }
    } catch (error) {
      signal.throwIfAborted()
      if (!allowFullFallback) throw error
    }
  }
  const shot = await capture(udid, signal, "full")
  signal.throwIfAborted()
  return { ...shot, hierarchyKind: "full" as const }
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

export const simulatorAction = Effect.fn(function* (input: typeof IosSimulator.ActionInput.Type) {
  const action = input.action
  const udid = input.udid.toUpperCase()
  if (!knownBooted.has(udid)) yield* selectDevice(udid)
  yield* Effect.tryPromise({
    try: async (signal) => {
      if (action.type === "appearance") {
        await simulatorSystemCommand(udid, { action: "appearance", value: action.mode }, signal)
        return
      }
      if (action.type === "key" && action.key !== "Home" && (await nativeHardwareKey(udid, action.key, signal))) return
      await nativeAction(udid, action, signal)
    },
    catch: unavailable,
  })
  return { ok: true as const }
})

export const simulatorPointer = (input: IosSimulatorPointer.Input) =>
  Effect.tryPromise({ try: (signal) => nativePointer(input, signal), catch: unavailable })

export const capabilities = Effect.fn(function* (requested: string) {
  const udid = yield* selectDevice(requested)
  const [capabilities, pointer] = yield* Effect.tryPromise({
    try: (signal) => Promise.all([simulatorSystemCapabilities(udid, signal), nativePointerAvailable(udid, signal)]),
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
