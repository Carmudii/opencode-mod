import { expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { arch } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { Effect } from "effect"
import { simulatorAction } from "../src/ios-simulator"
import { nativeAction } from "../src/ios-simulator-xctest"
import { tmpdir } from "./fixture/tmpdir"

const run = promisify(execFile)
const tap = { type: "tap", x: 180, y: 104 } as const

test("refuses ambiguous targets and pre-cancelled input before opening a driver", async () => {
  await expect(nativeAction("booted", tap, new AbortController().signal)).rejects.toThrow("UDID")
  await expect(nativeAction("booted", tap, AbortSignal.abort())).rejects.toHaveProperty("name", "AbortError")
})

// Opt in with a disposable booted iPhone in portrait. The fixture has no dependencies.
const udid = process.env.IOS_SIMULATOR_INPUT_TEST_UDID
test.skipIf(!udid)(
  "delivers warm taps exactly once, types literal text and cancels queued input",
  async () => {
    await using directory = await tmpdir()
    const device = udid!
    const bundle = "org.opencode.input.t" + crypto.randomUUID().replaceAll("-", "")
    const app = join(directory.path, "Probe.app")
    await mkdir(app)
    const sdk = (await run("xcrun", ["--sdk", "iphonesimulator", "--show-sdk-path"])).stdout.trim()
    await run("xcrun", [
      "--sdk",
      "iphonesimulator",
      "swiftc",
      "-parse-as-library",
      "-target",
      (arch() === "arm64" ? "arm64" : "x86_64") + "-apple-ios15.0-simulator",
      "-sdk",
      sdk,
      join(import.meta.dir, "fixture/ios-input-latency.swift"),
      "-o",
      join(app, "Probe"),
    ])
    await writeFile(
      join(app, "Info.plist"),
      `<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundle}</string><key>CFBundleExecutable</key><string>Probe</string>
<key>CFBundleName</key><string>Probe</string><key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string><key>CFBundleShortVersionString</key><string>1.0</string>
<key>UILaunchScreen</key><dict/></dict></plist>`,
    )
    await run("codesign", ["-s", "-", app])
    const simctl = (...args: string[]) => run("xcrun", ["simctl", ...args])
    await simctl("install", device, app)
    try {
      await simctl("launch", device, bundle)
      const data = (await simctl("get_app_container", device, bundle, "data")).stdout.trim()
      const observed = async (count: number, text = "", swipes?: number, holds?: number) => {
        const deadline = Date.now() + 5000
        while (Date.now() < deadline) {
          const json = await readFile(join(data, "Documents/observed.json"), "utf8").catch(() => "{}")
          const state = JSON.parse(json)
          if (
            state.count === String(count) &&
            state.text === text &&
            (swipes === undefined || state.swipes === String(swipes)) &&
            (holds === undefined || state.holds === String(holds))
          )
            return
          await Bun.sleep(20)
        }
        throw new Error("Timed out waiting for fixture state " + count)
      }
      await observed(0)
      const signal = new AbortController().signal
      expect(await nativeAction(device, tap, signal)).toBeUndefined()
      await observed(1)
      const durations: number[] = []
      for (let i = 0; i < 5; i++) {
        const t = performance.now()
        await Effect.runPromise(simulatorAction({ udid: device, action: tap }))
        durations.push(performance.now() - t)
      }
      await observed(6)
      console.info("Simulator warm tap p50 (ms)", Math.round(durations.toSorted((a, b) => a - b)[2]))
      const hold = nativeAction(device, { type: "longPress", x: 35, y: 260 }, signal)
      const abort = new AbortController()
      const skipped = nativeAction(device, tap, abort.signal)
      abort.abort()
      await expect(skipped).rejects.toHaveProperty("name", "AbortError")
      expect(await hold).toBeUndefined()
      expect(await nativeAction(device, tap, signal)).toBeUndefined()
      await observed(7)
      expect(
        await nativeAction(
          device,
          { type: "swipe", fromX: 30, fromY: 300, toX: 240, toY: 300, durationMs: 180 },
          signal,
        ),
      ).toBeUndefined()
      await observed(7, "", 1, 1)
      const cancelActive = new AbortController()
      const activeHold = nativeAction(device, { type: "longPress", x: 35, y: 260 }, cancelActive.signal)
      await observed(7, "", 1, 2)
      cancelActive.abort()
      await expect(activeHold).rejects.toHaveProperty("name", "AbortError")
      expect(await nativeAction(device, { type: "tap", x: 180, y: 200 }, signal)).toBeUndefined()
      const text = "test123"
      expect(await nativeAction(device, { type: "inputText", text }, signal)).toBeUndefined()
      await observed(7, text)
      const key = (key: "ArrowLeft" | "Backspace" | "Delete") =>
        Effect.runPromise(simulatorAction({ udid: device, action: { type: "key", key } }))
      expect(await key("ArrowLeft")).toEqual({ ok: true })
      expect(await key("Backspace")).toEqual({ ok: true })
      await observed(7, "test13")
      expect(await nativeAction(device, { type: "inputText", text: "Z" }, signal)).toBeUndefined()
      await observed(7, "test1Z3")
      expect(await key("Delete")).toEqual({ ok: true })
      await observed(7, "test1Z")
    } finally {
      await simctl("uninstall", device, bundle)
    }
  },
  90000,
)
