import { test, expect } from "bun:test"
import { decodeViewScene, selectedViewLayer, mapRuntimeExport } from "../src/ios-simulator-source"
import { tmpdir } from "./fixture/tmpdir"

const identity = {
  bundleId: "test.inspector",
  buildId: "b",
  runtimeSessionId: "session",
  capturedAt: "2026-11-29T00:00:00Z",
}
const bounds = { x: 0, y: 0, width: 20, height: 20 }
const root = {
  instanceId: "root",
  path: [0],
  className: "UIWindow",
  bounds,
  siblingIndex: 0,
  zPosition: 0,
  hidden: false,
  alpha: 1,
  clipsToBounds: false,
  texture: { kind: "unavailable", reason: "empty" },
}
const children = Array.from({ length: 17 }, (_, i) => ({
  ...root,
  path: [0, i],
  instanceId: "child-" + i,
  parentId: "root",
  siblingIndex: i,
  identifier: "duplicate",
}))
const capture = { ...identity, screen: { width: 400, height: 800 }, nodes: [root, ...children], truncated: false }
const select = { ...identity, udid: "test", nativePath: "0", nativeInstanceId: "root" }

test("native selection preserves exact identity, bounds relatives and strips textures", () => {
  const scene = decodeViewScene(capture)
  const result = selectedViewLayer(scene, select)
  expect(result.children).toHaveLength(16)
  expect(result.childCount).toBe(17)
  expect(result.truncated).toBe(true)
  expect(JSON.stringify(result)).not.toContain("texture")
  const child = selectedViewLayer(scene, { ...select, nativeInstanceId: "child-8", nativePath: "0/8" })
  expect(child.parent?.instanceId).toBe("root")
  for (const different of [
    { buildId: "old" },
    { runtimeSessionId: "old" },
    { nativePath: "0/0" },
    { bundleId: "test.other" },
  ])
    expect(() => selectedViewLayer(scene, { ...select, ...different })).toThrow(/changed/)
})
test("scene rejects inconsistent parents, duplicate native identity and oversized or nongraphic textures", () => {
  for (const node of [
    { ...children[0], parentId: "other" },
    { ...children[0], siblingIndex: 42 },
    { ...children[0], instanceId: "root" },
    { ...children[0], path: [0] },
    { ...children[0], texture: { kind: "isolated", image: "https://invalid.example", pixelWidth: 1, pixelHeight: 1 } },
    {
      ...children[0],
      texture: { kind: "isolated", image: "data:image/png;base64,AQ==", pixelWidth: 65535, pixelHeight: 1 },
    },
  ]) {
    expect(() => decodeViewScene({ ...capture, nodes: [root, node] })).toThrow()
  }
})
test("native source selection maps anonymous and duplicate AX IDs and rejects stale or ambiguous instances", async () => {
  await using project = await tmpdir()
  const build = { id: "b" },
    manifest = { build, entries: [] }
  const raw = {
    schemaVersion: 1,
    build,
    bundleId: identity.bundleId,
    refresh: { sessionId: identity.runtimeSessionId },
    capturedAt: identity.capturedAt,
    nodes: capture.nodes.map((n) => ({ ...n, frame: bounds, constraints: [] })),
  }
  const lookup = (input: typeof select, data = raw) =>
    mapRuntimeExport(project.path, identity.bundleId, "", data, manifest, undefined, undefined, input)
  const anonymous = await lookup(select)
  expect(anonymous.matches.map((n) => n.instanceId)).toEqual(["root"])
  expect(anonymous.matches[0]).not.toHaveProperty("identifier")
  expect(
    (await lookup({ ...select, nativeInstanceId: "child-8", nativePath: "0/8" })).matches.map((n) => n.instanceId),
  ).toEqual(["child-8"])
  await expect(lookup({ ...select, nativePath: "0/4" })).rejects.toThrow(/changed/)
  await expect(lookup({ ...select, runtimeSessionId: "old" })).rejects.toThrow(/changed/)
  await expect(lookup(select, { ...raw, nodes: [...raw.nodes, raw.nodes[0]] })).rejects.toThrow(/changed/)
})
