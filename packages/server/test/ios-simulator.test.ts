import { OpenCode } from "@opencode/client/promise"
import { expect } from "bun:test"
import { Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live(
  "authenticates simulator routes and rejects invalid control payloads",
  Effect.gen(function* () {
    const handler = yield* ServerFetch.make({
      password: "test",
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const request = (path: string, auth: boolean, body?: unknown) =>
      Effect.promise(() =>
        handler(
          new Request("http://opencode.local/api/experimental/ios-simulator/" + path, {
            method: body ? "POST" : "GET",
            headers: {
              ...(auth ? { authorization: "Basic " + btoa("opencode:test") } : {}),
              "content-type": "application/json",
            },
            body: body ? JSON.stringify(body) : undefined,
          }),
        ),
      )
    for (const path of [
      "devices",
      "frame?udid=any",
      "live-frame?udid=any",
      "live-frames?udid=any",
      "live-hierarchy?udid=any",
      "inspection-frames",
      "snapshot?udid=any",
      "capabilities?udid=any",
      "source-map",
    ])
      expect((yield* request(path, false)).status).toBe(401)
    for (const path of ["live-hierarchy?udid=any", "frame?udid=any&mode=invalid", "live-frame?udid=any", "snapshot?udid=any&detail=invalid", "snapshot?udid=any&detail=quick&allowFullFallback=invalid"])
      expect((yield* request(path, true)).status).toBe(400)
    for (const route of ["live-frame", "live-frames"]) {
      const conflict = yield* request(
        route + "?udid=00000000-0000-4000-8000-000000000000&visualOnly=true&responsive=true",
        true,
      )
      expect(conflict.status).toBe(400)
      expect(yield* Effect.promise(() => conflict.text())).toContain("Choose one live display mode")
    }
    expect((yield* request("live-frames?udid=any&visualOnly=true", true)).status).toBe(400)
    expect((yield* request("inspection-frames?udid=any&bundleId=test.inspector", true)).status).toBe(400)
    for (const [path, body] of [
      ["action", { udid: "device", action: { type: "tap", x: -2, y: 4 } }],
      ["system", { udid: "device", command: { action: "location", latitude: 100, longitude: 0 } }],
      ["view-scene", { udid: "device" }],
      ["view-scene", { udid: "device", bundleId: "test.inspector", sessionID: "ses_test", includeTextures: "false" }],
      ["inspection-frame", { udid: "device", bundleId: "test.inspector" }],
      ["inspection-frame", { udid: "device", bundleId: "test.inspector", sessionID: "ses_test", after: "" }],
      ["pointer", { udid: "device", phase: "move" }],
    ] as const) {
      expect((yield* request(path, false, body)).status).toBe(401)
      expect((yield* request(path, true, body)).status).toBe(400)
    }
    const absent = "00000000-0000-4000-8000-000000000000"
    const move = yield* request("pointer", true, {
      udid: absent,
      gesture: absent,
      phase: "move",
      sequence: 1,
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    })
    expect(move.status).toBe(200)
    expect(yield* Effect.promise(() => move.json())).toEqual({ status: "rejected" })
    if (process.platform === "darwin" && process.env.OPENCODE_TEST_SIMULATOR_UDID) {
      const udid = process.env.OPENCODE_TEST_SIMULATOR_UDID
      expect((yield* request("capabilities?udid=" + udid, true)).status).toBe(200)
      expect((yield* request("system", true, { udid, command: { action: "listApps" } })).status).toBe(200)
    }
  }),
  // Opt-in capability and app-list checks start several real simctl processes.
  process.env.OPENCODE_TEST_SIMULATOR_UDID ? 60000 : undefined,
)

const device = process.env.OPENCODE_TEST_SIMULATOR_UDID
if (device && process.platform === "darwin")
  it.live(
    "returns component ancestry and raw AX attributes through the generated snapshot client",
    Effect.gen(function* () {
      const handler = yield* ServerFetch.make({
        password: "test",
        database: { path: ":memory:" },
        models: { fetch: false },
        fs: { filewatcher: false },
      })
      const client = OpenCode.make({
        baseUrl: "http://opencode.local",
        headers: { authorization: "Basic " + btoa("opencode:test") },
        fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
          preconnect: fetch.preconnect,
        }),
      })
      const snapshot = yield* Effect.promise(() => client.experimental.iosSimulator.snapshot({ udid: device }))
      expect(snapshot.hierarchyKind).toBe("full")
      expect(snapshot.runtime).toMatch(/^iOS /)
      expect(snapshot.elements.length).toBeGreaterThan(0)
      const paths = new Set<string>()
      for (const element of snapshot.elements) {
        const path = element.path!
        expect(element.ancestors!.map((a) => a.path)).toEqual(path.map((_, i) => path.slice(0, i)))
        expect(element.attributes?.bounds).toBe(
          `[${element.x},${element.y}][${element.x + element.width},${element.y + element.height}]`,
        )
        expect(element.identifier).toBe(element.attributes?.["resource-id"] ?? "")
        paths.add(JSON.stringify(path))
      }
      expect(paths.size).toBe(snapshot.elements.length)
    }),
    150000,
  )

const sourceServer = Effect.gen(function* () {
  const config = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
  return yield* ServerFetch.make({
    password: "test",
    database: { path: ":memory:" },
    config: { directory: config.path, project: false, claude: false },
    models: { fetch: false },
    fs: { filewatcher: false },
  })
})

async function defaultSession(client: ReturnType<typeof OpenCode.make>, directory: string) {
  const location = { directory }
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const agents = await client.agent.list({ location })
    if (agents.data.some((agent) => agent.id === "build")) return client.session.create({ location })
    await Bun.sleep(25)
  }
  throw new Error("Default build agent did not become available in the fixture")
}

