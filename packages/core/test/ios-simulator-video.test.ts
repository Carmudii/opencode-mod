import { expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { Effect } from "effect"
import { simulatorFrame } from "../src/ios-simulator-frame.js"
import {
  invalidateSimulatorVideo,
  measuredReference,
  liveVideo,
  passiveVideo,
  VideoPackets,
} from "../src/ios-simulator-video.js"
import { upright, videoGrid } from "../src/ios-simulator-video-orientation.js"
import { simulatorToolEnvironment } from "../src/ios-simulator-xcode.js"

test.skipIf(process.platform !== "darwin" || !simulatorToolEnvironment().DEVELOPER_DIR)(
  "the built-in encoder maps one physical IOSurface landmark to all four UI orientations",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "sim-video-orientation-"))
    const run = promisify(execFile)
    const scope = { cwd: dir, env: simulatorToolEnvironment() }
    try {
      const fixture = join(import.meta.dir, "fixture", "ios-simulator-video-surface.m")
      await run(
        "/usr/bin/xcrun",
        [
          "--sdk",
          "macosx",
          "clang",
          "-fobjc-arc",
          fixture,
          "-o",
          "orientation",
          "-framework",
          "Foundation",
          "-framework",
          "CoreGraphics",
          "-framework",
          "CoreImage",
          "-framework",
          "ImageIO",
          "-framework",
          "IOSurface",
        ],
        scope,
      )
      await run(join(dir, "orientation"), [], scope)
      const positions = [
        [0.18, 0.23],
        [0.82, 0.77],
        [0.77, 0.18],
        [0.23, 0.82],
      ] as const
      for (const [index, [x, y]] of positions.entries()) {
        const grid = await videoGrid(await readFile(join(dir, `${index + 1}.jpg`)))
        expect([grid.width, grid.height]).toEqual(index < 2 ? [240, 480] : [480, 240])
        const offset = (Math.floor(24 * y) * 24 + Math.floor(24 * x)) * 3
        expect(grid.rgb[offset]).toBeGreaterThan(225)
        expect(grid.rgb[offset + 1]).toBeLessThan(25)
        expect(grid.rgb[offset + 2]).toBeLessThan(25)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
  60_000,
)

// Opt in with an explicit disposable simulator running an animated, asymmetric fixture.
const videoDevice = process.env.IOS_SIMULATOR_VIDEO_TEST_UDID
test.skipIf(!videoDevice || process.platform !== "darwin")(
  "Xcode alone delivers changed, calibrated native JPEGs from the selected fixture",
  async () => {
    const udid = videoDevice!.toUpperCase()
    const override = process.env.OPENCODE_IOS_SIM_VIDEO
    delete process.env.OPENCODE_IOS_SIM_VIDEO
    const signal = AbortSignal.timeout(20_000)
    const still = (cancel: AbortSignal) => Effect.runPromise(simulatorFrame(udid), { signal: cancel })
    try {
      const measured = await still(signal)
      const width = Math.round(measured.pixelWidth * 0.4)
      const height = Math.round(measured.pixelHeight * 0.4)
      let cursor: string | undefined
      let first: Buffer | undefined
      let confirmed = false
      let changed = false
      while (!changed || !confirmed) {
        const next = await liveVideo(udid, still, cursor, signal, "responsive")
        if (next.kind === "idle") continue
        expect(next.cursor).not.toBe(cursor)
        cursor = next.cursor
        if (next.pixelWidth !== width || next.pixelHeight !== height) continue
        confirmed ||= !!next.reference
        const grid = await videoGrid(Buffer.from(next.image.slice(next.image.indexOf(",") + 1), "base64"))
        expect([grid.width, grid.height]).toEqual([width, height])
        const previous = (first ??= grid.rgb)
        changed ||= grid.rgb.some((value, i) => Math.abs(value - previous[i]!) > 24)
      }
    } finally {
      invalidateSimulatorVideo(udid)
      if (override !== undefined) process.env.OPENCODE_IOS_SIM_VIDEO = override
    }
  },
  25_000,
)

test("fragmented video packets discard junk, emit consecutive frames and reject oversized partial frames", () => {
  const parser = new VideoPackets()
  const result: Buffer[] = []
  for (const chunk of [
    [0, 255],
    [216, 1, 255],
    [217, 255, 216, 2, 255, 217, 1, 2],
  ])
    parser.push(Buffer.from(chunk), (v) => result.push(v))
  expect(result.map((v) => [...v])).toEqual([
    [255, 216, 1, 255, 217],
    [255, 216, 2, 255, 217],
  ])
  expect(() => parser.push(Buffer.concat([Buffer.from([255, 216]), Buffer.alloc(2 * 1024 * 1024)]), () => {})).toThrow(
    /Incomplete/,
  )
})

async function fixtureImage(tone = 255) {
  // An off-centre, asymmetric white block over black in a 24-bit BMP.
  const w = 240,
    h = 120,
    bmp = Buffer.alloc(54 + w * h * 3)
  bmp.write("BM")
  bmp.writeUInt32LE(bmp.length, 2)
  bmp.writeUInt32LE(54, 10)
  bmp.writeUInt32LE(40, 14)
  bmp.writeInt32LE(w, 18)
  bmp.writeInt32LE(h, 22)
  bmp.writeUInt16LE(1, 26)
  bmp.writeUInt16LE(24, 28)
  for (let y = 14; y < 70; y++) bmp.fill(tone, 54 + (y * w + 12) * 3, 54 + (y * w + 110) * 3)
  return new Bun.Image(bmp).jpeg().buffer()
}

test("video orientation guard accepts the upright scaled frame and rejects rotation, symmetry and swapped geometry", async () => {
  const image = await fixtureImage()
  const anchor = await videoGrid(image)
  const native = await new Bun.Image(image).resize(96, 48).jpeg().buffer()
  expect(upright(anchor, await videoGrid(native))).toBe(true)
  for (const degrees of [90, 180, 270])
    expect(upright(anchor, await videoGrid(await new Bun.Image(native).rotate(degrees).jpeg().buffer()))).toBe(false)
  const blank = Buffer.alloc(anchor.rgb.length)
  expect(upright({ ...anchor, rgb: blank }, { width: 96, height: 48, rgb: blank })).toBe(false)
})

const id = "00000000-0000-4000-8000-000000000001"

async function withHelper(body: string, run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "ios-frame-helper-"))
  const helper = join(dir, "sim-video")
  const previous = process.env.OPENCODE_IOS_SIM_VIDEO
  try {
    await writeFile(
      helper,
      "#!" +
        process.execPath +
        "\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(" +
        JSON.stringify(join(dir, "pid")) +
        ",String(process.pid));\n" +
        body,
    )
    await chmod(helper, 0o700)
    process.env.OPENCODE_IOS_SIM_VIDEO = helper
    await run(dir)
  } finally {
    invalidateSimulatorVideo(id)
    if (previous === undefined) delete process.env.OPENCODE_IOS_SIM_VIDEO
    else process.env.OPENCODE_IOS_SIM_VIDEO = previous
    await rm(dir, { recursive: true, force: true })
  }
}
async function waitFor(check: () => Promise<boolean>, ms = 2000) {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error("Timed out waiting for simulator test helper")
    await Bun.sleep(20)
  }
}
function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const noImage = async () => ({ image: "", pixelWidth: 1, pixelHeight: 1, capturedAt: new Date().toISOString() })

