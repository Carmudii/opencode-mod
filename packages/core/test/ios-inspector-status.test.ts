import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { copyFile, mkdir, mkdtemp, open, realpath, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inspectorRuntimeActive, inspectorStatus } from "../src/ios-inspector-status"

test("rejects an unscoped device and propagates cancellation", async () => {
  expect(await inspectorStatus("booted", "com.example.sample", new AbortController().signal)).toEqual({
    state: "unknown",
  })
  await expect(
    inspectorStatus("booted", "com.example.sample", AbortSignal.abort(new Error("cancelled"))),
  ).rejects.toThrow("cancelled")
})

test.skipIf(process.platform !== "darwin")(
  "ties a frame-free SDK header to this installation and running watcher",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "inspector-status-")))
    const app = join(root, "Sample.app")
    const mailbox = join(root, "Library/Caches/OpenCodeInspector")
    const target = join(app, "Sample")
    const header = join(mailbox, "view-scene-info.json")
    const signal = AbortSignal.timeout(30000)
    const active = () => inspectorRuntimeActive(app, root, "com.example.sample", "build", signal)
    await mkdir(mailbox, { recursive: true })
    await mkdir(app)
    await copyFile("/bin/sleep", target)
    await writeFile(
      join(app, "Info.plist"),
      '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Sample</string></dict></plist>',
    )
    const directory = await open(mailbox)
    const launch = (watch: boolean) =>
      spawn(target, ["30"], { stdio: ["ignore", "ignore", "ignore", watch ? directory.fd : "ignore"] })
    let child = launch(true)
    const stop = async () => {
      const exited = once(child, "exit")
      child.kill()
      await exited
    }
    try {
      await once(child, "spawn")
      const payload = {
        bundleId: "com.example.sample",
        build: { id: "build" },
        refresh: { sessionId: crypto.randomUUID(), inspectionFrame: true },
      }
      expect(await active()).toBeUndefined()
      await writeFile(header, JSON.stringify(payload))
      const expected = { state: "active", buildId: "build", runtimeSessionId: payload.refresh.sessionId } as const
      expect(await active()).toEqual(expected)
      for (const fps of [30, 60, 120] as const) {
        await writeFile(
          header,
          JSON.stringify({ ...payload, refresh: { ...payload.refresh, inspectionFrameTargetFPS: fps } }),
        )
        expect(await active()).toEqual(fps === 120 ? expected : { ...expected, targetFPS: fps })
      }
      expect(await inspectorRuntimeActive(app, root, "com.example.other", "build", signal)).toBeUndefined()
      expect(await inspectorRuntimeActive(app, root, "com.example.sample", "old-build", signal)).toBeUndefined()
      await utimes(header, 1, 1)
      expect(await active()).toBeUndefined()
      await writeFile(header, JSON.stringify(payload))
      await stop()
      expect(await active()).toBeUndefined()
      // Reinstall with identical build ID and start normally, leaving the old mailbox intact.
      await rm(target)
      await copyFile("/bin/sleep", target)
      child = launch(false)
      await once(child, "spawn")
      expect(await active()).toBeUndefined()
    } finally {
      if (child.exitCode === null && child.signalCode === null) await stop()
      await directory.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  35000,
)
