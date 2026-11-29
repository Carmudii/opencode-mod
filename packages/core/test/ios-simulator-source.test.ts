import { createHash } from "node:crypto"
import { test, expect } from "bun:test"
import { mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Effect } from "effect"
import { captureComponent, mapRuntimeExport } from "../src/ios-simulator-source"
import { tmpdir } from "./fixture/tmpdir"

test("maps verified Swift lines and refuses escaping or ambiguous anchors", async () => {
  await using project = await tmpdir()
  await using outside = await tmpdir()
  const bundle = "test.inspector"
  const source = 'Text("Title").inspectorSource("demo.title")'
  const resolve = (file: string, line = 1) =>
    mapRuntimeExport(project.path, bundle, "demo.title", {
      schemaVersion: 1,
      bundleId: bundle,
      capturedAt: "2026-11-29T01:00:00Z",
      nodes: [
        {
          path: [0],
          className: "Marker",
          frame: { x: 0, y: 0, width: 2, height: 2 },
          constraints: [],
          source: { file, line, identifier: "demo.title" },
        },
      ],
    }).then((r) => r.matches[0].source)
  const file = join(project.path, "Screen.swift")
  await writeFile(file, source)
  expect(await resolve(file)).toEqual({
    file: "Screen.swift",
    startLine: 1,
    endLine: 1,
    confidence: "heuristic",
    evidenceKind: "identifier",
    evidenceLabel: "identifier candidate",
  })
  await writeFile(file, "// moved\n" + source)
  expect(await resolve("/old/checkout/Screen.swift")).toEqual({
    file: "Screen.swift",
    startLine: 2,
    endLine: 2,
    confidence: "heuristic",
    evidenceKind: "identifier",
    evidenceLabel: "identifier candidate",
  })
  await mkdir(join(project.path, "Other"))
  await writeFile(join(project.path, "Other", "Screen.swift"), source)
  expect(await resolve("/old/checkout/Screen.swift")).toBeUndefined()
  expect(await resolve("../Screen.swift")).toBeUndefined()
  await writeFile(join(outside.path, "Private.swift"), source)
  if (process.platform !== "win32") {
    await symlink(join(outside.path, "Private.swift"), join(project.path, "Private.swift"))
    expect(await resolve("Private.swift")).toBeUndefined()
  }
  await writeFile(file, 'Text("Title")\n.inspectorSource(\n  "demo.title"\n)')
  expect(await resolve(file, 2)).toEqual({
    file: "Screen.swift",
    startLine: 2,
    endLine: 3,
    confidence: "heuristic",
    evidenceKind: "identifier",
    evidenceLabel: "identifier candidate",
  })
  await writeFile(file, "// removed")
  expect(await resolve(file)).toBeUndefined()
})