const fixtureDirectory = process.env.INSPECTOR_FIXTURE_DIR
const fixtureBundle = process.env.INSPECTOR_FIXTURE_BUNDLE
if (device && fixtureDirectory && fixtureBundle)
  it.live(
    "resolves the SDK fixture in its selected session project only",
    Effect.gen(function* () {
      const handler = yield* sourceServer
      const client = OpenCode.make({
        baseUrl: "http://opencode.local",
        headers: { authorization: "Basic " + btoa("opencode:test") },
        fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
          preconnect: fetch.preconnect,
        }),
      })
      const resolve = (directory: string) =>
        Effect.promise(async () => {
          const session = await defaultSession(client, directory)
          return client.experimental.iosSimulator.sourceMap({
            sessionID: session.id,
            udid: device,
            bundleId: fixtureBundle,
            identifier: "demo.title",
          })
        })
      const mapped = yield* resolve(fixtureDirectory)
      expect(mapped.matches.some((m) => m.source?.file === "Demo/Demo.swift")).toBe(true)
      const other = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const isolated = yield* resolve(other.path)
      expect(isolated.matches.length).toBeGreaterThan(0)
      expect(isolated.matches.every((m) => m.source === undefined)).toBe(true)
    }),
  )

const graph = process.env.INSPECTOR_GRAPH_FIXTURE
if (device && graph && fixtureBundle)
  it.live(
    "obtains a nonce-acknowledged native source map via the authenticated client",
    Effect.gen(function* () {
      const handler = yield* sourceServer
      const client = OpenCode.make({
        baseUrl: "http://opencode.local",
        headers: { authorization: "Basic " + btoa("opencode:test") },
        fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
          preconnect: fetch.preconnect,
        }),
      })
      const session = yield* Effect.promise(() => defaultSession(client, graph + "/96"))
      const map = yield* Effect.promise(() =>
        client.experimental.iosSimulator.sourceMap({
          sessionID: session.id,
          udid: device,
          bundleId: fixtureBundle,
          identifier: "demo.badge",
          capture: "fresh",
        }),
      )
      expect(map.screen).toEqual({ width: 393, height: 852 })
      const badge = map.matches[0]
      expect(badge.properties?.title).toBeDefined()
      expect(badge.constraintDetails?.find((e) => e.identifier === "demo.width")?.constant).toBe(96)
      expect(badge.bindings?.find((b) => b.kind === "constraint")?.source?.confidence).toBe("exact")
    }),
    30000,
  )

if (device && process.platform === "darwin")
  it.live(
    "coalesces concurrent authenticated frame requests",
    Effect.gen(function* () {
      const handler = yield* ServerFetch.make({
        password: "test",
        database: { path: ":memory:" },
        models: { fetch: false },
        fs: { filewatcher: false },
      })
      const client = OpenCode.make({
        baseUrl: "http://opencode.local",
        headers: { authorization: "Basic " + btoa("opencode:test") },
        fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
          preconnect: fetch.preconnect,
        }),
      })
      const api = client.experimental.iosSimulator
      const results = yield* Effect.promise(() =>
        Promise.all([api.frame({ udid: device }), api.frame({ udid: device })]),
      )
      expect(results[0].capturedAt).toBe(results[1].capturedAt)
      expect(results[0].image.startsWith("data:image/jpeg;base64,/9j/")).toBe(true)
      expect(results[0].pixelWidth).toBeGreaterThan(0)
      expect(results[0].pixelHeight).toBeGreaterThan(0)
      expect(results[0].image === results[1].image).toBe(true)
      expect(Object.hasOwn(results[0], "elements")).toBe(false)
    }),
    30000,
  )

