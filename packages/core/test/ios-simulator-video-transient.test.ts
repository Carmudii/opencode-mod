import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { invalidateSimulatorVideo, passiveVideo, type SimulatorFrame } from "../src/ios-simulator-video.js"

for (const scenario of ["recover", "mismatch", "expire", "cancel", "invalidate", "empty"] as const)
  test("warm ambiguous simulator packet: " + scenario, async () => {
    const dir = await mkdtemp(join(tmpdir(), "sim-transient-"))
    const executable = join(dir, "sender")
    const current = join(dir, "frame")
    const id = "00000000-0000-4000-8000-000000000002"
    const previous = process.env.OPENCODE_IOS_SIM_VIDEO
    const cancel = new AbortController()
    const delayed = Promise.withResolvers<SimulatorFrame>()
    try {
      const bmp = Buffer.alloc(54 + 240 * 120 * 3)
      bmp.write("BM")
      bmp.writeUInt32LE(bmp.length, 2)
      bmp.writeUInt32LE(54, 10)
      bmp.writeUInt32LE(40, 14)
      bmp.writeInt32LE(240, 18)
      bmp.writeInt32LE(120, 22)
      bmp.writeUInt16LE(1, 26)
      bmp.writeUInt16LE(24, 28)
      for (let y = 14; y < 70; y++) bmp.fill(255, 54 + (y * 240 + 12) * 3, 54 + (y * 240 + 110) * 3)
      const jpeg = await new Bun.Image(bmp).jpeg().buffer()
      const valid = await new Bun.Image(jpeg).resize(96, 48).jpeg().buffer()
      const wrong = await new Bun.Image(valid).rotate(180).jpeg().buffer()
      await writeFile(current, wrong)
      await writeFile(
        executable,
        "#!" +
          process.execPath +
          "\nimport {readFileSync} from 'node:fs';setInterval(()=>process.stdout.write(readFileSync(" +
          JSON.stringify(current) +
          ")),12)",
        { mode: 0o700 },
      )
      process.env.OPENCODE_IOS_SIM_VIDEO = executable
      const anchor = {
        image: "data:image/jpeg;base64," + jpeg.toString("base64"),
        pixelWidth: 240,
        pixelHeight: 120,
        logicalWidth: 120,
        logicalHeight: 60,
        capturedAt: new Date().toISOString(),
      }
      const started = Promise.withResolvers<void>()
      let calls = 0
      const read = () =>
        passiveVideo(
          id,
          async () => {
            if (++calls === 1) return anchor
            started.resolve()
            return delayed.promise
          },
          cancel.signal,
        )
      expect(await read()).toEqual(anchor)
      // Confirm the warm reader has actually received and accepted a native packet.
      await writeFile(current, valid)
      const until = Date.now() + 2000
      // Startup may briefly have no packet. Use the same measured still for warmup.
      while ((await passiveVideo(id, async () => anchor, cancel.signal))?.pixelWidth !== 96) {
        if (Date.now() > until) throw Error("sender failed to warm")
        await Bun.sleep(15)
      }
      await writeFile(current, wrong)
      let pending = read()
      while (true) {
        const outcome = await Promise.race([started.promise.then(() => "started"), pending.then(() => "native")])
        if (outcome === "started") break
        await Bun.sleep(15)
        pending = read()
      }
      const fallback = { ...anchor, capturedAt: new Date().toISOString() }
      if (scenario === "recover") {
        await writeFile(current, valid)
        // A watchdog releases the authoritative still on the broken implementation.
        const timer = setTimeout(() => delayed.resolve(fallback), 1000)
        try {
          const result = await pending
          expect(result?.pixelWidth).toBe(96)
          expect(result?.reference?.capturedAt).toBe(anchor.capturedAt)
        } finally {
          clearTimeout(timer)
        }
      } else if (scenario === "invalidate") {
        invalidateSimulatorVideo(id)
        await expect(pending).rejects.toThrow()
      } else if (scenario === "cancel") {
        cancel.abort(Error("canceled"))
        await expect(pending).rejects.toThrow("canceled")
      } else {
        if (scenario === "expire") {
          const now = Date.now
          try {
            Date.now = () => now() + 5000
            await writeFile(current, valid)
            await Bun.sleep(120)
          } finally {
            Date.now = now
          }
        } else {
          if (scenario === "empty") await writeFile(current, Buffer.alloc(0))
          await Bun.sleep(120)
        }
        delayed.resolve(fallback)
        expect(await pending).toEqual(fallback)
      }
      expect(calls).toBe(2)
    } finally {
      invalidateSimulatorVideo(id)
      delayed.reject(Error("fixture closed"))
      void delayed.promise.catch(() => {})
      if (previous === undefined) delete process.env.OPENCODE_IOS_SIM_VIDEO
      else process.env.OPENCODE_IOS_SIM_VIDEO = previous
      await rm(dir, { recursive: true, force: true })
    }
  })
