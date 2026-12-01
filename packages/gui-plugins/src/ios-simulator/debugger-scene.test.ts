import { expect, test } from "bun:test"
import { Schema } from "effect"
import { IosReview } from "@opencode/schema/ios-review"
import {
  captureLayers,
  debuggerRows,
  relocateLayer,
  screenTargets,
  selectedLayer,
  type SceneCapture,
} from "./debugger-scene"
import { hierarchy } from "./hierarchy-model"

type Scene = Parameters<typeof captureLayers>[0]

const quad = [
  { x: 25, y: 70 },
  { x: 45, y: 90 },
  { x: 35, y: 100 },
  { x: 15, y: 80 },
]

function layer(instanceId: string, path: number[], zPosition = 0): Scene["nodes"][number] {
  return {
    instanceId,
    path,
    className: "UIView",
    siblingIndex: path.at(-1)!,
    zPosition,
    hidden: false,
    alpha: 1,
    clipsToBounds: false,
    bounds: { x: 0, y: 0, width: 30, height: 14 },
    quad,
    texture: { kind: "unavailable", reason: "no contents" },
  }
}

const app: Scene = {
  bundleId: "org.example.app",
  buildId: "build-a",
  runtimeSessionId: "run-a",
  capturedAt: "2026-01-01T00:00:00Z",
  screen: { width: 390, height: 844 },
  truncated: false,
  nodes: [
    layer("window", [0]),
    { ...layer("front", [0, 0], 2), parentId: "window" },
    { ...layer("back", [0, 1]), parentId: "window", identifier: "duplicate" },
    { ...layer("singular", [0, 2]), parentId: "window", quad: undefined },
    { ...layer("child", [0, 2, 0]), parentId: "singular", identifier: "duplicate" },
  ],
}

test("orders native subtrees without changing identities or substituting view-local bounds", () => {
  const capture = captureLayers(app, "device", 2, 3)
  expect(capture.shot.elements).toHaveLength(4)
  const rows = debuggerRows(capture)
  expect(rows.map((row) => row.index)).toEqual([0, 2, 4, 3, 1])
  expect(rows.find((row) => row.index === 3)?.parent).toBe(4)
  expect(rows.find((row) => row.index === 4)).toMatchObject({ parent: 0, quad: [], frame: undefined })
  const nativeTree = hierarchy(capture.native!.navigator, true)
  expect(nativeTree.roots.map((node) => node.key)).toEqual(["root/0"])
  expect(nativeTree.roots[0].children.map((node) => node.key)).toEqual(["root/0/0", "root/0/1", "root/0/2"])
  expect(nativeTree.nodes.get("root/0/2/0")?.parent?.index).toBe(4)
  const unprojected = selectedLayer(capture, 4)!
  expect(unprojected).toMatchObject({
    kind: "sdk",
    instanceId: "singular",
    path: [0, 2],
    localBounds: app.nodes[3].bounds,
  })
  expect(unprojected).not.toHaveProperty("frame")
  expect(relocateLayer(unprojected, capture)).toBe(4)
  const target = selectedLayer(capture, 3)!

  for (const index of rows.map((row) => row.index))
    expect(() => Schema.decodeUnknownSync(IosReview.ViewHierarchy)(selectedLayer(capture, index))).not.toThrow()
  expect(target).toMatchObject({
    kind: "sdk",
    instanceId: "child",
    parentInstanceId: "singular",
    depth: 2,
    parentPath: [0, 2],
    path: [0, 2, 0],
    frame: { x: 15, y: 70, width: 30, height: 30 },
    quad,
  })
  expect(target).not.toHaveProperty("texture")
  expect(relocateLayer(target, capture)).toBe(3)

  for (const next of [
    { ...app, runtimeSessionId: "run-b" },
    { ...app, buildId: "build-b" },
    { ...app, bundleId: "org.example.other" },
    {
      ...app,
      nodes: app.nodes.map((node) => (node.instanceId === "child" ? { ...node, instanceId: "replacement" } : node)),
    },
  ])
    expect(relocateLayer(target, captureLayers(next, "device", 2, 3))).toBeUndefined()
})

test("2D hits use native paint order, converted corners and visible clipping ancestors", () => {
  const root = { ...layer("window", [0]), clipsToBounds: true }

  const rotated = captureLayers(
    {
      ...app,
      nodes: [
        root,
        layer("front", [0, 0], 4),
        layer("back", [0, 1]),
        { ...layer("hidden", [0, 2]), hidden: true },
        layer("hidden child", [0, 2, 0]),
        { ...layer("outside", [0, 3]), quad: quad.map((p) => ({ x: p.x + 40, y: p.y })) },
        { ...layer("touching", [0, 4]), quad: quad.map((p) => ({ x: p.x + 30, y: p.y })) },
      ],
    },
    "device",
    0,
    0,
  )

  const hits = screenTargets(rotated)
  expect(hits.map((hit) => hit.index)).toEqual([0, 2, 1])
  expect(hits.every((hit) => hit.clip?.startsWith("polygon("))).toBe(true)
  expect(rotated.native?.navigator).toHaveLength(7)
})

test("AX subtree navigation crosses missing wrappers and only shares measured path context", () => {
  const flat: SceneCapture = {
    udid: "device",
    scene: 1,
    revision: 0,
    detail: "quick",
    at: app.capturedAt,
    shot: {
      width: 390,
      height: 844,
      image: "screenshot",
      hierarchyKind: "accessibility",
      elements: [[0], [0, 2, 4], undefined].map((path) => ({
        path,
        label: "Title",
        role: "Text",
        identifier: "",
        x: 4,
        y: 8,
        width: 30,
        height: 12,
      })),
    },
  }

  expect(debuggerRows(flat)[1]).toMatchObject({ index: 1, parent: 0, depth: 3 })
  expect(selectedLayer(flat, 1)).toMatchObject({
    kind: "accessibility",
    hierarchyKind: "accessibility",
    parentPath: [0, 2],
  })
  expect(selectedLayer(flat, 1)).not.toHaveProperty("instanceId")
  expect(() => Schema.decodeUnknownSync(IosReview.ViewHierarchy)(selectedLayer(flat, 1))).not.toThrow()
  expect(selectedLayer(flat, 2)).toBeUndefined()
})