test("verifies build evidence, instance identity and unambiguous multiline relocation independently", async () => {
  await using project = await tmpdir()
  const sha = (text: string) => createHash("sha256").update(text).digest("hex")
  const file = "Screen.swift"
  const evidence = "button.title = title\nbutton.sizeToFit()"
  const text = "// source\r\n" + evidence.replaceAll("\n", "\r\n") + "\r\n"
  const site = { file, startLine: 2, endLine: 3, evidence, fingerprint: sha(evidence), fileSHA256: sha(text) }
  const build = { id: "installed-build" }
  const manifest = { build, entries: [site] }
  const binding = { ...site, kind: "property", name: "title", instanceId: "button-instance", buildId: build.id }
  const node = {
    path: [0, 1],
    className: "UIButton",
    identifier: "button",
    instanceId: "button-instance",
    frame: { x: 0, y: 0, width: 5, height: 6 },
    constraints: [],
    properties: { title: "Hello", isEnabled: false },
    bindings: [binding],
  }
  const raw = {
    schemaVersion: 1,
    bundleId: "a.b",
    build,
    screen: { width: 393, height: 852 },
    capturedAt: "today",
    nodes: [node],
  }
  const inspect = (data: unknown = raw, installed: unknown = manifest) =>
    mapRuntimeExport(project.path, "a.b", "button", data, installed)
  await writeFile(join(project.path, file), text)
  const mapped = await inspect()
  expect(mapped.build).toEqual(build)
  expect(mapped.screen).toEqual(raw.screen)
  expect(mapped.matches[0].properties).toEqual(node.properties)
  expect(mapped.matches[0].bindings?.[0].source).toMatchObject({
    file,
    startLine: 2,
    endLine: 3,
    startColumn: 1,
    endColumn: "button.sizeToFit()".length + 1,
    workspaceAbsolutePath: join(project.path, file),
    origin: { startLine: 2, endLine: 3, sha256: sha(text) },
    snippet: evidence,
    sha256: sha(text),
    confidence: "exact",
    evidenceKind: "fingerprint",
  })
  const claimed = { ...raw, build: { ...build, gitRevision: "e".repeat(40) } }
  expect((await inspect(claimed)).matches[0].bindings?.[0].source?.buildGitRevision).toBeUndefined()
  const installed = { ...manifest, build: { ...build, gitRevision: "a".repeat(40) } }
  const pinned = await inspect(claimed, installed)
  expect(pinned.build?.gitRevision).toBe(installed.build.gitRevision)
  expect(pinned.matches[0].bindings?.[0].source?.buildGitRevision).toBe(installed.build.gitRevision)
  const tracked = {
    file,
    startLine: 2,
    endLine: 3,
    startColumn: 1,
    endColumn: 5,
    sha256: sha(text),
    udid: "fixture",
    bundleId: "a.b",
  }
  const reverse = (updates: Partial<typeof tracked> = {}) =>
    mapRuntimeExport(project.path, "a.b", { ...tracked, ...updates }, raw, manifest)
  expect((await reverse()).matches[0].identifier).toBe("button")
  expect((await reverse({ startLine: 1, endLine: 1 })).matches).toEqual([])
  await expect(reverse({ sha256: "0".repeat(64) })).rejects.toThrow("has changed")
  await expect(reverse({ file: "../Screen.swift" })).rejects.toThrow("project-relative")
  await expect(reverse({ startColumn: 1000 })).rejects.toThrow("Invalid tracked source range")
  const variants = [
    { ...raw, nodes: [{ ...node, instanceId: "other" }] },
    { ...raw, nodes: [node, node] },
    { ...raw, nodes: [{ ...node, bindings: [{ ...binding, buildId: "old-build" }] }] },
    { ...raw, nodes: [{ ...node, bindings: [{ ...binding, evidence: "other" }] }] },
    { ...raw, nodes: [{ ...node, bindings: [{ ...binding, startLine: 1 }] }] },
    { ...raw, nodes: [{ ...node, bindings: [{ ...binding, kind: "constraint", targetId: "absent" }] }] },
  ]
  for (const variant of variants)
    expect((await inspect(variant)).matches[0].bindings?.[0].verification).toBe("unverified")
  expect(
    (await inspect(raw, { ...manifest, build: { id: "different-install" } })).matches[0].bindings?.[0].source,
  ).toBeUndefined()
  expect((await mapRuntimeExport(project.path, "a.b", "button", raw)).matches[0].bindings?.[0].source).toBeUndefined()
  await writeFile(join(project.path, file), "// moved\n// again\n" + evidence + "\n")
  expect((await inspect()).matches[0].bindings?.[0].source).toMatchObject({
    file,
    startLine: 3,
    endLine: 4,
    startColumn: 1,
    endColumn: "button.sizeToFit()".length + 1,
    workspaceAbsolutePath: join(project.path, file),
    origin: { startLine: 2, endLine: 3, sha256: sha(text) },
    snippet: evidence,
    sha256: sha("// moved\n// again\n" + evidence + "\n"),
    confidence: "relocated",
    evidenceKind: "fingerprint",
  })
  await writeFile(join(project.path, file), evidence + "\n" + evidence + "\n")
  expect((await inspect()).matches[0].bindings?.[0].source).toBeUndefined()
  expect((await inspect()).matches[0].bindings?.[0].evidence).toBeUndefined()
  await writeFile(join(project.path, file), evidence.replace("title = title", "title = updated"))
  expect((await inspect()).matches[0].bindings?.[0].source).toBeUndefined()
})