if (device && graph && fixtureBundle)
  it.live(
    "reverse maps a verified shared call site to distinct simulator instances",
    Effect.gen(function* () {
      const handler = yield* sourceServer
      const client = OpenCode.make({
        baseUrl: "http://opencode.local",
        headers: { authorization: "Basic " + btoa("opencode:test") },
        fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
          preconnect: fetch.preconnect,
        }),
      })
      const session = yield* Effect.promise(() => defaultSession(client, graph + "/96"))
      const api = client.experimental.iosSimulator
      const common = { sessionID: session.id, udid: device, bundleId: fixtureBundle }
      const map = yield* Effect.promise(() => api.sourceMap({ ...common, identifier: "demo.badge" }))
      const source = map.matches.flatMap((m) => m.bindings ?? []).find((b) => b.kind === "creation")!.source!
      const query = {
        ...common,
        file: source.file,
        startLine: source.startLine,
        endLine: source.endLine,
        startColumn: source.startColumn,
        endColumn: source.endColumn,
      }
      const workspace = yield* Effect.promise(() => api.sourceTargets(query))
      expect(workspace.selectionBasis).toBe("currentWorkspace")
      const reversed = yield* Effect.promise(() => api.sourceTargets({ ...query, sha256: source.sha256 }))
      expect(reversed.selectionBasis).toBe("matchedFileHash")
      expect(reversed.matches).toEqual(workspace.matches)
      const allowed = yield* Effect.promise(() =>
        client.session.create({
          location: { directory: graph + "/96" },
          permissions: [
            { action: "ios_simulator_source_map", resource: device + "/" + fixtureBundle, effect: "allow" },
            { action: "ios_simulator_source_targets", resource: device + "/" + fixtureBundle, effect: "allow" },
            { action: "ios_simulator_source_targets", resource: source.file, effect: "allow" },
          ],
        }),
      )
      const allowedMap = yield* Effect.promise(() =>
        api.sourceMap({ ...common, sessionID: allowed.id, identifier: "demo.badge" }),
      )
      expect(allowedMap.matches).toEqual(map.matches)
      const allowedTargets = yield* Effect.promise(() =>
        api.sourceTargets({ ...query, sessionID: allowed.id, sha256: source.sha256 }),
      )
      expect(allowedTargets.matches).toEqual(reversed.matches)
      expect(reversed.matches.map((m) => m.identifier).sort()).toEqual(["demo.badge", "demo.sibling"])
      expect(new Set(reversed.matches.map((m) => m.instanceId)).size).toBe(2)
      expect(
        reversed.matches.every((m) => m.source.snippet === source.snippet && m.source.sha256 === source.sha256),
      ).toBe(true)
      const stale = yield* Effect.promise(() =>
        api.sourceTargets({ ...query, sha256: "0".repeat(64) }).then(
          () => false,
          () => true,
        ),
      )
      expect(stale).toBe(true)
    }),
    30000,
  )

it.live(
  "authenticates and authorizes candidate searches in the session workspace",
  Effect.gen(function* () {
    const folder = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
    yield* Effect.promise(() => Bun.write(folder.path + "/View.swift", 'view.accessibilityIdentifier = "example"'))
    const handler = yield* ServerFetch.make({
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
      const path = "http://opencode.local/api/experimental/ios-simulator/source-candidates"
      expect((await handler(new Request(path, { method: "POST" }))).status).toBe(401)
      for (const effect of ["allow", "deny"] as const) {
        const session = await client.session.create({
          location: { directory: folder.path },
          permissions: [{ action: "ios_ui_source_candidates", resource: folder.path, effect }],
        })
        const call = () =>
          client.experimental.iosSimulator.sourceCandidates({ sessionID: session.id, identifier: "example" })
        if (effect === "deny") await expect(call()).rejects.toThrow(/denied/i)
        else
          expect(await call()).toMatchObject({
            status: "unique",
            candidates: [{ label: "candidate", file: "View.swift" }],
          })
      }
    })
  }),
)

