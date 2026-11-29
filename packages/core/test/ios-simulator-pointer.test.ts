import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { IosSimulatorPointer } from "@opencode/schema/ios-simulator-pointer"
import { Schema } from "effect"
import { idbPointer, invalidateSimulatorPointer } from "../src/ios-simulator-idb"
import { forgetPointerGeometry, pointerGeometry, recordPointerGeometry } from "../src/ios-simulator-pointer"

const udid = crypto.randomUUID().toUpperCase()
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
    expect(await idbPointer(invalid, new AbortController().signal)).toEqual({ status: "rejected" })
  await expect(idbPointer(input, AbortSignal.abort())).rejects.toHaveProperty("name", "AbortError")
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
    const geometry = recordPointerGeometry(device!, "UI Orientation: Portrait", 393, 852)!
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
    const packet = { ...input, udid: device!, gesture: crypto.randomUUID(), geometry, x: 140, y: 350 }
    const before = (await rows()).length
    try {
      expect((await idbPointer(packet, signal)).status).toBe("accepted")
      await observed(before, "began", 140)
      expect((await idbPointer({ ...packet, gesture: crypto.randomUUID() }, signal)).status).toBe("rejected")
      expect((await idbPointer({ ...packet, sequence: 1, phase: "move", x: 220 }, signal)).status).toBe("accepted")
      await observed(before, "moved", 220)
      expect((await rows()).slice(before).some((r) => r.phase === "ended")).toBe(false)
      // No more HTTP messages: the worker's lease must release at the last position.
      await observed(before, "ended", 220)
      expect((await idbPointer({ ...packet, sequence: 2, phase: "up" }, signal)).status).toBe("rejected")
      const next = { ...packet, gesture: crypto.randomUUID(), x: 175 }
      expect((await idbPointer(next, signal)).status).toBe("accepted")
      await observed(before, "began", 175)
      await invalidateSimulatorPointer(device!)
      await observed(before, "ended", 175)
      expect((await idbPointer({ ...next, sequence: 1, phase: "move" }, signal)).status).toBe("rejected")
    } finally {
      await invalidateSimulatorPointer(device!)
    }
  },
  15000,
)