test("an explicit video sender receives the selected device and the sim-video argument contract", async () => {
  await withHelper(
    `const path=require("node:path").join(__dirname,"args");
     writeFileSync(path+".tmp",JSON.stringify(process.argv.slice(2)));
     require("node:fs").renameSync(path+".tmp",path);setInterval(()=>{},1000)`,
    async (dir) => {
      await passiveVideo(id, noImage, new AbortController().signal)
      const path = join(dir, "args")
      await waitFor(() => Bun.file(path).exists())
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual([
        "stream",
        "--set",
        join(homedir(), "Library/Developer/CoreSimulator/Devices"),
        "--udid",
        id,
        "--fps",
        "30",
        "--scale",
        "0.4",
        "--encoding",
        "mjpeg",
        "-",
      ])
    },
  )
})

test("invalidation during sender lookup cancels cold startup before it touches the device", async () => {
  await withHelper("setInterval(()=>{},1000)", async (dir) => {
    const pending = passiveVideo(id, noImage, new AbortController().signal)
    invalidateSimulatorVideo(id)
    await expect(pending).rejects.toThrow()
    expect(await Bun.file(join(dir, "pid")).exists()).toBe(false)
  })
})

test("the last canceled request terminates its helper and screenshot; a second waiting client survives the first abort", async () => {
  await withHelper("setInterval(()=>{},1000)", async (dir) => {
    const a = new AbortController(),
      b = new AbortController()
    let canceled = false
    const hold = (signal: AbortSignal) =>
      new Promise<never>((_, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            canceled = true
            reject(signal.reason)
          },
          { once: true },
        ),
      )
    const first = passiveVideo(id, hold, a.signal)
    const second = passiveVideo(id, hold, b.signal)
    await waitFor(() => Bun.file(join(dir, "pid")).exists())
    const pid = Number(await readFile(join(dir, "pid"), "utf8"))
    a.abort(Error("first canceled"))
    await expect(first).rejects.toThrow("first canceled")
    expect(alive(pid)).toBe(true)
    expect(canceled).toBe(false)
    b.abort(Error("second canceled"))
    await expect(second).rejects.toThrow("second canceled")
    expect(canceled).toBe(true)
    await waitFor(async () => !alive(pid))
  })
})