it.live(
  "checks browser source-map and reverse-lookup permissions before simulator access",
  Effect.gen(function* () {
    const folder = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
    const handler = yield* sourceServer
    const client = OpenCode.make({
      baseUrl: "http://opencode.local",
      headers: { authorization: "Basic " + btoa("opencode:test") },
      fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
        preconnect: fetch.preconnect,
      }),
    })
    yield* Effect.promise(async () => {
      const udid = "00000000-0000-4000-8000-000000000000",
        bundleId = "test.inspector",
        file = "Views/Badge.swift"
      const app = udid + "/" + bundleId
      const session = await client.session.create({
        location: { directory: folder.path },
        permissions: [
          { action: "ios_simulator_source_map", resource: app, effect: "deny" },
          { action: "ios_simulator_view_scene", resource: app, effect: "deny" },
          { action: "ios_simulator_source_targets", resource: app, effect: "allow" },
          { action: "ios_simulator_source_targets", resource: file, effect: "deny" },
        ],
      })
      const common = { sessionID: session.id, udid, bundleId }
      await expect(client.experimental.iosSimulator.inspectionFrame(common)).rejects.toThrow(/permission denied/i)
      await expect(
        client.experimental.iosSimulator.inspectionFrames(common)[Symbol.asyncIterator]().next(),
      ).rejects.toThrow(/permission denied/i)
      await expect(client.experimental.iosSimulator.viewScene(common)).rejects.toThrow(/permission denied/i)
      await expect(client.experimental.iosSimulator.viewScene({ ...common, includeTextures: false })).rejects.toThrow(
        /permission denied/i,
      )
      await expect(client.experimental.iosSimulator.sourceMap({ ...common, identifier: "badge" })).rejects.toThrow(
        /permission denied/i,
      )
      await expect(
        client.experimental.iosSimulator.sourceTargets({ ...common, file, startLine: 1, endLine: 1 }),
      ).rejects.toThrow(/permission denied/i)
      const blockedApp = await client.session.create({
        location: { directory: folder.path },
        permissions: [
          { action: "ios_simulator_source_targets", resource: file, effect: "allow" },
          { action: "ios_simulator_source_targets", resource: app, effect: "deny" },
        ],
      })
      await expect(
        client.experimental.iosSimulator.sourceTargets({
          ...common,
          sessionID: blockedApp.id,
          file,
          startLine: 1,
          endLine: 1,
        }),
      ).rejects.toThrow(/permission denied/i)
    })
  }),
)

if (device && fixtureDirectory && fixtureBundle && process.env.INSPECTOR_VIEW_SCENE)
  it.live(
    "captures a live native scene and resolves an exact selected instance through the authenticated client",
    Effect.gen(function* () {
      const handler = yield* sourceServer
      const client = OpenCode.make({
        baseUrl: "http://opencode.local",
        headers: { authorization: "Basic " + btoa("opencode:test") },
        fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
          preconnect: fetch.preconnect,
        }),
      })
      yield* Effect.promise(async () => {
        const session = await defaultSession(client, fixtureDirectory)
        const scope = { sessionID: session.id, udid: device, bundleId: fixtureBundle }
        const textured = await client.experimental.iosSimulator.viewScene(scope)
        expect(textured.nodes.some((n) => n.texture.kind === "isolated")).toBe(true)
        const scene = await client.experimental.iosSimulator.viewScene({ ...scope, includeTextures: false })
        expect(
          scene.nodes.every(({ texture }) => texture.kind === "unavailable" && texture.reason === "notRequested"),
        ).toBe(true)
        expect(scene.runtimeSessionId).toBe(textured.runtimeSessionId)
        expect(scene.buildId).toBe(textured.buildId)
        const node = scene.nodes.find((n) => !n.identifier)
        if (!node) throw new Error("Fixture requires an anonymous native layer")
        const selected = {
          ...scope,
          identifier: "",
          nativeInstanceId: node.instanceId,
          nativePath: node.path.join("/"),
          runtimeSessionId: scene.runtimeSessionId,
          buildId: scene.buildId,
        }
        const map = await client.experimental.iosSimulator.sourceMap(selected)
        expect(map.matches.map((m) => m.instanceId)).toEqual([node.instanceId])
        const badge = scene.nodes.find((n) => n.identifier === "demo.badge")
        if (!badge) throw new Error("Fixture requires its registered UIKit badge")
        const mappedBadge = await client.experimental.iosSimulator.sourceMap({
          ...selected,
          nativeInstanceId: badge.instanceId,
          nativePath: badge.path.join("/"),
        })
        expect(mappedBadge.matches).toHaveLength(1)
        expect(
          mappedBadge.matches[0].bindings?.some(
            (b) => b.verification === "exact" && b.source?.file === "Demo/Demo.swift",
          ),
        ).toBe(true)
        await expect(
          client.experimental.iosSimulator.sourceMap({ ...selected, runtimeSessionId: "stale" }),
        ).rejects.toThrow(/changed/)
      })
    }),
    60000,
  )

