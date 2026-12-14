import { execFile, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, rmSync, writeFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { basename, isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import type { IosSimulator } from "@opencode/schema/ios-simulator"
import { Flock } from "@opencode/util/flock"
import { simulatorToolEnvironment } from "./ios-simulator-xcode.js"
import { acquireDevice } from "./ios-simulator-xctest/lease.js"
import { DriverFailure, exchange, packet, type Command, type Orientation } from "./ios-simulator-xctest/mailbox.js"
import driverSource from "./ios-simulator-xctest.swift" with { type: "text" }
import projectSource from "./ios-simulator-xctest/project.pbxproj" with { type: "text" }
import schemeSource from "./ios-simulator-xctest/Driver.xcscheme" with { type: "text" }

export type View = { attributes: Record<string, string>; children?: View[] }

const runnerID = "org.opencode.inspector.driver.xctrunner"
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const exec = promisify(execFile)
const active = new Map<string, Awaited<ReturnType<typeof start>>>()
const inUse = new Map<string, EventTarget>()
const unavailable = "Install full Xcode with the iOS Simulator SDK to use the native XCTest inspector."

async function tool(bin: string, args: string[], signal: AbortSignal, input?: string) {
  signal.throwIfAborted()
  const command = exec(bin, args, {
    env: simulatorToolEnvironment(),
    signal,
    timeout: 20_000,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
  })
  if (input !== undefined) {
    command.child.stdin?.on("error", () => {})
    command.child.stdin?.end(input)
  }
  return (await command).stdout.trim()
}

let probe: { developer?: string; sdk?: string; until: number } | undefined
async function sdkPath(signal: AbortSignal) {
  signal.throwIfAborted()
  if (process.platform !== "darwin") return
  const developer = simulatorToolEnvironment().DEVELOPER_DIR
  if (probe && probe.developer === developer && probe.until > Date.now()) return probe.sdk
  try {
    const sdk = await tool("/usr/bin/xcrun", ["--sdk", "iphonesimulator", "--show-sdk-path"], signal)
    if (isAbsolute(sdk)) {
      probe = { developer, sdk, until: Date.now() + 60_000 }
      return sdk
    }
  } catch {
    signal.throwIfAborted()
  }
  probe = { developer, until: Date.now() + 5_000 }
}

export async function nativeAvailable(signal = new AbortController().signal) {
  return Boolean(await sdkPath(signal))
}

// A separate process group lets cancellation stop xcodebuild's own subprocesses.
// Wait for its actual close before handing the device or build directory to another request.
function xcode(args: string[], cwd: string, run?: string) {
  const env = simulatorToolEnvironment()
  const child = spawn("/usr/bin/xcrun", ["xcodebuild", ...args], {
    cwd,
    env: run ? { ...env, TEST_RUNNER_OPENCODE_DRIVER_RUN: run } : env,
    detached: true,
    stdio: "ignore",
  })
  let exited = false
  const closed = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null))
    child.once("close", (code) => resolve(code))
  }).then((code) => {
    exited = true
    return code
  })
  const kill = (sig: NodeJS.Signals) => {
    if (exited || child.exitCode !== null || child.signalCode !== null || !child.pid) return
    try {
      process.kill(-child.pid, sig)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
    }
  }
  const stop = async () => {
    child.ref()
    kill("SIGTERM")
    const force = setTimeout(() => kill("SIGKILL"), 1500)
    try {
      await closed
    } finally {
      clearTimeout(force)
    }
  }
  const onExit = () => kill("SIGKILL")
  process.once("exit", onExit)
  void closed.then(() => process.off("exit", onExit))
  return { child, closed, stop }
}

const cacheRoot = () =>
  join(process.env.XDG_CACHE_HOME || join(homedir(), "Library", "Caches"), "OpenCode", "ios-xctest")