const graphDirectory = process.env.INSPECTOR_GRAPH_FIXTURE
if (graphDirectory)
  test("resolves real build registrations and detects stale native constraint edits", async () => {
    const load = (build: string, name: string) => Bun.file(join(graphDirectory, build, name)).json()
    for (const version of ["82", "96"]) {
      const raw = await load(version, "v1.json")
      const manifest = await load(version, "InspectorEvidence.json")
      const map = (identifier: string, directory = version) =>
        mapRuntimeExport(join(graphDirectory, directory), raw.bundleId, identifier, raw, manifest)
      const badge = await map("demo.badge")
      expect(badge.build?.id).toBe(manifest.build.id)
      expect(badge.screen).toMatchObject({ width: 393, height: 852 })
      expect(badge.screen?.interfaceOrientation).toBe(raw.screen.interfaceOrientation)
      const target = badge.matches[0]
      const captured = raw.nodes.find((node: { identifier?: string }) => node.identifier === "demo.badge")
      const site = (b: { kind: string; name: string }) => `${b.kind}:${b.name}`
      const sites = target.bindings!.map(site).sort()
      expect(sites).toEqual(captured.bindings.map(site).sort())
      expect(sites).toEqual(expect.arrayContaining(["constraint:width", "creation:UIButton", "property:title"]))
      expect(
        target.bindings?.every((b) => b.verification === "exact" && b.source?.evidenceKind === "fingerprint"),
      ).toBe(true)
      const constraint = target.bindings!.find((b) => b.kind === "constraint" && b.name === "width")!
      const edge = target.constraintDetails!.find((e) => e.identifier === "demo.width")!
      expect(edge.id).toBe(constraint.targetId!)
      expect(edge.constant).toBe(Number(version))
      const lines = (await Bun.file(join(graphDirectory, version, constraint.source!.file)).text()).split(/\r?\n/)
      expect(lines.slice(constraint.source!.startLine - 1, constraint.source!.endLine).join("\n")).toBe(
        constraint.evidence!,
      )
      expect(
        (await map("demo.title")).matches.some((m) =>
          m.bindings?.some((b) => b.kind === "modifier" && b.verification === "exact"),
        ),
      ).toBe(true)
      const stale = (await map("demo.badge", version === "82" ? "96" : "82")).matches[0].bindings!
      expect(stale.find((b) => b.kind === "constraint" && b.name === "width")?.verification).toBe("unverified")
      expect(stale.find((b) => b.kind === "property" && b.name === "title")?.verification).toBe("relocated")
    }
  })

const componentDirectory = process.env.INSPECTOR_COMPONENT_FIXTURE
if (componentDirectory)
  test("distinguishes reusable SwiftUI creation from its two usage sites", async () => {
    const root = join(componentDirectory, "96")
    const raw = await Bun.file(join(root, "v1.json")).json()
    const manifest = await Bun.file(join(root, "InspectorEvidence.json")).json()
    const forward = await mapRuntimeExport(root, raw.bundleId, "demo.primary", raw, manifest)
    for (const kind of ["creation", "usage"]) {
      const binding = forward.matches.flatMap((n) => n.bindings ?? []).find((b) => b.kind === kind)!
      const source = binding.source!
      const result = await mapRuntimeExport(
        root,
        raw.bundleId,
        {
          udid: "fixture",
          bundleId: raw.bundleId,
          file: source.file,
          startLine: source.startLine,
          endLine: source.startLine,
          startColumn: 1,
          endColumn: 1,
          sha256: source.sha256,
        },
        raw,
        manifest,
      )
      expect(result.matches.map((n) => n.identifier).sort()).toEqual(
        kind === "creation" ? ["demo.primary", "demo.secondary"] : ["demo.primary"],
      )
      expect(result.matches.every((m) => m.bindings!.every((b) => b.kind === kind))).toBe(true)
    }
  })

