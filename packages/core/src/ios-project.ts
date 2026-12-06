import { simulatorToolEnvironment } from "./ios-simulator-xcode.js"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { lstat, mkdir, mkdtemp, opendir, realpath, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path"
import { invalidateNativePointer } from "./ios-simulator-native-pointer.js"
import { invalidateSimulatorVideo } from "./ios-simulator-video.js"
import { inspectorProfile, inspectorProduct, requirePlainProduct, validateBuilder } from "./ios-inspector-profile.js"
import { inspectorStatus } from "./ios-inspector-status.js"
import { IosProject } from "@opencode/schema/ios-project"
import { Flock } from "@opencode/util/flock"
import { Effect, Schema } from "effect"

const skipped = new Set(["node_modules", "DerivedData", "Pods", "Carthage", "build", "dist", "vendor"])
function inside(root: string, path: string) {
  const part = relative(root, path)
  return !!part && part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part)
}

async function discover(root: string, signal: AbortSignal) {
  const found: string[] = []
  const pending = [root]
  let visited = 0
  while (pending.length) {
    const directory = pending.pop()!
    for await (const item of await opendir(directory)) {
      signal.throwIfAborted()
      if (++visited > 150000) throw new Error("Project discovery exceeds 150000 entries. Select a smaller workspace.")
      if (!item.isDirectory() || item.name.startsWith(".") || skipped.has(item.name)) continue
      const path = join(directory, item.name)
      if (/\.(xcodeproj|xcworkspace)$/.test(item.name)) found.push(relative(root, path))
      else pending.push(path)
    }
  }
  return found.sort()
}

function execute(
  tool: "xcodebuild" | "simctl" | "plutil" | "ps" | { builder: string },
  args: string[],
  cwd: string,
  signal: AbortSignal,
  json = false,
  logs = false,
) {
  signal.throwIfAborted()
  return new Promise<string>((resolve, reject) => {
    const child = spawn(
      typeof tool === "object"
        ? tool.builder
        : tool === "ps"
          ? "/bin/ps"
          : tool === "plutil"
            ? "/usr/bin/plutil"
            : "/usr/bin/xcrun",
      typeof tool === "object" || tool === "plutil" || tool === "ps" ? args : [tool, ...args],
      {
        cwd,
        env: { ...simulatorToolEnvironment(), ...(logs && { LC_ALL: "C", TZ: "UTC" }) },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    let stdout = "",
      stderr = ""
    let overflow = false
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk
      const limit = json ? 8 * 1024 * 1024 : 32768
      if (stdout.length > limit) {
        overflow = true
        stdout = stdout.slice(-limit)
      }
    })
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-32768)
    })
    let escalation: ReturnType<typeof setTimeout> | undefined
    function killGroup(kind: "SIGTERM" | "SIGKILL") {
      if (!child.pid) return
      try {
        process.kill(-child.pid, kind)
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) child.kill(kind)
      }
    }
    function cancel() {
      if (typeof tool !== "object") return killGroup("SIGKILL")
      // Registered adapters remove private Xcode descriptors in their TERM handler.
      killGroup("SIGTERM")
      escalation = setTimeout(() => killGroup("SIGKILL"), 3000).unref()
    }
    signal.addEventListener("abort", cancel, { once: true })
    child.on("error", reject)
    child.on("close", (code, termination) => {
      clearTimeout(escalation)
      signal.removeEventListener("abort", cancel)
      if (signal.aborted) return reject(signal.reason)
      if (code !== 0)
        return reject(
          new Error(
            `${typeof tool === "object" ? "Inspector build" : tool} exited ${code ?? termination}\n${logs ? "" : stdout.slice(-12000)}\n${stderr.slice(-12000)}`,
          ),
        )
      if (json && overflow) return reject(new Error(`${tool} JSON exceeds size limit`))
      if (logs) return resolve((overflow ? "[Earlier output truncated]\n" : "") + stdout.trimEnd())
      resolve(json ? stdout : [stdout, stderr].filter(Boolean).join("\n").trim())
    })
  })
}