test("failed native sender returns control to the still fallback, and idle native senders exit", async () => {
  await withHelper("process.exit(1)", async (dir) => {
    await passiveVideo(id, noImage, new AbortController().signal)
    await waitFor(() => Bun.file(join(dir, "pid")).exists())
    await waitFor(async () => (await passiveVideo(id, noImage, new AbortController().signal)) === undefined)
  })
  await withHelper("setInterval(()=>{},1000)", async (dir) => {
    await passiveVideo(id, noImage, new AbortController().signal)
    await waitFor(() => Bun.file(join(dir, "pid")).exists())
    const pid = Number(await readFile(join(dir, "pid"), "utf8"))
    await waitFor(async () => !alive(pid), 6500)
  })
}, 10000)

test("calibrated and passive entry points reject a device alias before starting capture", async () => {
  for (const mode of ["calibrated", "passive"] as const)
    await expect(Effect.runPromise(simulatorFrame("booted", mode))).rejects.toThrow(/UDID/)
})

test("invalidation prevents an in-flight still from reauthorizing the old reader", async () => {
  await withHelper("setInterval(()=>{},1000)", async (dir) => {
    const deferred = Promise.withResolvers<Awaited<ReturnType<typeof noImage>>>()
    const pending = passiveVideo(id, () => deferred.promise, new AbortController().signal)
    await waitFor(() => Bun.file(join(dir, "pid")).exists())
    const pid = Number(await readFile(join(dir, "pid"), "utf8"))
    invalidateSimulatorVideo(id)
    deferred.resolve(await noImage())
    await expect(pending).rejects.toThrow()
    await waitFor(async () => !alive(pid))
  })
})

test("reader capacity is shared across devices, never reusing another device's fallback", async () => {
  const ids = [1, 2, 3, 4, 5].map((n) => id.slice(0, -1) + n)
  await withHelper("setInterval(()=>{},1000)", async () => {
    try {
      for (const udid of ids.slice(0, 4)) {
        const still = { ...(await noImage()), image: udid }
        expect(await passiveVideo(udid, async () => still, new AbortController().signal)).toEqual(still)
      }
      expect(await passiveVideo(ids[4], noImage, new AbortController().signal)).toBeUndefined()
      invalidateSimulatorVideo(ids[1])
      expect(await passiveVideo(ids[4], noImage, new AbortController().signal)).toBeDefined()
    } finally {
      for (const udid of ids) invalidateSimulatorVideo(udid)
    }
  })
})

