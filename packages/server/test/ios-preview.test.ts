import { expect } from "bun:test"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { Effect, Schema } from "effect"
import { OpenCode } from "@opencode/client/promise"
import { IosSimulator } from "@opencode/schema/ios-simulator"
import type { IosPreview } from "@opencode/schema/ios-preview"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const udid = process.env.IOS_PREVIEW_TEST_UDID
const bundleId = process.env.IOS_PREVIEW_TEST_BUNDLE
const directory = process.env.IOS_PREVIEW_TEST_DIRECTORY

// Supply a dedicated booted simulator with the SDK Demo installed. Only this fixture app is relaunched.
if (udid && bundleId && directory)
  it.live(
    "authenticated previews require app opt-in, restore UIKit edits, and cannot verify a temporary rebuild",
    Effect.gen(function* () {
      const config = yield* tmpdirScoped()
      const handler = yield* ServerFetch.make({
        config: { directory: config.path, project: false, claude: false },
        password: "test",
        database: { path: ":memory:" },
        fs: { filewatcher: false },
        models: { fetch: false },
      })
      const client = OpenCode.make({
        baseUrl: "http://opencode.local",
        headers: { authorization: "Basic " + btoa("opencode:test") },
        fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
          preconnect: fetch.preconnect,
        }),
      })
      yield* Effect.promise(async () => {
        const session = (effect: "allow" | "deny") =>
          client.session.create({
            location: { directory },
            permissions: [{ action: "ios_preview", resource: "*", effect }],
          })
        const [owner, other, denied] = await Promise.all([session("allow"), session("allow"), session("deny")])
        const simctl = (...args: string[]) =>
          execFileSync("/usr/bin/xcrun", ["simctl", ...args], { encoding: "utf8", timeout: 20000 }).trim()
        const cache = join(simctl("get_app_container", udid, bundleId, "data"), "Library/Caches/OpenCodeInspector")
        const read = async () =>
          Schema.decodeUnknownSync(IosSimulator.RuntimeExport)(await Bun.file(join(cache, "v1.json")).json())
        async function until(check: () => Promise<boolean>) {
          const end = Date.now() + 20000
          while (!(await check())) {
            if (Date.now() > end) throw Error("Timed out waiting for fixture state")
            await Bun.sleep(80)
          }
        }
        const relaunch = async (enabled: boolean) => {
          const prior = (await read().catch(() => undefined))?.refresh?.sessionId
          const launched = simctl(
            "launch",
            "--terminate-running-process",
            udid,
            bundleId,
            "--export-inspector",
            ...(enabled ? ["--enable-inspector-preview"] : []),
          )
          await until(async () => {
            const snap = await read().catch(() => undefined)
            return !!snap?.refresh && snap.refresh.sessionId !== prior && snap.previewEnabled === enabled
          })
          return Number(launched.split(":").at(-1)?.trim())
        }
        const mapping = () =>
          client.experimental.iosSimulator.sourceMap({
            sessionID: owner.id,
            udid,
            bundleId,
            identifier: "demo.badge",
            capture: "fresh",
          })
        await relaunch(false)
        const off = await mapping()
        const api = client.experimental.iosPreview
        await expect(
          api.run({
            sessionID: owner.id,
            udid,
            bundleId,
            buildId: off.build!.id,
            runtimeSessionId: off.runtimeSessionId!,
            command: { action: "reset" },
          }),
        ).rejects.toThrow(/not enabled/)
        const pid = await relaunch(true)
        const before = await mapping()
        const base = { udid, bundleId, buildId: before.build!.id, runtimeSessionId: before.runtimeSessionId! }
        const run = (command: IosPreview.Target["command"], sessionID = owner.id) =>
          api.run({ ...base, sessionID, command })
        const badge = before.matches.find((m) => m.constraintDetails?.some((e) => e.identifier === "demo.width"))!
        const edge = badge.constraintDetails!.find((e) => e.identifier === "demo.width")!
        const targetId = badge.instanceId!
        const measured = async () => {
          const snap = await read()
          const node = snap.nodes.find((n) => n.instanceId === targetId)!
          return { snap, node, width: node.layoutConstraints!.find((e) => e.id === edge.id)! }
        }
        const width = edge.constant + 18
        await expect(run({ action: "reset" }, denied.id)).rejects.toThrow(/denied/i)
        await expect(
          api.run({
            ...base,
            runtimeSessionId: crypto.randomUUID(),
            sessionID: owner.id,
            command: { action: "reset" },
          }),
        ).rejects.toThrow(/changed/)
        await expect(
          run({ action: "apply", field: "alpha", targetId: crypto.randomUUID(), value: 0.25 }),
        ).rejects.toThrow(/absent/)
        try {
          const applied = await run({ action: "apply", field: "constant", targetId: edge.id, value: width })
          expect(applied.editId).toBe(applied.nonce)
          const changed = await measured()
          expect(changed.snap.previewActive).toBe(true)
          expect(changed.node.frame.width).toBe(width)
          await expect(run({ action: "reset" }, other.id)).rejects.toThrow(/another session/i)
          const submitted = await client.experimental.iosReview.submit({
            sessionID: owner.id,
            comments: [
              {
                id: "preview-width",
                udid,
                bundleId,
                identifier: "demo.badge",
                target: "constraint:demo.width:constant",
                title: "Width",
                note: "Verify committed width",
                expected: { value: width },
                screen: before.screen,
                capturedAt: before.capturedAt,
              },
            ],
          })
          const verified = await client.experimental.iosReview.mutate({
            sessionID: owner.id,
            id: "preview-width",
            revision: submitted.comments[0]!.revision,
            action: { type: "verify" },
          })
          expect(verified.comments[0]?.status).toBe("CANNOT_VERIFY")
          expect(verified.comments[0]?.verification?.reason).toMatch(/preview/i)
          const priority = await run({ action: "apply", field: "priority", targetId: edge.id, value: 750 })
          expect((await measured()).width.priority).toBe(750)
          await expect(run({ action: "undo", editId: applied.nonce })).rejects.toThrow(/most recent/)
          const undone = await run({ action: "undo", editId: priority.nonce })
          expect(undone.editId).toBe(applied.nonce)
          expect((await measured()).width.priority).toBe(edge.priority)
          await run({ action: "apply", field: "isEnabled", targetId, value: false })
          await run({ action: "apply", field: "alpha", targetId, value: 0.25 })
          await run({ action: "apply", field: "isHidden", targetId, value: true })
          const controls = (await measured()).node
          expect(controls.properties?.isEnabled).toBe(false)
          expect(controls.appearance).toMatchObject({ alpha: 0.25, isHidden: true })
          await run({ action: "reset" })
          const restored = await measured()
          expect(restored.snap.previewActive).toBe(false)
          expect(restored.width.constant).toBe(edge.constant)
          expect(restored.node.properties?.isEnabled).toBe(badge.properties?.isEnabled)
          expect(restored.node.appearance).toEqual(badge.appearance)
          await run({ action: "apply", field: "constant", targetId: edge.id, value: width, leaseSeconds: 1 })
          await until(async () => !(await measured()).snap.previewActive)
          expect((await measured()).width.constant).toBe(edge.constant)

          // Pause only the fixture process to cancel after publication but before UIKit acknowledges.
          expect(Number.isInteger(pid) && pid > 1).toBe(true)
          process.kill(pid, "SIGSTOP")
          const controller = new AbortController()
          try {
            const old = (await Bun.file(join(cache, "preview-request.json")).json()).nonce
            const pending = api
              .run(
                { ...base, sessionID: owner.id, command: { action: "apply", field: "alpha", targetId, value: 0.1 } },
                { signal: controller.signal },
              )
              .then(
                () => undefined,
                (e) => e,
              )
            await until(async () => (await Bun.file(join(cache, "preview-request.json")).json()).nonce !== old)
            controller.abort()
            expect(await pending).toBeDefined()
            await until(
              async () => (await Bun.file(join(cache, "preview-request.json")).json()).command.action === "undo",
            )
          } finally {
            controller.abort()
            process.kill(pid, "SIGCONT")
          }
          expect((await mapping()).previewActive).toBe(false)
        } finally {
          await run({ action: "reset" })
        }
      })
    }),
    180000,
  )