if (device && fixtureDirectory && fixtureBundle && process.env.INSPECTOR_PAIRED_FRAMES)
  it.live(
    "streams newer UIKit samples after a fresh authenticated frame",
    Effect.gen(function* () {
      const handler = yield* sourceServer
      const client = OpenCode.make({
        baseUrl: "http://opencode.local",
        headers: { authorization: "Basic " + btoa("opencode:test") },
        fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
          preconnect: fetch.preconnect,
        }),
      })
      yield* Effect.promise(async () => {
        const session = await defaultSession(client, fixtureDirectory)
        const scope = { sessionID: session.id, udid: device, bundleId: fixtureBundle }
        const api = client.experimental.iosSimulator
        const signal = AbortSignal.timeout(10000)
        const issued = Date.now()
        let first = await api.inspectionFrame({ ...scope, fresh: true }, { signal })
        while (first.kind === "unavailable") {
          await Bun.sleep(50)
          first = await api.inspectionFrame({ ...scope, fresh: true }, { signal })
        }
        if (first.kind !== "frame") throw new Error("A fresh request requires a new SDK sample")
        expect(Date.parse(first.capturedAt)).toBeGreaterThanOrEqual(issued)
        let sequence = first.sequence
        let count = 0
        for await (const sample of api.inspectionFrames({ ...scope, after: first.cursor }, { signal })) {
          if (sample.kind === "idle") continue
          if (sample.kind === "unavailable") break
          expect(sample.bundleId).toBe(fixtureBundle)
          expect(sample.runtimeSessionId).toBe(first.runtimeSessionId)
          expect(sample.buildId).toBe(first.buildId)
          expect(sample.sequence).toBeGreaterThan(sequence)
          expect(sample.nodes.length).toBeGreaterThan(0)
          const jpg = await new Bun.Image(Buffer.from(sample.image.split(",")[1], "base64")).metadata()
          expect([jpg.width, jpg.height]).toEqual([sample.pixelWidth, sample.pixelHeight])
          sequence = sample.sequence
          if (++count === 6) break
        }
        expect(count).toBe(6)
      })
    }),
    20000,
  )

const movingDevice = process.env.OPENCODE_LIVE_VIDEO_TEST_UDID
if (movingDevice)
  it.live(
    "streams new native simulator pixels after the last display cursor",
    Effect.gen(function* () {
      const handler = yield* sourceServer
      const client = OpenCode.make({
        baseUrl: "http://opencode.local",
        headers: { authorization: "Basic " + btoa("opencode:test") },
        fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
          preconnect: fetch.preconnect,
        }),
      })
      yield* Effect.promise(async () => {
        const api = client.experimental.iosSimulator
        const query = { udid: movingDevice, visualOnly: true }
        const signal = AbortSignal.timeout(20000)
        const head = await api.liveFrame(query, { signal })
        if (head.kind !== "frame") throw new Error("Expected an initial display frame")
        let previous = head
        let count = 0
        for await (const sample of api.liveFrames({ ...query, after: head.cursor }, { signal })) {
          if (sample.kind === "idle") continue
          expect(sample.cursor).not.toBe(previous.cursor)
          expect(sample.image === previous.image).toBe(false)
          expect(sample.reference).toBeUndefined()
          expect(sample.pixelWidth).toBeGreaterThan(0)
          expect(sample.pixelHeight).toBeGreaterThan(0)
          previous = sample
          if (++count === 3) break
        }
        expect(count).toBe(3)
      })
    }),
    30000,
  )

const liveDevice = process.env.OPENCODE_LIVE_AX_TEST_UDID
if (liveDevice)
  it.live("reads screenshot-free live AX through the authenticated generated client", Effect.gen(function* () {
    const handler = yield* sourceServer
    const client = OpenCode.make({
      baseUrl: "http://opencode.local",
      headers: { authorization: "Basic " + btoa("opencode:test") },
      fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
        preconnect: fetch.preconnect,
      }),
    })
    const ax = yield* Effect.promise(() => client.experimental.iosSimulator.liveHierarchy({ udid: liveDevice }))
    expect(ax.kind).toBe("hierarchy")
    if (ax.kind !== "hierarchy") return
    expect(ax.elements.length).toBeGreaterThan(0)
    expect(ax.width).toBeGreaterThan(0)
    expect(ax).not.toHaveProperty("image")
    expect(ax.udid).toBe(liveDevice.toUpperCase())
    const next = yield* Effect.promise(() => client.experimental.iosSimulator.liveHierarchy({ udid: liveDevice, after: ax.cursor }))
    if (next.kind === "idle") expect(next.cursor).toBe(ax.cursor)
    else expect(next.cursor).not.toBe(ax.cursor)
  }), 30000)