test("a failed authoritative capture disables the reader and preserves the original error", async () => {
  await withHelper("setInterval(()=>{},1000)", async () => {
    const fail = async () => {
      throw new Error("Selected simulator disappeared")
    }
    await expect(passiveVideo(id, fail, new AbortController().signal)).rejects.toThrow("Selected simulator disappeared")
    expect(await passiveVideo(id, noImage, new AbortController().signal)).toBeUndefined()
  })
})

test("upright packets retain the measured still's full resolution and capture identity", async () => {
  const jpeg = await fixtureImage()
  const native = await new Bun.Image(jpeg).resize(96, 48).jpeg().buffer()
  await withHelper(
    `setInterval(()=>process.stdout.write(Buffer.from('${native.toString("base64")}','base64')),20)`,
    async () => {
      const capturedAt = new Date().toISOString()
      const still = {
        image: "data:image/jpeg;base64," + jpeg.toString("base64"),
        pixelWidth: 240,
        pixelHeight: 120,
        logicalWidth: 120,
        logicalHeight: 60,
        capturedAt,
      }
      const read = () => passiveVideo(id, async () => still, new AbortController().signal)
      await read()
      let firstPacketAt: string | undefined
      await waitFor(async () => {
        const frame = await read()
        if (frame?.pixelWidth !== 96) return false
        if (!firstPacketAt) firstPacketAt = frame.capturedAt
        // The encoder repeats these exact bytes, but each new packet has its own arrival time.
        if (frame.capturedAt === firstPacketAt) return false
        expect(frame.image).toBe("data:image/jpeg;base64," + native.toString("base64"))
        expect(frame).toHaveProperty("reference", { pixelWidth: 240, pixelHeight: 120, capturedAt })
        expect(frame).not.toHaveProperty("logicalWidth")
        return true
      })
      invalidateSimulatorVideo(id)
      expect(await passiveVideo(id, noImage, new AbortController().signal)).not.toHaveProperty("reference")
    },
  )
})

test("standalone still references require current measured geometry", async () => {
  const frame = await noImage()
  expect(measuredReference(frame)).toBeUndefined()
  const measured = { ...frame, logicalWidth: 1, logicalHeight: 1 }
  expect(measuredReference(measured)).toEqual({ pixelWidth: 1, pixelHeight: 1, capturedAt: frame.capturedAt })
  for (const capturedAt of [
    "invalid",
    new Date(Date.now() - 5000).toISOString(),
    new Date(Date.now() + 5000).toISOString(),
  ])
    expect(measuredReference({ ...measured, capturedAt })).toBeUndefined()
})

test("sparse orientation requires matching asymmetric app content and an independent distant landmark", async () => {
  // Use equal coarse backgrounds so this exercises the sparse guard alone. Coordinates
  // are in the decoded 96×96 thumbnail; all four candidates keep the same frame geometry.
  type Mark = [number, number, number, number]
  const label: Mark = [36, 12, 11, 2]
  const indicator: Mark = [34, 93, 26, 1]
  const markGrid = (marks: Mark[], rotation = 0, noisy = false) => {
    const detail = Buffer.alloc(96 * 96 * 3, 250)
    const paint = (x: number, y: number) => {
      for (let r = 0; r < rotation; r++) [x, y] = [95 - y, x]
      detail.fill(45, (y * 96 + x) * 3, (y * 96 + x) * 3 + 3)
    }
    for (const [x, y, w, h] of marks) for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) paint(i, j)
    if (noisy) for (let y = 1; y < 96; y += 4) for (let x = 1 + (y % 3); x < 96; x += 5) paint(x, y)
    return { rgb: Buffer.alloc(24 * 24 * 3, 250), sparse: { color: [250, 250, 250], detail } }
  }
  const match = (a: ReturnType<typeof markGrid>, b = a) =>
    upright({ ...a, width: 1000, height: 2000 }, { ...b, width: 400, height: 800 })
  const marks = [label, indicator]
  const reference = markGrid(marks)
  expect(match(reference, markGrid([[36, 12, 12, 2], indicator]))).toBe(true)
  for (const r of [1, 2, 3]) expect(match(reference, markGrid(marks, r))).toBe(false)
  // Same chrome and title, but a new panel in the content area.
  expect(match(reference, markGrid([...marks, [30, 54, 15, 5]]))).toBe(false)
  expect(match(reference, markGrid([indicator, [58, 30, 11, 2]]))).toBe(false)
  for (const only of [[label], [indicator], []]) expect(match(markGrid(only))).toBe(false)
  expect(match(markGrid([], 0, true))).toBe(false)
  expect(match(markGrid([...marks, [49, 82, 11, 2], [36, 2, 26, 1]]))).toBe(false)
})

test("encoded sparse JPEGs reject added perimeter UI despite matching title and home indicator", async () => {
  type Rect = [number, number, number, number]
  const jpeg = async (extra: Rect[], scale: number, labelTone = 40) => {
    const w = 480,
      h = 960
    const bmp = Buffer.alloc(54 + w * h * 3)
    bmp.write("BM")
    bmp.writeUInt32LE(bmp.length, 2)
    bmp.writeUInt32LE(54, 10)
    bmp.writeUInt32LE(40, 14)
    bmp.writeInt32LE(w, 18)
    bmp.writeInt32LE(-h, 22)
    bmp.writeUInt16LE(1, 26)
    bmp.writeUInt16LE(24, 28)
    bmp.fill(250, 54)
    const marks: Rect[] = [[36, 12, 11, 2], [34, 93, 26, 1], ...extra]
    for (const [index, [x, y, width, height]] of marks.entries())
      for (let row = y * 10; row < (y + height) * 10; row++)
        bmp.fill(index === 0 ? labelTone : 40, 54 + (row * w + x * 5) * 3, 54 + (row * w + (x + width) * 5) * 3)
    return videoGrid(
      await new Bun.Image(bmp)
        .resize(w * scale, h * scale)
        .jpeg()
        .buffer(),
    )
  }
  const reference = await jpeg([], 1)
  expect(upright(reference, await jpeg([], 0.4))).toBe(true)
  expect(upright(reference, await jpeg([], 0.4, 180))).toBe(true)
  for (const tone of [245, 250]) expect(upright(reference, await jpeg([], 0.4, tone))).toBe(false)
  const extraBody: Rect = [60, 30, 10, 2]
  expect(upright(reference, await jpeg([extraBody], 0.4, 180))).toBe(false)
  expect(upright(await jpeg([extraBody], 1), await jpeg([], 0.4, 180))).toBe(false)
  for (const rect of [
    [1, 10, 6, 77],
    [9, 1, 77, 6],
    [1, 10, 2, 77],
    [9, 1, 77, 2],
  ] satisfies Rect[]) {
    const changed = await jpeg([rect], 0.4)
    expect(upright(reference, changed)).toBe(false)
  }
})

test("a real UIKit counter remains identifiable during its highlight fade", async () => {
  // Simulator still and MJPEG packet from the counter fixture (different digits).
  // The native packet was captured 305 ms after tap; both JPEGs are downsampled.
  const grid = async (name: string) =>
    videoGrid(await readFile(join(import.meta.dir, "fixture/ios-simulator-fade", name)))
  expect(upright(await grid("still.jpg"), await grid("frame.jpg"))).toBe(true)
})

test("change-driven requests share verified packets, heartbeat without pixels, and wake on autonomous changes", async () => {
  const jpeg = await fixtureImage()
  const still = {
    image: "data:image/jpeg;base64," + jpeg.toString("base64"),
    pixelWidth: 240,
    pixelHeight: 120,
    logicalWidth: 120,
    logicalHeight: 60,
  }
  const native = await new Bun.Image(jpeg).resize(96, 48).jpeg().buffer()
  const changed = await new Bun.Image(await fixtureImage(225)).resize(96, 48).jpeg().buffer()
  const rotated = await new Bun.Image(changed).rotate(180).jpeg().buffer()
  await withHelper(
    `const fs=require("fs");setInterval(()=>process.stdout.write(fs.readFileSync(require("path").join(__dirname,"jpeg"))),20)`,
    async (dir) => {
      const path = join(dir, "jpeg")
      await writeFile(path, native)
      const getStill = async () => ({ ...still, capturedAt: new Date().toISOString() })
      const a = new AbortController(),
        b = new AbortController()
      const read = (after?: string, signal = a.signal) => liveVideo(id, getStill, after, signal)
      let cursor = ""
      await waitFor(async () => {
        const f = await read()
        cursor = f.cursor
        return f.kind === "frame" && f.pixelWidth === 96
      })
      expect(await read(cursor)).toEqual({ kind: "idle", cursor })
      const pending = read(cursor, b.signal)
      const next = read(cursor)
      b.abort(new Error("client closed"))
      await expect(pending).rejects.toThrow("client closed")
      await writeFile(path, changed)
      const f = await next
      expect(f.kind).toBe("frame")
      expect(f.cursor).not.toBe(cursor)
      if (f.kind !== "frame") throw new Error("Missing changed JPEG")
      expect(f.image).toBe("data:image/jpeg;base64," + changed.toString("base64"))
      expect(f).not.toHaveProperty("pointerGeometry")
      expect(f).not.toHaveProperty("logicalWidth")
      const transition = read(f.cursor)
      await writeFile(path, rotated)
      const safe = await transition
      expect(safe.kind).toBe("frame")
      if (safe.kind === "frame") expect(safe.image).toBe(still.image)
      invalidateSimulatorVideo(id)
      const restarted = await read(f.cursor)
      expect(restarted.cursor).not.toBe(f.cursor)
    },
  )
})

test.each(["Watch", "responsive"])(
  "%s publishes a full repaint while strict Interact waits for orientation proof",
  async (mode) => {
    const jpeg = await fixtureImage()
    const normal = await new Bun.Image(jpeg).resize(96, 48).jpeg().buffer()
    const fullRepaint = await new Bun.Image(jpeg).flop().jpeg().buffer()
    const repaint = await new Bun.Image(fullRepaint).resize(96, 48).jpeg().buffer()
    const receipt = () => ({
      image: "data:image/jpeg;base64," + jpeg.toString("base64"),
      pixelWidth: 240,
      pixelHeight: 120,
      logicalWidth: 120,
      logicalHeight: 60,
      pointerGeometry: "portrait",
      capturedAt: new Date().toISOString(),
    })
    await withHelper(
      `const fs=require("fs");setInterval(()=>process.stdout.write(fs.readFileSync(require("path").join(__dirname,"jpeg"))),20)`,
      async (dir) => {
        const path = join(dir, "jpeg")
        await writeFile(path, normal)
        const pending = Promise.withResolvers<ReturnType<typeof receipt>>()
        let hold = false
        const still = () => (hold ? pending.promise : Promise.resolve(receipt()))
        const cancel = new AbortController()
        const read = (visual: boolean, after?: string) =>
          liveVideo(id, still, after, cancel.signal, !visual ? "strict" : mode === "Watch" ? "watch" : "responsive")
        try {
          let watchCursor = "",
            interactCursor = ""
          await waitFor(async () => {
            const w = await read(true),
              i = await read(false)
            watchCursor = w.cursor
            interactCursor = i.cursor
            return w.kind === "frame" && i.kind === "frame" && w.pixelWidth === 96 && i.pixelWidth === 96
          })
          hold = true
          const watch = read(true, watchCursor)
          const interact = read(false, interactCursor)
          void interact.catch(() => {})
          await writeFile(path, repaint)
          const w = await watch
          expect(w.kind).toBe("frame")
          if (w.kind === "frame") {
            expect(w.image).toBe("data:image/jpeg;base64," + repaint.toString("base64"))
            expect(w).not.toHaveProperty("reference")
            expect(w).not.toHaveProperty("pointerGeometry")
          }
          const restored = mode === "responsive" ? read(true, w.cursor) : undefined
          const updated = { ...receipt(), image: "data:image/jpeg;base64," + fullRepaint.toString("base64") }
          pending.resolve(updated)
          const i = await interact
          expect(i.kind === "frame" && i.image).toBe(updated.image)
          const trusted = await restored
          if (trusted) {
            expect(trusted.kind).toBe("frame")
            expect(trusted.cursor).not.toBe(w.cursor)
            if (trusted.kind === "frame") {
              expect(trusted.reference?.capturedAt).toBe(updated.capturedAt)
              expect(trusted.image).toBe("data:image/jpeg;base64," + repaint.toString("base64"))
            }
          }
          const abort = read(true, trusted?.cursor ?? w.cursor)
          cancel.abort(new Error("Watch closed"))
          await expect(abort).rejects.toThrow("Watch closed")
        } finally {
          pending.resolve(receipt())
          cancel.abort()
        }
      },
    )
  },
)

test.each([0, 180])(
  "responsive display uses the packet present at calibration only when upright (%i°)",
  async (angle) => {
    const full = await fixtureImage()
    const scaled = new Bun.Image(full).resize(96, 48)
    const packet = await (angle ? scaled.rotate(angle) : scaled).jpeg().buffer()
    await withHelper(
      `const fs=require("node:fs"), path=require("node:path"); let sent=0;
     setInterval(()=>process.stdout.write(fs.readFileSync(path.join(__dirname,"jpeg")),()=>{
       if(++sent===3)fs.writeFileSync(path.join(__dirname,"sent"),"")
     }),16)`,
      async (dir) => {
        await writeFile(join(dir, "jpeg"), packet)
        const still = {
          image: "data:image/jpeg;base64," + full.toString("base64"),
          pixelWidth: 240,
          pixelHeight: 120,
          logicalWidth: 120,
          logicalHeight: 60,
          capturedAt: new Date().toISOString(),
        }
        const frame = await liveVideo(
          id,
          async () => {
            await waitFor(() => Bun.file(join(dir, "sent")).exists())
            return still
          },
          undefined,
          new AbortController().signal,
          "responsive",
        )
        expect(frame.kind).toBe("frame")
        if (frame.kind === "frame") {
          expect(frame.image).toBe(angle ? still.image : "data:image/jpeg;base64," + packet.toString("base64"))
          expect(frame.reference?.capturedAt).toBe(angle ? undefined : still.capturedAt)
        }
      },
    )
  },
)

test.each(["swapped size", "expired orientation"])("Watch reacquires calibration on %s", async (scenario) => {
  const still = await fixtureImage()
  const jpeg = await new Bun.Image(still).resize(96, 48).jpeg().buffer()
  const changed = await new Bun.Image(jpeg)
    .rotate(scenario === "swapped size" ? 90 : 180)
    .jpeg()
    .buffer()
  const receipt = () => ({
    image: "data:image/jpeg;base64," + still.toString("base64"),
    logicalWidth: 120,
    logicalHeight: 60,
    pixelWidth: 240,
    pixelHeight: 120,
    capturedAt: new Date().toISOString(),
  })
  await withHelper(
    `const fs=require("fs");setInterval(()=>process.stdout.write(fs.readFileSync(require("path").join(__dirname,"jpeg"))),20)`,
    async (dir) => {
      const path = join(dir, "jpeg")
      await writeFile(path, jpeg)
      const cancel = new AbortController(),
        called = Promise.withResolvers<void>(),
        held = Promise.withResolvers<ReturnType<typeof receipt>>()
      let block = false
      const read = (after?: string) =>
        liveVideo(
          id,
          async () => {
            if (!block) return receipt()
            called.resolve()
            return held.promise
          },
          after,
          cancel.signal,
          "watch",
        )
      let cursor = ""
      await waitFor(async () => {
        const f = await read()
        cursor = f.cursor
        return f.kind === "frame" && f.pixelWidth === 96
      })
      block = true
      const now = Date.now
      try {
        if (scenario === "expired orientation") Date.now = () => now() + 5000
        const pending = read(cursor)
        await writeFile(path, changed)
        expect(await Promise.race([called.promise.then(() => "recapture"), pending.then(() => "published")])).toBe(
          "recapture",
        )
        cancel.abort(Error("canceled while recalibrating"))
        await expect(pending).rejects.toThrow("canceled while recalibrating")
      } finally {
        Date.now = now
        held.resolve(receipt())
        cancel.abort()
      }
    },
  )
})