test("returns only selected edge endpoints, preserving screen geometry for overlay clipping", async () => {
  await using project = await tmpdir()
  const frame = { x: -7, y: 2, width: 20, height: 30 }
  const guideFrame = { ...frame, x: 42 }
  const safeAreaFrame = { ...guideFrame, y: 9 }
  const edge = {
    id: "edge",
    firstItem: "selected",
    secondItem: "guide",
    firstAttribute: "leading",
    secondAttribute: "trailing",
    relation: "equal",
    multiplier: 1,
    constant: 2,
    priority: 1000,
    isActive: true,
  }
  const node = { path: [0], className: "UIView", constraints: [], frame }
  const raw = {
    schemaVersion: 1,
    bundleId: "test.inspector",
    capturedAt: "2026-11-29T00:00:00Z",
    nodes: [
      {
        ...node,
        instanceId: "selected",
        identifier: "badge",
        safeAreaFrame,
        properties: { layoutDirection: "rtl" },
        layoutConstraints: [
          {
            ...edge,
            ownerId: "selected",
            registeredFor: "selected",
            runtimeClass: "NSLayoutConstraint",
            axis: "horizontal",
          },
          { ...edge, id: "other", isActive: false, firstItem: "ambiguous", secondItem: "legacyGuide" },
        ],
      },
      {
        ...node,
        instanceId: "unrelated",
        properties: { layoutDirection: "ltr" },
        layoutGuides: [
          { id: "guide", identifier: "same-label", frame, screenFrame: guideFrame },
          { id: "legacyGuide", identifier: "same-label", frame },
        ],
      },
      { ...node, instanceId: "ambiguous" },
      { ...node, instanceId: "ambiguous" },
    ],
  }
  const [match] = (await mapRuntimeExport(project.path, raw.bundleId, "badge", raw)).matches
  expect(match.constraintDetails?.[0]).toMatchObject({
    ownerId: "selected",
    registeredFor: "selected",
    runtimeClass: "NSLayoutConstraint",
    axis: "horizontal",
  })
  expect(match.constraintDetails?.[1]).not.toHaveProperty("ownerId")
  expect(match.relatedDirections).toEqual({ selected: "rtl", guide: "ltr" })
  expect(match.relatedFrames).toEqual({ selected: frame, guide: guideFrame })
  expect(match.safeAreaFrame).toEqual(safeAreaFrame)
  expect(match.properties?.uiLayoutDirection).toBe("rtl")
})

const captureDevice = process.env.INSPECTOR_CAPTURE_UDID
const captureBundle = process.env.INSPECTOR_CAPTURE_BUNDLE
if (captureDevice && captureBundle)
  test("captures a registered Demo component and rejects an unknown target", async () => {
    const capture = (identifier: string) =>
      Effect.runPromise(captureComponent(process.cwd(), { udid: captureDevice, bundleId: captureBundle, identifier }))
    const result = await capture("demo.badge")
    const png = Buffer.from(result.image.slice("data:image/png;base64,".length), "base64")
    expect(png.subarray(1, 4).toString()).toBe("PNG")
    expect(Math.max(png.readUInt32BE(16), png.readUInt32BE(20))).toBeLessThanOrEqual(480)
    expect(result.buildId.length).toBeGreaterThan(0)
    expect(result.runtimeSessionId.length).toBeGreaterThan(0)
    expect(Number.isFinite(Date.parse(result.capturedAt))).toBe(true)
    await expect(capture("demo.missing")).rejects.toThrow("unique registered component")
  }, 30000)

test("returns only the requested peer’s first two exact frames from the selected snapshot", async () => {
  await using root = await tmpdir()
  const base = { className: "UIView", constraints: [], frame: { x: 5, y: 20, width: 35, height: 45 }, path: [0] }
  const raw = {
    bundleId: "test.inspector",
    schemaVersion: 1,
    capturedAt: "snapshot",
    nodes: [
      { ...base, identifier: "primary" },
      { ...base, identifier: "peer.extra" },
      { ...base, source: { file: "Peer.swift", line: 1, identifier: "peer" } },
      { ...base, identifier: "peer", frame: { ...base.frame, x: 10 } },
      { ...base, identifier: "peer", frame: { ...base.frame, x: 15 } },
    ],
  }
  const lookup = (peer?: string) =>
    mapRuntimeExport(root.path, raw.bundleId, "primary", raw, undefined, undefined, peer)
  expect(await lookup()).not.toHaveProperty("peer")
  expect((await lookup("missing")).peer).toEqual({ identifier: "missing", frames: [] })
  const result = await lookup("peer")
  expect(result.peer).toEqual({ identifier: "peer", frames: [base.frame, { ...base.frame, x: 10 }] })
  expect(result.matches.map((m) => m.identifier)).toEqual(["primary"])
})
