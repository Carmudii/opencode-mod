import assert from "node:assert/strict"
import { readFile, unlink, rmdir } from "node:fs/promises"
import { dirname } from "node:path"
import { test } from "node:test"
import { Effect } from "effect"
import { sourceMap } from "../src/ios-simulator-source"
import { simulatorFrame } from "../src/ios-simulator-frame"
import { supportsMaestroOrientation } from "../src/ios-simulator-maestro"
import { simulatorSystemCapabilities, simulatorSystemCommand, systemCommandSchema } from "../src/ios-simulator-system"

test("rejects ambiguous selectors and malformed commands", async () => {
  await assert.rejects(simulatorSystemCapabilities("booted"))
  for (const command of [
    { action: "erase" },
    { action: "spawn", args: ["sh"] },
    { action: "launch", bundleId: "--console" },
    { action: "appearance", value: "auto" },
    { action: "openUrl", url: "invalid" },
    { action: "statusBar" },
    { action: "statusBar", time: "24:00" },
    { action: "statusBar", batteryLevel: 101 },
    { action: "location", latitude: 91, longitude: 0 },
    { action: "screenshot", path: "/tmp/override" },
    { action: "video", seconds: 0 },
    { action: "video", seconds: 31 },
  ])
    assert.equal(systemCommandSchema.safeParse(command).success, false, JSON.stringify(command))
})

test("cancels system commands before simulator discovery", async () => {
  const signal = AbortSignal.abort()
  const udid = "00000000-0000-4000-8000-000000000001"
  await assert.rejects(simulatorSystemCapabilities(udid, signal), { name: "AbortError" })
  await assert.rejects(simulatorSystemCommand(udid, { action: "listApps" }, signal), { name: "AbortError" })
})

test("accepts zero and empty values with defined simulator semantics", () => {
  for (const command of [
    { action: "statusBar", time: "00:00", batteryLevel: 0 },
    { action: "pasteboardWrite", text: "" },
    { action: "location", latitude: -90, longitude: 180 },
    { action: "openUrl", url: "myapp://page" },
  ])
    assert.deepEqual(systemCommandSchema.parse(command), command)
})

const udid = process.env.IOS_SIMULATOR_SYSTEM_TEST_UDID
test("discovers a booted device, lists apps and captures its screen", { skip: !udid }, async () => {
  assert.ok(udid)
  const caps = await simulatorSystemCapabilities(udid)
  assert.ok(caps.listApps && caps.screenshot && caps.video)
  assert.equal(caps.orientation, await supportsMaestroOrientation())
  if (!caps.orientation)
    await assert.rejects(simulatorSystemCommand(udid, { action: "orientation", value: "portrait" }), /Unsupported/)
  assert.match((await simulatorSystemCommand(udid, { action: "listApps" })).text ?? "", /CFBundleIdentifier/)
  for (const command of [{ action: "screenshot" }, { action: "video", seconds: 1 }] as const) {
    const { path } = await simulatorSystemCommand(udid, command)
    assert.ok(path)
    try {
      const bytes = await readFile(path)
      if (command.action === "screenshot") assert.equal(bytes.subarray(1, 4).toString(), "PNG")
      else assert.equal(bytes.subarray(4, 8).toString(), "ftyp")
    } finally {
      await unlink(path)
      await rmdir(dirname(path))
    }
  }
})

// Opt in only with an isolated portrait simulator displaying the instrumented, rotation-capable fixture.
const rotationDevice = process.env.IOS_SIMULATOR_ROTATION_TEST_UDID
const fixtureBundle = process.env.IOS_SIMULATOR_ROTATION_TEST_BUNDLE
if (rotationDevice && fixtureBundle)
  test("rotates and restores the selected device using its app scene and native frame", async () => {
    const udid = rotationDevice
    async function measure() {
      const mapped = await Effect.runPromise(
        sourceMap(process.cwd(), { udid, bundleId: fixtureBundle!, identifier: "demo.badge", capture: "fresh" }),
      )
      const frame = await Effect.runPromise(simulatorFrame(udid))
      assert.ok(mapped.screen)
      return {
        orientation: mapped.screen.interfaceOrientation,
        width: mapped.screen.width,
        height: mapped.screen.height,
        pixelWidth: frame.pixelWidth,
        pixelHeight: frame.pixelHeight,
      }
    }
    const before = await measure()
    assert.equal(before.orientation, "portrait")
    assert.ok(before.height > before.width)
    assert.ok((await simulatorSystemCapabilities(udid)).orientation)
    try {
      for (const value of ["landscapeLeft", "landscapeRight"] as const) {
        await simulatorSystemCommand(udid, { action: "orientation", value })
        const after = await measure()
        console.log("Measured orientation change", before, after)
        assert.equal(after.orientation, value)
        assert.equal(after.width, before.height)
        assert.equal(after.height, before.width)
        assert.equal(after.pixelWidth, before.pixelHeight)
        assert.equal(after.pixelHeight, before.pixelWidth)
      }
    } finally {
      await simulatorSystemCommand(udid, { action: "orientation", value: "portrait" })
      assert.deepEqual(await measure(), before)
    }
  })