async function buildProducts(sdk: string, signal: AbortSignal) {
  const version = await tool("/usr/bin/xcrun", ["xcodebuild", "-version"], signal)
  const key = createHash("sha256")
    .update(JSON.stringify([driverSource, projectSource, schemeSource, sdk, version, process.arch]))
    .digest("hex")
  const root = join(cacheRoot(), key)
  await mkdir(root, { recursive: true, mode: 0o700 })
  await using _ = await Flock.acquire("build", { dir: root, signal })
  const built = join(root, "DerivedData", "Build", "Products")
  const marker = join(root, "built")
  const saved = await readFile(marker, "utf8").catch(() => "")
  if (saved.endsWith(".xctestrun") && basename(saved) === saved && existsSync(join(built, saved))) {
    return join(built, saved)
  }
  const project = join(root, "Inspector.xcodeproj")
  const schemes = join(project, "xcshareddata", "xcschemes")
  await mkdir(schemes, { recursive: true, mode: 0o700 })
  await Promise.all([
    writeFile(join(root, "Driver.swift"), driverSource, { mode: 0o600 }),
    writeFile(join(project, "project.pbxproj"), projectSource, { mode: 0o600 }),
    writeFile(join(schemes, "Driver.xcscheme"), schemeSource, { mode: 0o600 }),
  ])
  signal.throwIfAborted()
  const build = xcode(
    [
      "build-for-testing",
      "-project",
      project,
      "-scheme",
      "Driver",
      "-configuration",
      "Release",
      "-sdk",
      "iphonesimulator",
      "-destination",
      "generic/platform=iOS Simulator",
      "-derivedDataPath",
      join(root, "DerivedData"),
      "ARCHS=" + (process.arch === "arm64" ? "arm64" : "x86_64"),
    ],
    root,
  )
  const cancel = () => void build.stop()
  signal.addEventListener("abort", cancel, { once: true })
  try {
    const code = await build.closed
    signal.throwIfAborted()
    if (code !== 0)
      throw new Error("Xcode could not build the simulator XCTest driver (exit " + code + "). " + unavailable)
  } finally {
    signal.removeEventListener("abort", cancel)
  }
  const plans = (await readdir(built)).filter((p) => p.endsWith(".xctestrun"))
  if (plans.length !== 1) throw new Error("Xcode did not produce a unique XCTest run configuration.")
  await writeFile(marker, plans[0], { mode: 0o600 })
  return join(built, plans[0])
}

// Compilation is device-independent. Cancel a caller's wait, but let an overlapping
// Live/Capture request use the same bounded build. No device work starts in this promise.
const builds = new Map<string, Promise<string>>()
async function products(signal: AbortSignal) {
  const sdk = await sdkPath(signal)
  if (!sdk) throw new Error(unavailable)
  let task = builds.get(sdk)
  if (!task) {
    task = buildProducts(sdk, AbortSignal.timeout(120_000)).finally(() => builds.delete(sdk))
    builds.set(sdk, task)
  }
  signal.throwIfAborted()
  return new Promise<string>((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    signal.addEventListener("abort", cancel, { once: true })
    void task.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel))
  })
}

async function checkBooted(udid: string, signal: AbortSignal) {
  const list: { devices: Record<string, { udid: string; state: string; isAvailable: boolean }[]> } = JSON.parse(
    await tool("/usr/bin/xcrun", ["simctl", "list", "devices", "booted", "--json"], signal),
  )
  const device = Object.entries(list.devices).find(
    ([runtime, items]) =>
      runtime.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-") &&
      items.some((d) => d.udid.toUpperCase() === udid && d.state === "Booted" && d.isAvailable),
  )
  if (!device) throw new Error("Select a booted iOS simulator.")
  return device[0]
}

async function bundleIDs(udid: string, signal: AbortSignal) {
  const plist = await tool("/usr/bin/xcrun", ["simctl", "listapps", udid], signal)
  const apps: Record<string, { ApplicationType?: string }> = JSON.parse(
    await tool("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", "-"], signal, plist),
  )
  // XCTest can inspect running applications by bundle ID without activating them.
  return [
    ...Object.keys(apps)
      .filter((id) => id !== "com.apple.springboard" && !id.endsWith(".xctrunner"))
      .sort((a, b) => Number(apps[b].ApplicationType === "User") - Number(apps[a].ApplicationType === "User")),
    "com.apple.springboard",
  ]
}

async function terminateRunner(udid: string, signal: AbortSignal) {
  try {
    await tool("/usr/bin/xcrun", ["simctl", "terminate", udid, runnerID], signal)
  } catch (error) {
    signal.throwIfAborted()
    // Apple's simctl returns ESRCH when this specific runner has already exited.
    if ((error as { code?: number }).code === 3) return
    throw new Error("Could not confirm termination of the previous simulator XCTest runner.")
  }
}