const DeviceList = Schema.Struct({
  devices: Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Struct({
        udid: Schema.String,
        name: Schema.String,
        state: Schema.String,
        isAvailable: Schema.Boolean,
      }),
    ),
  ),
})
const SchemeList = Schema.Struct({ schemes: Schema.Array(Schema.String) })
const Lists = Schema.Struct({ project: Schema.optionalKey(SchemeList), workspace: Schema.optionalKey(SchemeList) })
const Settings = Schema.Array(Schema.Struct({ buildSettings: Schema.Record(Schema.String, Schema.String) }))

export function runtimeProcess(table: string, bundleId: string) {
  const live = table.split("\n").flatMap((row) => {
    const match = /^(\d+)\s+-?\d+\s+(UIKitApplication:([^[]+)(?:\[[^\]]+\])+)$/.exec(row.trim())
    return match && match[3] === bundleId && Number(match[1]) > 0 ? [{ pid: match[1]!, label: match[2]! }] : []
  })
  if (live.length !== 1) throw new Error("No runtime evidence: expected one live simulator process for " + bundleId)
  return live[0]!
}

function logSection(output: string) {
  const entries = output
    .split("\n")
    .filter((line) => !line.startsWith("Timestamp ") && line.trim())
    .join("\n")
  if (entries.length <= 12000) return entries
  return "[Earlier output truncated]\n" + entries.slice(-12000)
}

export function permissionFor(directory: string, command: IosProject.Command) {
  return {
    action: "ios_project_" + command.action,
    resources: [
      JSON.stringify([
        directory,
        ...("project" in command ? [command.project] : []),
        ...("scheme" in command ? [command.scheme] : []),
        ...("udid" in command ? [command.udid] : []),
        ...(command.action === "runtimeLogs" ? [command.bundleId] : []),
        ...(command.action === "relaunch" && command.inspect ? ["--export-inspector"] : []),
        ...((command.action === "build" || command.action === "install") && command.inspect ? ["--inspector-sdk"] : []),
      ]),
    ],
    metadata: { directory, command },
  }
}

