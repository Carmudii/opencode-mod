import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { IosSimulatorPointer } from "@opencode/schema/ios-simulator-pointer"
import { Schema } from "effect"
import {
  invalidateNativePointer,
  nativeHardwareKey,
  nativePointer,
  nativePointerAvailable,
  nativeTouchSupported,
} from "../src/ios-simulator-native-pointer"
import { forgetPointerGeometry, pointerGeometry, recordPointerGeometry } from "../src/ios-simulator-pointer"

const udid = crypto.randomUUID().toUpperCase()

test("the attached runtime selects the touch transport before sending a press", () => {
  const hello = (runtime: string) => `${udid} com.apple.CoreSimulator.SimRuntime.iOS-${runtime}`
  expect(nativeTouchSupported(udid, hello("27-2"))).toBe(false)
  expect(nativeTouchSupported(udid, hello("27-2-1"))).toBe(false)
  expect(nativeTouchSupported(udid, hello("18-6"))).toBe(true)
  expect(nativeTouchSupported(udid, hello("27-1"))).toBe(true)
  expect(nativeTouchSupported(udid, hello("27-20"))).toBe(true)
  expect(() => nativeTouchSupported(crypto.randomUUID(), hello("18-6"))).toThrow()
  expect(() => nativeTouchSupported(udid, udid)).toThrow()
})

const input = {
  udid,
  gesture: crypto.randomUUID(),
  sequence: 0,
  phase: "down" as const,
  x: 20,
  y: 40,
  width: 393,
  height: 852,
}

test("a contact requires a measured explicit device and in-bounds logical points", async () => {
  const decode = Schema.decodeUnknownSync(IosSimulatorPointer.Input)
  expect(() => decode({ ...input, udid: "booted" })).toThrow()
  expect(() => decode({ ...input, x: 0.5 })).toThrow()
  for (const invalid of [input, { ...input, x: 393 }, { ...input, sequence: 1 }])
    expect(await nativePointer(invalid, new AbortController().signal)).toEqual({ status: "rejected" })
  await expect(nativePointer(input, AbortSignal.abort())).rejects.toHaveProperty("name", "AbortError")
  expect(await nativePointerAvailable("booted")).toBe(false)
  await expect(nativeHardwareKey("booted", "Delete", new AbortController().signal)).rejects.toThrow("UDID")
  await expect(nativeHardwareKey(udid, "Delete", AbortSignal.abort())).rejects.toHaveProperty("name", "AbortError")
})

test("scroll onset requires one calibrated axis and exactly 17 points before opening a contact", async () => {
  const decode = Schema.decodeUnknownSync(IosSimulatorPointer.Input)
  const geometry = recordPointerGeometry(udid, "UI Orientation: Portrait", 393, 852)!
  const onset = { ...input, geometry, phase: "scrollBegin" as const, scrollX: 37, scrollY: 40 }
  try {
    expect(decode(onset)).toEqual(onset)
    for (const invalid of [
      { ...onset, scrollY: 41 },
      { ...onset, scrollX: 36 },
      { ...input, geometry, phase: onset.phase },
      { ...onset, x: 389, scrollX: 406 },
      { ...onset, sequence: 1 },
      { ...onset, geometry: crypto.randomUUID() },
    ]) {
      expect(await nativePointer(invalid, new AbortController().signal)).toEqual({ status: "rejected" })
    }
  } finally {
    forgetPointerGeometry(udid)
  }
})

test("calibration survives same-device measurements and expires on an ambiguous or same-size rotated screen", () => {
  const token = recordPointerGeometry(udid, "UI Orientation: Landscape Left", 852, 393)!
  expect(recordPointerGeometry(udid, "UI Orientation: Landscape Left", 852, 393)).toBe(token)
  expect(pointerGeometry(crypto.randomUUID(), token, 852, 393)).toBeUndefined()
  expect(recordPointerGeometry(udid, "UI Orientation: Landscape Right", 852, 393)).not.toBe(token)
  expect(pointerGeometry(udid, token, 852, 393)).toBeUndefined()
  expect(recordPointerGeometry(udid, "UI Orientation: Ambiguous", 852, 393)).toBeUndefined()
  expect(recordPointerGeometry(udid, "UI Orientation: Portrait", 852, 393)).toBeUndefined()
  forgetPointerGeometry(udid)
})

// Run only against an explicitly supplied disposable UIKit touch recorder in portrait.
const device = process.env.IOS_SIMULATOR_POINTER_TEST_UDID
const log = process.env.IOS_SIMULATOR_POINTER_TEST_OBSERVATIONS
test.skipIf(!device || !log)(
  "UIKit receives movement while held and releases a disconnected or invalidated contact",
  async () => {
    const rows = async () =>
      (await readFile(log!, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((s) => JSON.parse(s) as { phase: string; x: number })
    async function observed(after: number, phase: string, x: number) {
      const deadline = performance.now() + 5000
      while (!(await rows()).slice(after).some((r) => r.phase === phase && Math.abs(r.x - x) < 2)) {
        if (performance.now() > deadline) throw Error("Missing UIKit touch " + phase)
        await Bun.sleep(10)
      }
    }
    const signal = new AbortController().signal
    const before = (await rows()).length
    try {
      expect(await nativePointerAvailable(device!, signal)).toBe(true)
      const geometry = recordPointerGeometry(device!, "UI Orientation: Portrait", 393, 852)!
      const packet = { ...input, udid: device!, gesture: crypto.randomUUID(), geometry, x: 140, y: 350 }
      expect((await nativePointer(packet, signal)).status).toBe("accepted")
      await observed(before, "began", 140)
      expect((await nativePointer({ ...packet, gesture: crypto.randomUUID() }, signal)).status).toBe("rejected")
      expect((await nativePointer({ ...packet, phase: "cancel", gesture: crypto.randomUUID() }, signal)).status).toBe(
        "rejected",
      )
      await expect(nativeHardwareKey(device!, "Delete", signal)).rejects.toThrow("Release")
      expect((await nativePointer({ ...packet, sequence: 1, phase: "move", x: 220 }, signal)).status).toBe("accepted")
      await observed(before, "moved", 220)
      expect((await rows()).slice(before).some((r) => r.phase === "ended")).toBe(false)
      // No more HTTP messages: the worker's lease must release at the last position.
      await observed(before, "ended", 220)
      expect((await nativePointer({ ...packet, sequence: 2, phase: "up" }, signal)).status).toBe("rejected")
      const tap = { ...packet, gesture: crypto.randomUUID(), x: 155 }
      expect((await nativePointer(tap, signal)).status).toBe("accepted")
      await observed(before, "began", 155)
      expect((await nativePointer({ ...tap, phase: "keepalive", sequence: 1 }, signal)).status).toBe("accepted")
      expect((await nativePointer({ ...tap, phase: "up", sequence: 2 }, signal)).status).toBe("accepted")
      await observed(before, "ended", 155)
      expect((await nativePointer(tap, signal)).status).toBe("rejected")

      const cancelled = { ...packet, gesture: crypto.randomUUID(), x: 165 }
      expect((await nativePointer(cancelled, signal)).status).toBe("accepted")
      const abort = new AbortController()
      const move = nativePointer({ ...cancelled, phase: "move", sequence: 1, x: 265 }, abort.signal)
      abort.abort()
      await expect(move).rejects.toHaveProperty("name", "AbortError")
      await observed(before, "ended", 165)

      const skipped = { ...packet, gesture: crypto.randomUUID(), x: 185 }
      expect((await nativePointer(skipped, signal)).status).toBe("accepted")
      expect((await nativePointer({ ...skipped, phase: "move", sequence: 2 }, signal)).status).toBe("rejected")
      await observed(before, "ended", 185)

      const next = { ...packet, gesture: crypto.randomUUID(), x: 175 }
      expect((await nativePointer(next, signal)).status).toBe("accepted")
      await observed(before, "began", 175)
      await invalidateNativePointer(device!)
      await observed(before, "ended", 175)
      expect((await nativePointer({ ...next, sequence: 1, phase: "move" }, signal)).status).toBe("rejected")
      const key = nativeHardwareKey(device!, "Delete", signal).catch((error: Error) => error.name)
      await invalidateNativePointer(device!)
      expect(await key).toBe("AbortError")
    } finally {
      await invalidateNativePointer(device!)
    }
  },
  15000,
)

// The disposable UIKit recorder writes its focused field's text and caret atomically.
const keyDevice = process.env.IOS_SIMULATOR_KEY_TEST_UDID
const keyState = process.env.IOS_SIMULATOR_KEY_TEST_STATE
test.skipIf(!keyDevice || !keyState)(
  "forward Delete removes the character after the caret and Backspace removes the one before it",
  async () => {
    const state = async () =>
      JSON.parse(await readFile(keyState!, "utf8")) as { first: string; field: string; fieldCaret: number }
    const signal = new AbortController().signal
    try {
      expect(await state()).toMatchObject({ first: "field", field: "ABCD", fieldCaret: 2 })
      for (const [key, field, fieldCaret] of [
        ["Delete", "ABD", 2],
        ["Backspace", "AD", 1],
        ["ArrowLeft", "AD", 0],
        ["ArrowRight", "AD", 1],
      ] as const) {
        expect(await nativeHardwareKey(keyDevice!, key, signal)).toBe(true)
        const deadline = performance.now() + 3000
        let actual = await state()
        while ((actual.field !== field || actual.fieldCaret !== fieldCaret) && performance.now() < deadline) {
          await Bun.sleep(15)
          actual = await state()
        }
        expect(actual).toMatchObject({ first: "field", field, fieldCaret })
      }
    } finally {
      await invalidateNativePointer(keyDevice!)
    }
  },
  20000,
)
