import { invalidateNativePointer } from "./ios-simulator-native-pointer.js"
import { invalidateSimulatorVideo } from "./ios-simulator-video.js"
import { nativeAvailable, nativeOrientation } from "./ios-simulator-xctest.js"
import { simulatorToolEnvironment } from "./ios-simulator-xcode.js"
import { execFile } from "node:child_process"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"

const bundleId = z
  .string()
  .max(255)
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+$/)
export const systemCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("openUrl"),
    url: z
      .url()
      .max(8192)
      .refine((s) => !/[\s\x00-\x1f]/.test(s)),
  }),
  z.strictObject({ action: z.literal("launch"), bundleId }),
  z.strictObject({ action: z.literal("terminate"), bundleId }),
  z.strictObject({ action: z.literal("appearance"), value: z.enum(["light", "dark"]) }),
  z.strictObject({ action: z.literal("contrast"), value: z.enum(["enabled", "disabled"]) }),
  z
    .strictObject({
      action: z.literal("statusBar"),
      time: z
        .string()
        .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
        .optional(),
      batteryLevel: z.int().min(0).max(100).optional(),
    })
    .refine((c) => c.time !== undefined || c.batteryLevel !== undefined),
  z.strictObject({
    action: z.literal("location"),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
  }),
  z.strictObject({ action: z.literal("clearLocation") }),
  z.strictObject({ action: z.literal("clearStatusBar") }),
  z.strictObject({ action: z.literal("screenshot") }),
  z.strictObject({ action: z.literal("video"), seconds: z.int().min(1).max(30) }),
  z.strictObject({ action: z.literal("pasteboardWrite"), text: z.string().max(1024 * 1024) }),
  z.strictObject({ action: z.literal("pasteboardRead") }),
  z.strictObject({ action: z.literal("listApps") }),
  z.strictObject({
    action: z.literal("orientation"),
    value: z.enum(["portrait", "landscapeLeft", "landscapeRight", "portraitUpsideDown"]),
  }),
])
export type SystemCommand = z.infer<typeof systemCommandSchema>
export type SystemAction = SystemCommand["action"]

function run(signal: AbortSignal | undefined, args: string[], input?: string, seconds?: number) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    signal?.throwIfAborted()
    let stop: ReturnType<typeof setTimeout> | undefined
    const child = execFile(
      "/usr/bin/xcrun",
      ["simctl", ...args],
      {
        signal,
        env: simulatorToolEnvironment(),
        timeout: ((seconds ?? 0) + 30) * 1000,
        killSignal: "SIGKILL",
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        clearTimeout(stop)
        if (error) reject(error)
        else resolve({ stdout, stderr })
      },
    )
    if (seconds !== undefined) {
      let tail = ""
      child.stderr?.on("data", (chunk) => {
        tail = (tail + chunk).slice(-4096)
        if (!stop && tail.includes("Recording started")) stop = setTimeout(() => child.kill("SIGINT"), seconds * 1000)
      })
    }
    child.stdin?.on("error", reject)
    child.stdin?.end(input)
  })
}

export async function simulatorSystemCapabilities(
  udid: string,
  signal?: AbortSignal,
): Promise<Record<SystemAction, boolean>> {
  z.guid().parse(udid)
  const [list, help] = await Promise.all([run(signal, ["list", "devices", "booted", "--json"]), run(signal, ["help"])])
  const devices: Record<string, { udid: string; isAvailable: boolean; state: string }[]> = JSON.parse(
    list.stdout,
  ).devices
  if (
    !Object.entries(devices).some(
      ([runtime, entries]) =>
        runtime.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-") &&
        entries.some((d) => d.udid.toLowerCase() === udid.toLowerCase() && d.isAvailable && d.state === "Booted"),
    )
  ) {
    throw new Error("Select a booted iOS simulator")
  }
  const commands = new Set(Array.from((help.stdout + help.stderr).matchAll(/^\s*([a-z_]+)\s{2,}/gm), (m) => m[1]))
  async function ui(option: string, values: string[]) {
    if (!commands.has("ui")) return false
    return run(signal, ["ui", udid, option]).then(
      (r) => values.includes(r.stdout.trim()),
      () => {
        signal?.throwIfAborted()
        return false
      },
    )
  }
  const [appearance, contrast, io, orientation] = await Promise.all([
    ui("appearance", ["light", "dark"]),
    ui("increase_contrast", ["enabled", "disabled"]),
    commands.has("io") ? run(signal, ["help", "io"]).then((r) => r.stdout + r.stderr) : "",
    nativeAvailable(signal),
  ])
  return {
    appearance,
    contrast,
    orientation,
    openUrl: commands.has("openurl"),
    launch: commands.has("launch"),
    terminate: commands.has("terminate"),
    statusBar: commands.has("status_bar"),
    clearStatusBar: commands.has("status_bar"),
    location: commands.has("location"),
    clearLocation: commands.has("location"),
    screenshot: /^\s*screenshot\s/m.test(io),
    video: /^\s*recordVideo\s/m.test(io),
    pasteboardWrite: commands.has("pbcopy"),
    pasteboardRead: commands.has("pbpaste"),
    listApps: commands.has("listapps"),
  }
}

export async function simulatorSystemCommand(
  udid: string,
  command: SystemCommand,
  signal?: AbortSignal,
): Promise<{ text?: string; path?: string }> {
  const c = systemCommandSchema.parse(command)
  const supported = await simulatorSystemCapabilities(udid, signal)
  if (!supported[c.action]) throw new Error(`Unsupported simulator action: ${c.action}`)
  let args: string[]
  switch (c.action) {
    case "openUrl":
      args = ["openurl", udid, c.url]
      break
    case "launch":
    case "terminate":
      args = [c.action, udid, c.bundleId]
      break
    case "appearance":
    case "contrast":
      args = ["ui", udid, c.action === "contrast" ? "increase_contrast" : "appearance", c.value]
      break
    case "statusBar":
      args = ["status_bar", udid, "override"]
      if (c.time !== undefined) args.push("--time", c.time)
      if (c.batteryLevel !== undefined) args.push("--batteryLevel", String(c.batteryLevel))
      break
    case "clearStatusBar":
      args = ["status_bar", udid, "clear"]
      break
    case "location":
      args = ["location", udid, "set", `${c.latitude},${c.longitude}`]
      break
    case "clearLocation":
      args = ["location", udid, "clear"]
      break
    case "pasteboardRead":
      args = ["pbpaste", udid]
      break
    case "pasteboardWrite":
      args = ["pbcopy", udid]
      break
    case "listApps":
      args = ["listapps", udid]
      break
    case "orientation":
      invalidateSimulatorVideo(udid)
      await invalidateNativePointer(udid)
      try {
        await nativeOrientation(udid, c.value, signal)
        return {}
      } finally {
        invalidateSimulatorVideo(udid)
      }
    case "screenshot":
    case "video": {
      const dir = await mkdtemp(join(tmpdir(), "ios-simulator-"))
      const path = join(dir, c.action === "video" ? "capture.mov" : "capture.png")
      try {
        if (c.action === "video") await run(signal, ["io", udid, "recordVideo", path], undefined, c.seconds)
        else await run(signal, ["io", udid, "screenshot", path])
        if (!(await stat(path)).size) throw new Error("Simulator returned an empty capture")
        signal?.throwIfAborted()
        return { path }
      } catch (error) {
        await rm(dir, { recursive: true, force: true })
        throw error
      }
    }
  }
  const result = await run(signal, args, c.action === "pasteboardWrite" ? c.text : undefined)
  return { text: result.stdout }
}