export const effectiveProjectCommand = (directory: string, command: IosProject.Command) =>
  Effect.tryPromise({
    try: async () => {
      if (command.action !== "relaunch" && command.action !== "build" && command.action !== "install") return command
      if (command.inspect !== undefined) return command
      const profile = await inspectorProfile(await realpath(directory))
      return {
        ...command,
        inspect: profile?.project === command.project && profile.scheme === command.scheme && (profile.sdk ?? true),
      }
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })

export async function runProject(
  directory: string,
  input: IosProject.Command,
  cancellation: AbortSignal,
): Promise<IosProject.Output> {
  const command = Schema.decodeUnknownSync(IosProject.Command)(input)
  if (!isAbsolute(directory)) throw new Error("An absolute session workspace is required")
  const root = await realpath(directory)
  if (root === sep || root === homedir()) throw new Error("Select a project workspace")
  const signal = AbortSignal.any([
    cancellation,
    AbortSignal.timeout(
      command.action === "test"
        ? 20 * 60_000
        : command.action === "build" || command.action === "install" || command.action === "relaunch"
          ? 10 * 60_000
          : command.action === "runtimeLogs"
            ? 20_000
            : 120_000,
    ),
  ])
  const run = (tool: "xcodebuild" | "simctl" | "plutil", args: string[], json = false) =>
    execute(tool, args, root, signal, json)
  async function devices() {
    const list = Schema.decodeUnknownSync(DeviceList)(
      JSON.parse(await run("simctl", ["list", "devices", "available", "-j"], true)),
    )
    return Object.entries(list.devices).flatMap(([runtime, items]) =>
      runtime.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-")
        ? items.filter((d) => d.isAvailable).map(({ name, state, udid }) => ({ name, state, udid, runtime }))
        : [],
    )
  }
  if (command.action === "inspectorStatus") {
    const profile = await inspectorProfile(root)
    if (!profile) return { log: "" }
    const { project, scheme, bundleId } = profile
    return {
      log: "",
      inspector: {
        project,
        scheme,
        bundleId,
        sdk: profile.sdk ?? true,
        ...(await inspectorStatus(command.udid, bundleId, signal)),
      },
    }
  }
  if (command.action === "discover") {
    const [projects, available, profile] = await Promise.all([
      discover(root, signal),
      devices(),
      inspectorProfile(root),
    ])
    return {
      log: "",
      projects,
      devices: available,
      ...(profile && {
        inspector: {
          project: profile.project,
          scheme: profile.scheme,
          bundleId: profile.bundleId,
          sdk: profile.sdk ?? true,
        },
      }),
    }
  }
  if ("udid" in command) {
    const device = (await devices()).find((d) => d.udid.toLowerCase() === command.udid.toLowerCase())
    if (!device) throw new Error("Select an available iOS simulator")
    if (command.action === "boot") return { log: (await run("simctl", ["bootstatus", device.udid, "-b"])) || "Booted" }
    if (command.action === "shutdown") {
      invalidateSimulatorVideo(device.udid)
      await invalidateNativePointer(device.udid)
      try {
        return {
          log:
            device.state === "Shutdown"
              ? "Already shut down"
              : (await run("simctl", ["shutdown", device.udid])) || "Shut down",
        }
      } finally {
        invalidateSimulatorVideo(device.udid)
      }
    }
    if (command.action !== "build" && device.state !== "Booted") throw new Error("Boot the selected simulator first")
  }
  if (command.action === "runtimeLogs") {
    const { udid, bundleId } = command
    const sim = (args: string[], complete = true) => execute("simctl", args, root, signal, complete, true)
    const lookup = async () => runtimeProcess(await sim(["spawn", udid, "launchctl", "list"]), bundleId)
    const process = await lookup()
    const started = async () =>
      (await execute("ps", ["-p", process.pid, "-o", "lstart="], root, signal, true, true)).trim()
    const birth = await started()
    const end = Math.ceil(Date.now() / 1000)
    const start = Math.max(Math.floor(Date.parse(birth + " UTC") / 1000), end - 120)
    if (!Number.isFinite(start)) throw new Error("No runtime evidence: cannot establish process start time")
    const app = (await sim(["get_app_container", udid, bundleId, "app"])).trim()
    if (!isAbsolute(app) || !app.endsWith(".app")) throw new Error("Unable to resolve installed application")
    const executable = (
      await execute(
        "plutil",
        ["-extract", "CFBundleExecutable", "raw", "-o", "-", join(app, "Info.plist")],
        root,
        signal,
        true,
        true,
      )
    ).trim()
    if (!executable || executable !== basename(executable)) throw new Error("Invalid application executable")
    // Unified logging can keep a previous install path for the same Mach-O UUID.
    // Verify the live executable with ps and filter the log store by the verified PID.
    const liveImage = async () =>
      (await execute("ps", ["-ww", "-p", process.pid, "-o", "comm="], root, signal, true, true)).trim()
    const expected = join(app, executable)
    if ((await liveImage()) !== expected)
      throw new Error("No runtime evidence: live executable does not match the installed app")
    const pidFilter = "processID == " + process.pid
    const layout =
      '(subsystem BEGINSWITH[c] "com.apple.UIKit" AND category CONTAINS[c] "layout") OR subsystem ==[c] "com.apple.CoreAutoLayout" OR eventMessage CONTAINS[c] "Unable to simultaneously satisfy constraints" OR eventMessage CONTAINS[c] "UIViewAlertForUnsatisfiableConstraints"'
    const args = [
      "spawn",
      udid,
      "log",
      "show",
      "--start",
      "@" + start,
      "--end",
      "@" + end,
      "--info",
      "--style",
      "compact",
      "--predicate",
    ]
    const diagnostics = logSection(await sim([...args, pidFilter + " AND (" + layout + ")"], false))
    const recent = logSection(await sim([...args, pidFilter + " AND NOT (" + layout + ")"], false))
    const current = await lookup()
    if (
      current.pid !== process.pid ||
      current.label !== process.label ||
      (await started()) !== birth ||
      (await liveImage()) !== expected
    )
      throw new Error("No runtime evidence: selected app process changed during log capture")
    return {
      bundleId,
      log: [
        diagnostics || "No runtime Auto Layout evidence in the queried interval.",
        recent || "No other runtime log evidence in the queried interval.",
      ].join("\n\n"),
    }
  }
  if (!("project" in command)) throw new Error("Missing Xcode project")
  const project = command.project
  if (
    isAbsolute(project) ||
    project.split(sep).some((p) => !p || p === "." || p === "..") ||
    ![".xcworkspace", ".xcodeproj"].includes(extname(project))
  )
    throw new Error("Invalid workspace-relative Xcode project")
  const path = await realpath(join(root, project))
  const workspace = path.endsWith(".xcworkspace")
  if (
    path !== join(root, project) ||
    !inside(root, path) ||
    !inside(path, await realpath(join(path, workspace ? "contents.xcworkspacedata" : "project.pbxproj")))
  )
    throw new Error("Xcode project escapes the session workspace")
  const selector = [workspace ? "-workspace" : "-project", path]
  const list = Schema.decodeUnknownSync(Lists)(
    JSON.parse(await run("xcodebuild", [...selector, "-list", "-json"], true)),
  )
  const schemes = (workspace ? list.workspace : list.project)?.schemes ?? []
  if (command.action === "schemes") {
    const profile = await inspectorProfile(root)
    return {
      schemes,
      log: "",
      ...(profile?.project === project && {
        inspector: { project, scheme: profile.scheme, bundleId: profile.bundleId, sdk: profile.sdk ?? true },
      }),
    }
  }
  if (!schemes.includes(command.scheme)) throw new Error("Select a scheme listed by this Xcode project")
  const key = createHash("sha256")
    .update(JSON.stringify([root, path, command.scheme, command.udid.toLowerCase()]))
    .digest("hex")
  const cache = join(await realpath(homedir()), "Library", "Caches", "OpenCode", "ios-project", key)
  await mkdir(cache, { recursive: true, mode: 0o700 })
  if ((await realpath(cache)) !== cache) throw new Error("Invalid Xcode cache directory")
  async function installProduct(app: string, bundleId: string, log: string, inspect: boolean) {
    if (!("udid" in command)) throw new Error("Missing simulator")
    const install = await run("simctl", ["install", command.udid, app])
    const launch =
      command.action === "relaunch"
        ? await run("simctl", [
            "launch",
            "--terminate-running-process",
            command.udid,
            bundleId,
            ...(inspect ? ["--export-inspector"] : []),
          ])
        : ""
    return { bundleId, log: [log, install, "Installed " + bundleId, launch].filter(Boolean).join("\n") }
  }
  const lease = await Flock.acquire(key, { dir: cache, signal, timeoutMs: 20 * 60_000 })
  try {
    signal.throwIfAborted()
    const profile = command.action === "test" ? undefined : await inspectorProfile(root)
    const registration = profile?.project === project && profile.scheme === command.scheme ? profile : undefined
    const sdk = command.action !== "test" && (command.inspect ?? registration?.sdk ?? !!registration)
    if (sdk && !registration && command.action !== "relaunch")
      throw new Error("Building with the Inspector SDK requires a registered scheme")
    if (registration && (sdk || registration.plainBuilder)) {
      const builder = sdk
        ? registration.builder
        : await validateBuilder(join(dirname(registration.builder), "build-plain"))
      const output = await mkdtemp(join(cache, "inspector-"))
      try {
        const log = await execute({ builder }, [command.udid, output], root, signal)
        const app = await inspectorProduct(output, sdk)
        const plist = join(app, "Info.plist")
        if ((await realpath(plist)) !== plist) throw new Error("Invalid inspector application Info.plist")
        const value = async (key: string) => (await run("plutil", ["-extract", key, "raw", "-o", "-", plist])).trim()
        const [bundle, platform, packageType, executable] = await Promise.all(
          ["CFBundleIdentifier", "DTPlatformName", "CFBundlePackageType", "CFBundleExecutable"].map(value),
        )
        if (bundle !== registration.bundleId || platform !== "iphonesimulator" || packageType !== "APPL")
          throw new Error("Inspector product does not match registered simulator application")
        if (!executable || executable !== basename(executable) || executable === "." || executable === "..")
          throw new Error("Invalid inspector app executable")
        const binary = await lstat(join(app, executable))
        if (!binary.isFile() || !(binary.mode & 0o111)) throw new Error("Invalid inspector app executable")
        if (command.action === "build") return { log, bundleId: registration.bundleId }
        return await installProduct(app, registration.bundleId, log, command.action === "relaunch" && sdk)
      } finally {
        await rm(output, { recursive: true, force: true })
      }
    }
    const build = join(cache, "DerivedData")
    await mkdir(build, { recursive: true, mode: 0o700 })
    if ((await realpath(build)) !== build) throw new Error("Invalid Xcode derived data directory")
    const configuration = registration ? registration.configuration : "Debug"
    const args = [
      ...selector,
      "-scheme",
      command.scheme,
      ...(configuration ? ["-configuration", configuration] : []),
      "-sdk",
      "iphonesimulator",
      "-destination",
      "platform=iOS Simulator,id=" + command.udid,
      "-derivedDataPath",
      build,
    ]
    const log = await run("xcodebuild", [
      ...args,
      ...(command.action === "test" ? ["-parallel-testing-enabled", "NO", "test"] : ["build"]),
    ])
    if (command.action === "test" || (command.action === "build" && !registration)) return { log }
    const settings = Schema.decodeUnknownSync(Settings)(
      JSON.parse(await run("xcodebuild", [...args, "-showBuildSettings", "-json"], true)),
    )
    const apps = settings
      .map((s) => s.buildSettings)
      .filter((s) => s.PRODUCT_TYPE === "com.apple.product-type.application" && s.PLATFORM_NAME === "iphonesimulator")
    if (apps.length !== 1) throw new Error("Install requires a scheme building exactly one simulator application")
    const settingsApp = apps[0]!
    const product = settingsApp.FULL_PRODUCT_NAME
    if (!product || basename(product) !== product || !product.endsWith(".app"))
      throw new Error("Invalid Xcode application product")
    const app = await realpath(join(settingsApp.TARGET_BUILD_DIR, product))
    if (!inside(build, app)) throw new Error("Build product is outside this build's derived data")
    const plist = await realpath(join(app, "Info.plist"))
    if (!inside(app, plist)) throw new Error("Invalid application Info.plist")
    const bundleId = (await run("plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", plist])).trim()
    if (!/^[a-z\d][a-z\d-]*(?:\.[a-z\d-]+)+$/i.test(bundleId))
      throw new Error("Invalid built application bundle identifier")
    if (registration) {
      if (bundleId !== registration.bundleId) throw new Error("Plain product does not match registered application")
      await requirePlainProduct(app)
    }
    if (command.action === "build") return { log, bundleId }
    return await installProduct(app, bundleId, log, command.action === "relaunch" && command.inspect === true)
  } finally {
    await lease.release()
  }
}

export const projectEffect = (directory: string, command: IosProject.Command) =>
  Effect.tryPromise({
    try: (signal) => runProject(directory, command, signal),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })
