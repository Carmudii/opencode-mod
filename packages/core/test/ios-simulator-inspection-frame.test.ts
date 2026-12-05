import { expect, test } from "bun:test"
import { copyFile, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  inspectionFrameReader,
  installedInspectionBuild,
  writeInspectionLease,
} from "../src/ios-simulator-inspection-frame"

test("publishes a short runtime-bound lease only inside the app mailbox", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspector-lease-"))
  try {
    const mailbox = join(root, "Library/Caches/OpenCodeInspector")
    await mkdir(mailbox, { recursive: true })
    const lease = {
      version: 1,
      sessionId: "runtime",
      buildId: "build",
      bundleId: "com.example.test",
      expiresAt: Date.now() / 1000 + 4,
    }
    await writeInspectionLease(root, lease, new AbortController().signal)
    expect(JSON.parse(await readFile(join(mailbox, "inspection-lease.json"), "utf8"))).toEqual(lease)
    await rm(mailbox, { recursive: true })
    await symlink(tmpdir(), mailbox)
    await expect(writeInspectionLease(root, lease, new AbortController().signal)).rejects.toThrow()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("concurrent readers share installation and lease, return the newest atomic JPEG + nodes and reject regressions", async () => {
  const container = await realpath(await mkdtemp(join(tmpdir(), "inspection-frames-")))
  const box = join(container, "Library/Caches/OpenCodeInspector")
  const input = { udid: "A", bundleId: "com.example.test" }
  const signal = new AbortController().signal
  const jpg = await readFile(new URL("./fixture/ios-simulator-fade/frame.jpg", import.meta.url))
  const bounds = { x: 0, y: 0, width: 120, height: 260 }
  const node = {
    instanceId: "view",
    path: [0],
    className: "UIWindow",
    bounds,
    siblingIndex: 0,
    zPosition: 0,
    hidden: false,
    alpha: 1,
    clipsToBounds: true,
    clip: [
      { x: 0, y: 3 },
      { x: 3, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ],
  }
  const header = {
    bundleId: input.bundleId,
    build: { id: "build" },
    refresh: { inspectionFrame: true, sessionId: "runtime" },
  }
  const packet = {
    version: 1,
    sequence: 1,
    bundleId: input.bundleId,
    buildId: "build",
    runtimeSessionId: "runtime",
    screen: { width: 120, height: 260 },
    pixelWidth: 120,
    pixelHeight: 260,
    image: "data:image/jpeg;base64," + jpg.toString("base64"),
    nodes: [node],
  }
  async function publish(overrides = {}) {
    await writeFile(
      join(box, "draft"),
      JSON.stringify({ ...packet, capturedAt: new Date().toISOString(), ...overrides }),
    )
    await rename(join(box, "draft"), join(box, "inspection-latest.json"))
  }
  let resolutions = 0
  const reader = inspectionFrameReader(async () => {
    if (++resolutions > 1) await delay(350)
    return { container, buildId: "build", sessionId: "runtime" }
  })
  try {
    await mkdir(box, { recursive: true })
    await writeFile(join(box, "view-scene-info.json"), JSON.stringify(header))
    const stop = new AbortController()
    const canceled = reader(container, input, stop.signal)
    const pending = reader(container, input, signal)
    stop.abort()
    await expect(canceled).rejects.toHaveProperty("name", "AbortError")
    for (let i = 0; i < 100; i++) {
      if (await Bun.file(join(box, "inspection-lease.json")).exists()) break
      await delay(5)
    }
    await publish()
    expect(await pending).toMatchObject({ kind: "frame", cursor: "runtime:1", image: packet.image, nodes: [node] })
    const fresh = reader(container, { ...input, fresh: true }, signal)
    await delay(40)
    await publish({ sequence: 2 })
    expect(await fresh).toMatchObject({ kind: "frame", cursor: "runtime:2" })
    expect(await reader(container, { ...input, fresh: true }, signal)).toEqual({ kind: "unavailable" })
    await publish({ sequence: 3 })
    expect(await reader(container, { ...input, after: "runtime:1" }, signal)).toMatchObject({
      kind: "frame",
      cursor: "runtime:3",
    })
    expect(await reader(container, { ...input, after: "runtime:3" }, signal)).toEqual({
      kind: "idle",
      cursor: "runtime:3",
    })
    for (const bad of [
      { sequence: 2 },
      { sequence: 4, capturedAt: "2000-01-01T00:00:00.000Z" },
      { sequence: 4, runtimeSessionId: "other" },
      { sequence: 4, pixelWidth: 259 },
      { sequence: 4, nodes: [node, node] },
      { sequence: 4, nodes: [{ ...node, path: [1], siblingIndex: 0 }] },
      { sequence: 4, nodes: [node, { ...node, path: [0, 0], instanceId: "child", parentId: "missing" }] },
    ]) {
      await publish(bad)
      expect(await reader(container, input, signal)).toEqual({ kind: "unavailable" })
    }
    // Keep publishing across the old five-second installation cache boundary.
    let producing = true
    let sequence = 5
    const producer = (async () => {
      while (producing) {
        await publish({ sequence: sequence++ })
        await delay(25)
      }
    })()
    try {
      const until = performance.now() + 5200
      let cursor = "runtime:3"
      while (performance.now() < until) {
        const response = await reader(container, { ...input, after: cursor }, signal)
        expect(response.kind).toBe("frame")
        if (response.kind === "frame") cursor = response.cursor
      }
      expect(resolutions).toBe(1)
    } finally {
      producing = false
      await producer
    }
    const held = Promise.withResolvers<void>()
    let leaseTime = Date.now()
    let writers = 0
    let aborted = false
    const slow = inspectionFrameReader(
      async () => ({ container, buildId: "build", sessionId: "runtime" }),
      async (_, __, signal) => {
        writers++
        if (writers === 1) return
        signal.addEventListener(
          "abort",
          () => {
            aborted = true
            held.reject(signal.reason)
          },
          { once: true },
        )
        await held.promise
      },
      () => leaseTime,
    )
    const initial = slow(container, input, signal)
    await delay(20)
    await publish({ sequence: sequence++ })
    expect((await initial).kind).toBe("frame")
    leaseTime += 2050
    try {
      for (let i = 0; i < 3; i++) {
        await publish({ sequence: sequence++ })
        const next = slow(container, input, signal)
        expect(await Promise.race([next.then((value) => value.kind), delay(1000, "blocked")])).toBe("frame")
      }
      expect(writers).toBe(2)
      leaseTime += 2000
      await publish({ sequence: sequence++ })
      const stop = new AbortController()
      const expired = slow(container, input, stop.signal)
      expect(await Promise.race([expired.then((value) => value.kind), delay(80, "waiting")])).toBe("waiting")
      stop.abort()
      await expect(expired).rejects.toHaveProperty("name", "AbortError")
      expect(aborted).toBe(true)
      expect(writers).toBe(2)
    } finally {
      held.resolve()
    }
    await writeFile(join(box, "view-scene-info.json"), JSON.stringify({ ...header, refresh: { sessionId: "runtime" } }))
    expect(await reader(container, input, signal)).toEqual({ kind: "unavailable" })
    expect(resolutions).toBe(1)
  } finally {
    await rm(container, { recursive: true, force: true })
  }
}, 22000)

test("an immediate reconnect retries an installation lookup canceled by its only reader", async () => {
  const started = Promise.withResolvers<void>()
  let attempts = 0
  const reader = inspectionFrameReader(async (_, __, signal) => {
    if (++attempts > 1) return
    started.resolve()
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
  })
  const controller = new AbortController()
  const input = { udid: "A", bundleId: "com.example.test" }
  const first = reader("/tmp", input, controller.signal)
  await started.promise
  controller.abort()
  const second = reader("/tmp", input, new AbortController().signal)
  await expect(first).rejects.toHaveProperty("name", "AbortError")
  expect(await second).toEqual({ kind: "unavailable" })
  expect(attempts).toBe(2)
})

test.skipIf(process.platform !== "darwin")(
  "accepts a sealed hardlinked installed resource and rejects a modified link",
  async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "inspection-seal-")))
    const app = join(directory, "Fixture.app")
    try {
      await mkdir(app)
      await copyFile("/usr/bin/true", join(app, "Fixture"))
      await writeFile(
        join(app, "Info.plist"),
        '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.fixture</string><key>CFBundleExecutable</key><string>Fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>',
      )
      const manifest = join(directory, "shared.json")
      await writeFile(manifest, JSON.stringify({ build: { id: "fixture-build" }, entries: [] }))
      await link(manifest, join(app, "InspectorEvidence.json"))
      execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", app], { stdio: "pipe" })
      const signal = new AbortController().signal
      expect(await installedInspectionBuild(app, signal)).toBe("fixture-build")
      await writeFile(manifest, JSON.stringify({ build: { id: "replacement" }, entries: [] }))
      await expect(installedInspectionBuild(app, signal)).rejects.toThrow()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
)