async function start(udid: string, signal: AbortSignal) {
  const plan = await products(signal)
  const lease = await acquireDevice(udid, signal)
  let work: string | undefined
  let mailbox: string | undefined
  let installed: { apps: string[]; until: number } | undefined
  let child: ReturnType<typeof xcode> | undefined
  let idle: ReturnType<typeof setTimeout> | undefined
  const lifetime = new AbortController()
  const run = randomUUID()
  let registered = false
  let cleanup: Promise<void> | undefined
  function stop(): Promise<void> {
    if (cleanup) return cleanup
    clearTimeout(idle)
    lifetime.abort(new Error("XCTest runner closed."))
    cleanup = (async () => {
      try {
        // An unclaimed operation must disappear before stopping the runner. A claimed input
        // may already have reached UIKit; its caller will see a failure and we never reissue it.
        if (mailbox) {
          rmSync(join(mailbox, "request.json"), { force: true })
          if (existsSync(mailbox)) writeFileSync(join(mailbox, "stop"), "", { mode: 0o600 })
        }
        if (registered && mailbox) {
          const ready = join(mailbox, "ready.json")
          const until = performance.now() + 600
          while (existsSync(ready) && performance.now() < until) await delay(25)
          // Swift removes ready only after leaving its command loop. A claimed input may
          // still be executing. Terminate our runner before giving another host the device.
          if (existsSync(ready)) await terminateRunner(udid, AbortSignal.timeout(20_000))
          await rm(lease.runnerMarker, { force: true })
        }
      } finally {
        await child?.stop()
        if (mailbox) await rm(mailbox, { recursive: true, force: true }).catch(() => {})
        if (work) await rm(work, { recursive: true, force: true }).catch(() => {})
        await lease.release()
        if (active.get(udid)?.run === run) active.delete(udid)
        process.off("beforeExit", finish)
      }
    })()
    return cleanup
  }
  const finish = () => void stop().catch(() => {})
  async function handover() {
    const after = idle
    if (after && !lifetime.signal.aborted && (await lease.waiting()) && idle === after) finish()
  }
  let startup: AbortSignal | undefined
  try {
    lease.onWait(() => void handover().catch(finish))
    const runtime = await checkBooted(udid, signal)
    if (existsSync(lease.runnerMarker)) {
      // Recover a runner left behind by a crashed host under the same per-device lock.
      await terminateRunner(udid, signal)
      await rm(lease.runnerMarker)
    }
    work = await mkdtemp(join(tmpdir(), "opencode-xctest-"))
    signal.throwIfAborted()
    child = xcode(
      [
        "test-without-building",
        "-xctestrun",
        plan,
        "-destination",
        "platform=iOS Simulator,id=" + udid,
        "-parallel-testing-enabled",
        "NO",
        "-only-testing:Driver/InspectorDriver/testServe",
        "-test-timeouts-enabled",
        "NO",
        "-collect-test-diagnostics",
        "never",
        "-derivedDataPath",
        join(work, "DerivedData"),
        "-resultBundlePath",
        join(work, "Run.xcresult"),
      ],
      work,
      run,
    )
    void child.closed.then(finish)
    process.once("beforeExit", finish)
    startup = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(90_000)])
    let path: string | undefined
    let discoverAt = 0
    for (;;) {
      startup.throwIfAborted()
      if (Date.now() >= discoverAt) {
        const container = await tool(
          "/usr/bin/xcrun",
          ["simctl", "get_app_container", udid, runnerID, "data"],
          startup,
        ).catch(() => undefined)
        path =
          container && isAbsolute(container)
            ? join(container, "Library", "Caches", "OpenCodeInspector", run)
            : undefined
        discoverAt = Date.now() + (path ? 2000 : 400)
      }
      if (path && (await packet(join(path, "ready.json"), startup))?.run === run) {
        mailbox = path
        break
      }
      await delay(100, undefined, { signal: startup })
    }
    startup.throwIfAborted()
    writeFileSync(lease.runnerMarker, run, { mode: 0o600, flag: "wx" })
    registered = true
    child.child.unref()
    return {
      run,
      runtime,
      lifetime,
      stop,
      pause() {
        clearTimeout(idle)
        idle = undefined
      },
      async rest() {
        idle = setTimeout(finish, 20_000)
        idle.unref()
        // Observe contenders before accepting another local operation, even under continuous Watch.
        await handover().catch(finish)
      },
      async request(command: Command, cancel: AbortSignal, issue: () => AbortSignal) {
        const dir = mailbox!
        if (
          command.op === "orientation" ||
          (command.op === "action" && command.action.type === "key" && command.action.key === "Home")
        ) {
          return exchange(dir, run, command, [], cancel)
        }
        const cached = installed && installed.until > Date.now()
        if (!cached) installed = { apps: await bundleIDs(udid, cancel), until: Date.now() + 5_000 }
        try {
          return await exchange(dir, run, command, installed!.apps, issue())
        } catch (error) {
          if (!(error instanceof DriverFailure) || !error.missingForeground) throw error
          installed = undefined
          // An application may have been installed since the cached list. A read is safe
          // to repeat on fresh discovery. An input gets exactly one attempt.
          if (!cached || command.op !== "hierarchy") throw error
          installed = { apps: await bundleIDs(udid, cancel), until: Date.now() + 5_000 }
          return exchange(dir, run, command, installed.apps, issue())
        }
      },
    }
  } catch (error) {
    const exited = lifetime.signal.aborted
    const timedOut = startup?.aborted
    await stop()
    signal.throwIfAborted()
    if (exited) throw new Error("Xcode exited before the simulator XCTest runner became ready.")
    if (timedOut) throw new Error("The simulator XCTest runner did not become ready within 90 seconds.")
    throw error
  }
}

async function call(target: string, command: Command, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!uuid.test(target)) throw new Error("Select a simulator by its UDID.")
  const udid = target.toUpperCase()
  let other
  while ((other = inUse.get(udid))) {
    await once(other, "released", { signal })
    signal.throwIfAborted()
  }
  const busy = new EventTarget()
  inUse.set(udid, busy)
  let runner = active.get(udid)
  try {
    if (runner?.lifetime.signal.aborted) {
      await runner.stop()
      runner = undefined
    }
    if (!runner) {
      runner = await start(udid, AbortSignal.any([signal, AbortSignal.timeout(240_000)]))
      active.set(udid, runner)
    }
    return await runXCTestCommand(runner, command, signal)
  } finally {
    inUse.delete(udid)
    busy.dispatchEvent(new Event("released"))
  }
}

// The caller holds the device slot until the exchange has drained or the runner has stopped.
export async function runXCTestCommand(
  runner: Pick<Awaited<ReturnType<typeof start>>, "pause" | "request" | "rest" | "stop" | "lifetime" | "runtime">,
  command: Command,
  signal: AbortSignal,
) {
  runner.pause()
  const hard = AbortSignal.any([runner.lifetime.signal, AbortSignal.timeout(120_000)])
  const cancel = AbortSignal.any([signal, hard])
  let timer: ReturnType<typeof setTimeout> | undefined
  // On iOS 27.2 the next touch needs this same XCTest runner. Let a superseded
  // Interact prefetch drain like a quick tree read instead of forcing a cold start.
  const quick =
    command.op === "hierarchy" &&
    command.detail === "quick" &&
    (!command.screenshot || /^com\.apple\.CoreSimulator\.SimRuntime\.iOS-27-2(?:-|$)/.test(runner.runtime))
  const drain = new AbortController()
  const abort = () => {
    if (signal.reason?.name === "TimeoutError") drain.abort(signal.reason)
    else timer = setTimeout(() => drain.abort(signal.reason), 150)
  }
  // App discovery and retries use the original cancellation signal. Only the
  // mailbox read may finish after its observer leaves, never past a hard deadline.
  let issued = false
  const issue = () => {
    if (!quick) return cancel
    cancel.throwIfAborted()
    issued = true
    signal.addEventListener("abort", abort, { once: true })
    return AbortSignal.any([hard, drain.signal])
  }

  let value
  try {
    value = await runner.request(command, cancel, issue)
    if (quick) hard.throwIfAborted()
    await runner.rest()
  } catch (error) {
    // Cancelling app discovery before the first quick read leaves no mailbox reply to drain.
    const unissued = quick && !issued && signal.aborted && !hard.aborted && signal.reason?.name !== "TimeoutError"
    if (unissued || (error instanceof DriverFailure && !cancel.aborted)) await runner.rest()
    else await runner.stop()
    signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", abort)
  }
  if (quick) signal.throwIfAborted()
  return value
}

function view(root: unknown): View {
  if (
    !root ||
    typeof root !== "object" ||
    !("attributes" in root) ||
    typeof root.attributes !== "object" ||
    !root.attributes
  )
    throw new Error("XCTest returned no accessibility hierarchy.")
  return root as View
}

export async function nativeHierarchy(
  udid: string,
  signal: AbortSignal,
  detail: "quick" | "full" = "full",
): Promise<View> {
  return view((await call(udid, { op: "hierarchy", detail }, signal)).result)
}

export async function nativeSnapshot(
  udid: string,
  signal: AbortSignal,
  detail: "quick" | "full" = "full",
): Promise<{ root: View; png: Buffer }> {
  const { result, png } = await call(udid, { op: "hierarchy", detail, screenshot: true }, signal)
  if (!png) throw new Error("XCTest did not return the captured screenshot.")
  return { root: view(result), png }
}

export async function nativeAction(udid: string, action: typeof IosSimulator.Action.Type, signal: AbortSignal) {
  await call(udid, { op: "action", action }, signal)
}

export async function nativeOrientation(udid: string, value: Orientation, signal = new AbortController().signal) {
  await call(udid, { op: "orientation", value }, signal)
}
