import { simulatorToolEnvironment } from "./ios-simulator-xcode.js"
import { setTimeout as delay } from "node:timers/promises"
import { createHash, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { open, opendir, realpath, stat } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"
import { Effect, Option, Schema } from "effect"
import { IosSimulator } from "@opencode/schema/ios-simulator"
import { swiftDeclaration } from "./ios-source-symbols.js"
import { selectDevice, SimulatorError } from "./ios-simulator.js"
import { readSceneNodes, sceneBytes, sceneNodes } from "./ios-simulator-scene.js"

const run = promisify(execFile)
const limit = 8 * 1024 * 1024

// The app controls its container contents and exported paths. Verify the open
// descriptor against the canonical in-scope pathname before reading any bytes.
export async function scopedBytes(root: string, path: string, maxBytes = limit) {
  const canonical = await realpath(path)
  if (!canonical.startsWith(root + sep)) throw new Error("Inspector file is outside its permitted directory")
  const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const file = await handle.stat()
    if (!file.isFile() || file.nlink !== 1 || file.size > maxBytes)
      throw new Error("Inspector requires a bounded regular file")
    const current = await realpath(path)
    const check = await stat(current)
    if (current !== canonical || check.ino !== file.ino || check.dev !== file.dev)
      throw new Error("Inspector file changed")
    const bytes = Buffer.alloc(file.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== file.size) throw new Error("Inspector file changed")
    return bytes.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

async function relocatedFile(root: string, exported: string) {
  const queue = [root]
  const parts = exported.split("/").reverse()
  let best = 0
  let found: string | undefined
  let count = 0
  while (queue.length) {
    const directory = queue.pop()!
    if ((await realpath(directory)) !== directory) continue
    for await (const entry of await opendir(directory)) {
      if (++count > 50000) return
      if (entry.name.startsWith(".") || ["build", "DerivedData", "node_modules", "Pods"].includes(entry.name)) continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) queue.push(path)
      if (entry.isFile() && entry.name === parts[0]) {
        const local = relative(root, path).split(sep).reverse()
        let score = 0
        while (score < local.length && local[score] === parts[score]) score++
        if (score === best) found = undefined
        if (score > best) {
          best = score
          found = path
        }
      }
    }
  }
  return found
}

export class TrackedRangeError extends Error {}
export class NativeSelectorError extends Error {}

export async function mapRuntimeExport(
  directory: string,
  bundleId: string,
  identifier: string | typeof IosSimulator.SourceTargetsInput.Type,
  raw: unknown,
  manifestRaw?: unknown,
  signal?: AbortSignal,
  peerIdentifier?: string,
  native?: typeof IosSimulator.ViewLayerInput.Type,
): Promise<typeof IosSimulator.SourceMapOutput.Type> {
  const data = Schema.decodeUnknownSync(IosSimulator.RuntimeExport)(raw)
  if (data.bundleId !== bundleId) throw new Error("Inspector export belongs to another bundle")
  const root = await realpath(directory)
  if (root === sep) throw new Error("Select a project directory")
  const buildId = data.build?.id ?? data.buildId
  const manifest =
    manifestRaw === undefined ? undefined : Schema.decodeUnknownSync(IosSimulator.EvidenceManifest)(manifestRaw)
  const buildGitRevision = manifest && manifest.build.id === buildId ? manifest.build.gitRevision : undefined
  const signedSites = new Set(
    manifest && manifest.build.id === buildId ? manifest.entries.map((site) => siteKey(site)) : [],
  )
  const edges = new Map(
    data.nodes.flatMap((node) => (node.layoutConstraints ?? []).map((edge) => [edge.id, edge] as const)),
  )
  const instances = new Map<string, number>()
  for (const node of data.nodes)
    if (node.instanceId) instances.set(node.instanceId, (instances.get(node.instanceId) ?? 0) + 1)
  if (native) {
    const pathMatches = data.nodes.filter((node) => node.path.join("/") === native.nativePath)
    if (
      native.bundleId !== bundleId ||
      data.refresh?.sessionId !== native.runtimeSessionId ||
      data.build?.id !== native.buildId ||
      manifest?.build.id !== native.buildId ||
      instances.get(native.nativeInstanceId) !== 1 ||
      pathMatches.length !== 1 ||
      pathMatches[0].instanceId !== native.nativeInstanceId
    )
      throw new Error("The selected native view or its runtime session changed")
  }
  type Rect = (typeof data.nodes)[number]["frame"]
  const peer = peerIdentifier === undefined ? undefined : { identifier: peerIdentifier, frames: [] as Rect[] }
  type Direction = "ltr" | "rtl"
  const frames = new Map<string, { frame: Rect; direction?: Direction } | undefined>()
  function addFrame(id: string, frame: Rect | undefined, direction?: Direction) {
    // A repeated ID cannot identify one coordinate space unambiguously.
    frames.set(id, frames.has(id) || !frame ? undefined : { frame, direction })
  }
  for (const item of data.nodes) {
    if (
      peer &&
      peer.frames.length < 2 &&
      (item.identifier === peer.identifier || item.source?.identifier === peer.identifier)
    )
      peer.frames.push(item.frame)
    const measured = item.properties?.layoutDirection
    const direction = measured === "ltr" || measured === "rtl" ? measured : undefined
    if (item.instanceId) addFrame(item.instanceId, item.frame, direction)
    for (const guide of item.layoutGuides ?? []) addFrame(guide.id, guide.screenFrame, direction)
  }
  const files = new Map<string, Promise<SourceFile | undefined>>()
  const findFile = (file: string) => {
    const cached = files.get(file)
    if (cached) return cached
    const result = sourceFile(root, file)
    files.set(file, result)
    return result
  }
  const repositories = new Map<string, ReturnType<typeof repositoryAt>>()
  const matches = []
  let trackedHash: string | undefined
  if (typeof identifier !== "string") {
    if (isAbsolute(identifier.file) || identifier.file.split("/").some((p) => !p || p.startsWith(".")))
      throw new TrackedRangeError("Select a project-relative Swift file")
    const current = await findFile(identifier.file)
    if (!current || !current.direct || current.file !== identifier.file)
      throw new TrackedRangeError("Tracked source file is unavailable")
    trackedHash = current.hash
    if (identifier.sha256 && current.hash !== identifier.sha256)
      throw new TrackedRangeError("Tracked source file has changed")
    if (
      identifier.endLine < identifier.startLine ||
      identifier.endLine > current.lines.length ||
      (identifier.startColumn ?? 1) > current.lines[identifier.startLine - 1].length + 1 ||
      (identifier.endColumn ?? 1) > current.lines[identifier.endLine - 1].length + 1 ||
      (identifier.startLine === identifier.endLine &&
        identifier.startColumn !== undefined &&
        identifier.endColumn !== undefined &&
        identifier.endColumn < identifier.startColumn)
    )
      throw new TrackedRangeError("Invalid tracked source range")
  }
  for (const node of data.nodes) {
    if (native && node.instanceId !== native.nativeInstanceId) continue
    if (
      !native &&
      typeof identifier === "string" &&
      node.identifier !== identifier &&
      node.source?.identifier !== identifier
    )
      continue
    const { path, className, frame, constraints } = node
    const bindings = node.bindings ?? node.registrations?.map(({ line, ...rest }) => ({ ...rest, startLine: line }))
    const verified = []
    for (const { file, ...binding } of bindings ?? []) {
      if (typeof identifier !== "string" && basename(file) !== basename(identifier.file)) continue
      const eligible =
        buildId &&
        binding.buildId === buildId &&
        signedSites.has(siteKey({ file, ...binding })) &&
        (binding.kind !== "constraint" || (!!binding.targetId && edges.has(binding.targetId))) &&
        node.instanceId &&
        binding.instanceId === node.instanceId &&
        instances.get(node.instanceId) === 1
      const currentFile = eligible ? await findFile(file) : undefined
      const verifiedRange = verifyBinding(currentFile, binding)
      if (
        typeof identifier !== "string" &&
        (!verifiedRange ||
          verifiedRange.file !== identifier.file ||
          verifiedRange.sha256 !== trackedHash ||
          verifiedRange.endLine < identifier.startLine ||
          verifiedRange.startLine > identifier.endLine ||
          (verifiedRange.endLine === identifier.startLine &&
            identifier.startColumn !== undefined &&
            verifiedRange.endColumn <= identifier.startColumn) ||
          (verifiedRange.startLine === identifier.endLine &&
            identifier.endColumn !== undefined &&
            !(identifier.startLine === identifier.endLine && identifier.startColumn === identifier.endColumn) &&
            verifiedRange.startColumn >= identifier.endColumn))
      )
        continue
      let source
      if (verifiedRange && currentFile) {
        signal?.throwIfAborted()
        const fileIdModule = /^([A-Za-z_][A-Za-z_0-9]*)\/[^/]+\.swift$/.exec(file)?.[1]
        const workspaceAbsolutePath = join(root, verifiedRange.file)
        const parent = dirname(workspaceAbsolutePath)
        const repo = repositories.get(parent) ?? repositoryAt(parent)
        repositories.set(parent, repo)
        const [revision, declaration] = await Promise.all([
          repo,
          swiftDeclaration(currentFile, verifiedRange.startLine, verifiedRange.endLine, signal),
        ])
        signal?.throwIfAborted()
        source = {
          ...verifiedRange,
          ...declaration,
          ...(fileIdModule && { fileIdModule }),
          workspaceAbsolutePath,
          ...(revision && {
            gitHead: revision.head,
            repositoryPath: revision.prefix + basename(workspaceAbsolutePath),
          }),
          ...(buildGitRevision && { buildGitRevision }),
          origin: { startLine: binding.startLine, endLine: binding.endLine, sha256: binding.fileSHA256 },
        }
      }
      const { evidence, ...summary } = binding
      verified.push({
        ...summary,
        verification: source?.confidence ?? ("unverified" as const),
        ...(source && { source, evidence }),
      })
    }
    if (typeof identifier !== "string" && !verified.length) continue
    const details = new Map((node.layoutConstraints ?? []).map((edge) => [edge.id, edge]))
    for (const binding of bindings ?? []) {
      const edge = binding.targetId && edges.get(binding.targetId)
      if (edge) details.set(edge.id, edge)
    }
    const related = new Map<string, Rect>()
    const directions = new Map<string, Direction>()
    for (const edge of details.values()) {
      for (const id of [edge.firstItem, edge.secondItem]) {
        const frame = id && frames.get(id)
        if (!id || !frame) continue
        related.set(id, frame.frame)
        if (frame.direction) directions.set(id, frame.direction)
      }
    }
    const properties = {
      ...node.properties,
      ...((node.properties?.layoutDirection === "ltr" || node.properties?.layoutDirection === "rtl") && {
        uiLayoutDirection: node.properties.layoutDirection,
      }),
      ...(node.appearance && { alpha: node.appearance.alpha, isHidden: node.appearance.isHidden }),
      ...(node.appearance?.backgroundColor &&
        Object.fromEntries(
          Object.entries(node.appearance.backgroundColor).map(([k, v]) => ["backgroundColor." + k, v]),
        )),
    }
    const axIdentifier = node.identifier || node.source?.identifier
    const match = {
      ...(axIdentifier !== undefined && { identifier: axIdentifier }),
      ...((node.layoutConstraints || details.size) && { constraintDetails: [...details.values()] }),
      ...(directions.size > 0 && { relatedDirections: Object.fromEntries(directions) }),
      ...(related.size > 0 && { relatedFrames: Object.fromEntries(related) }),
      ...(node.safeAreaFrame && { safeAreaFrame: node.safeAreaFrame }),
      ...(node.geometry && { geometry: node.geometry }),
      ...(node.layoutGuides && { layoutGuides: node.layoutGuides }),
      ...(node.appearance && { appearance: node.appearance }),
      ...(Object.keys(properties).length > 0 && { properties }),
      path,
      className,
      frame,
      constraints,
      ...(node.instanceId && { instanceId: node.instanceId }),
      ...(bindings && { bindings: verified }),
    }
    const anchor = node.source
    if (!anchor || (!native && anchor.identifier !== identifier)) {
      matches.push(match)
      continue
    }
    const source = resolveAnchor(await findFile(anchor.file), anchor)
    matches.push(source ? { ...match, source } : match)
  }
  return {
    ...(peer && { peer }),
    capturedAt: data.capturedAt,
    ...(data.refresh && { runtimeSessionId: data.refresh.sessionId }),
    ...(data.previewEnabled !== undefined && { previewEnabled: data.previewEnabled }),
    ...(data.previewActive !== undefined && { previewActive: data.previewActive }),
    ...(data.screen && { screen: data.screen }),
    matches,
    ...(buildId && { build: { id: buildId, ...(buildGitRevision && { gitRevision: buildGitRevision }) } }),
  }
}

async function repositoryAt(directory: string) {
  try {
    // Observe the repository containing this source, independent of the server's own Git environment.
    const { stdout } = await run("git", ["-C", directory, "rev-parse", "--show-prefix", "HEAD"], {
      env: { PATH: process.env.PATH, GIT_OPTIONAL_LOCKS: "0" },
      timeout: 3000,
      maxBuffer: 65536,
    })
    const result = /^([^\n]*)\n([0-9a-f]{40}|[0-9a-f]{64})\n$/.exec(stdout)
    if (result) return { prefix: result[1], head: result[2] }
  } catch {
    // Non-Git workspaces and unborn HEADs still have verifiable file hashes.
  }
}

function siteKey(site: (typeof IosSimulator.EvidenceManifest.Type.entries)[number]) {
  return JSON.stringify([site.file, site.startLine, site.endLine, site.fingerprint, site.fileSHA256, site.evidence])
}
type SourceFile = { file: string; direct: boolean; text: string; lines: string[]; hash: string }
const sha256 = (input: Buffer | string) => createHash("sha256").update(input).digest("hex")
async function sourceFile(root: string, file: string): Promise<SourceFile | undefined> {
  if (file.split("/").some((p) => p.startsWith(".")) || !file.endsWith(".swift")) return
  const original = resolve(root, file)
  const direct = original.startsWith(root + sep) && (await realpath(original).catch(() => undefined))
  if (direct && direct !== original) return
  const candidate = direct || (await relocatedFile(root, file))
  if (!candidate) return
  const bytes = await scopedBytes(root, candidate)
  const text = bytes.toString("utf8").replaceAll("\r\n", "\n")
  return { file: relative(root, candidate), direct: !!direct, text, lines: text.split("\n"), hash: sha256(bytes) }
}

type Binding = NonNullable<NonNullable<(typeof IosSimulator.RuntimeExport.Type.nodes)[number]["bindings"]>[number]>
function verifyBinding(file: SourceFile | undefined, binding: Omit<Binding, "file">) {
  if (
    !file ||
    !binding.evidence.trim() ||
    !/^[a-f0-9]{64}$/.test(binding.fileSHA256) ||
    sha256(binding.evidence) !== binding.fingerprint ||
    binding.startLine < 1 ||
    binding.endLine < binding.startLine
  )
    return
  const snippet = binding.evidence.split("\n")
  if (snippet.length !== binding.endLine - binding.startLine + 1) return
  let line = binding.startLine
  if (file.hash === binding.fileSHA256) {
    if (file.lines.slice(line - 1, binding.endLine).join("\n") !== binding.evidence) return
  } else {
    const block = "\n" + binding.evidence + "\n"
    const text = "\n" + file.text + "\n"
    const at = text.indexOf(block)
    // Adjacent duplicate blocks share one delimiter.
    if (at < 0 || text.indexOf(block, at + 1) >= 0) return
    line = text.slice(0, at + 1).split("\n").length - 1
  }
  const confidence = file.direct && file.hash === binding.fileSHA256 ? ("exact" as const) : ("relocated" as const)
  return {
    file: file.file,
    startColumn: 1,
    endColumn: snippet[snippet.length - 1].length + 1,
    snippet: binding.evidence,
    sha256: file.hash,
    startLine: line,
    endLine: line + snippet.length - 1,
    confidence,
    evidenceKind: "fingerprint" as const,
  }
}

function resolveAnchor(file: SourceFile | undefined, anchor: { line: number; identifier: string }) {
  if (!file || anchor.line < 1) return
  const { text } = file
  const literal = JSON.stringify(anchor.identifier)
  let previousLine = 1
  let previousOffset = 0
  const ranges = []
  for (const match of text.matchAll(/\.inspectorSource\s*\(\s*/g)) {
    const position = match.index + match[0].length
    if (!text.startsWith(literal, position)) continue
    const startLine = previousLine + text.slice(previousOffset, match.index).split("\n").length - 1
    previousLine = startLine
    previousOffset = match.index
    const endLine = startLine + match[0].split("\n").length - 1
    ranges.push({ startLine, endLine })
  }
  const range = ranges.find((r) => r.startLine === anchor.line) ?? (ranges.length === 1 ? ranges[0] : undefined)
  if (!range) return
  const confidence = "heuristic" as const
  return {
    file: file.file,
    ...range,
    confidence,
    evidenceKind: "identifier" as const,
    evidenceLabel: "identifier candidate" as const,
  }
}

// Node does not expose openat/renameat. Pin each directory in the untrusted
// app container by descriptor so a renamed directory or symlink cannot redirect the write.
const writeRequest = `import os, sys
root, session, nonce = sys.argv[1:4]
import json, re
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
directory = os.open(root, flags)
for component in ("Library", "Caches", "OpenCodeInspector"):
    child = os.open(component, flags, dir_fd=directory)
    os.close(directory)
    directory = child
payload = {"version":1,"sessionId":session,"nonce":nonce}
if len(sys.argv) > 4:
    slot = "capture-" + nonce
    def remove_slot(name):
        # Detach the mailbox name before cleanup so an interrupted producer cannot publish another page.
        closing = "." + name + ".closing"
        try: os.rename(name, closing, src_dir_fd=directory, dst_dir_fd=directory)
        except FileNotFoundError: pass
        try: sub = os.open(closing, flags, dir_fd=directory)
        except FileNotFoundError: return
        try:
            with os.scandir(sub) as entries:
                for entry in entries:
                    if entry.name in ("pending", "input.json", "reply.json") or re.fullmatch(r"nodes-(?:0|[1-9][0-9]{0,3})[.]json", entry.name):
                        try: os.unlink(entry.name, dir_fd=sub)
                        except FileNotFoundError: pass
        finally: os.close(sub)
        try: os.rmdir(closing, dir_fd=directory)
        except FileNotFoundError: pass
    if sys.argv[4] == "cleanup":
        remove_slot(slot)
        try: os.unlink("." + nonce + ".tmp", dir_fd=directory)
        except FileNotFoundError: pass
        sys.exit(0)
    # A killed host might leave an unconsumed ticket for a suspended application.
    import time
    with os.scandir(directory) as entries:
        for entry in entries:
            name = entry.name[1:-8] if entry.name.startswith(".capture-") and entry.name.endswith(".closing") else entry.name
            if re.fullmatch(r"capture-[A-F0-9]{8}(?:-[A-F0-9]{4}){3}-[A-F0-9]{12}", name):
                try:
                    if entry.is_dir(follow_symlinks=False) and entry.stat(follow_symlinks=False).st_mtime < time.time()-60:
                        remove_slot(name)
                except OSError: pass
    os.mkdir(slot, 0o700, dir_fd=directory)
    sub = os.open(slot, flags, dir_fd=directory)
    os.close(os.open("pending", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=sub))
    payload["version"] = json.loads(sys.argv[4])["version"]
    fd = os.open("input.json", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=sub)
    with os.fdopen(fd, "w") as stream: json.dump({**payload, **json.loads(sys.argv[4])}, stream, ensure_ascii=False)
    os.close(sub)
name = "." + nonce + ".tmp"
fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
try:
    with os.fdopen(fd, "w") as stream:
        json.dump(payload,stream)
    os.replace(name, "request.json", src_dir_fd=directory, dst_dir_fd=directory)
finally:
    try: os.unlink(name, dir_fd=directory)
    except FileNotFoundError: pass
    os.close(directory)`

async function runtimeGraph(container: string, native: boolean) {
  const bytes = await scopedBytes(
    container,
    join(container, "Library/Caches/OpenCodeInspector/v1.json"),
    native ? sceneBytes : limit,
  )
  const data = JSON.parse(bytes.toString("utf8"))
  if (native && (!Array.isArray(data?.nodes) || data.nodes.length > sceneNodes))
    throw new Error("The native source graph exceeds the view scene limit")
  return Schema.decodeUnknownSync(IosSimulator.RuntimeExport)(data)
}

async function freshExport(
  container: string,
  initial: typeof sceneDiscovery.Type,
  signal: AbortSignal,
  native: boolean,
  watchHeader: boolean,
) {
  if (!initial.refresh?.sessionId || !initial.build?.id)
    throw new Error("The running app has not enabled live Inspector refresh")
  const nonce = randomUUID().toUpperCase()
  const key = container
  if (pendingRefresh.has(key)) throw new Error("An Inspector refresh is already pending for this app")
  pendingRefresh.add(key)
  try {
    await run("/usr/bin/python3", ["-I", "-S", "-c", writeRequest, container, initial.refresh.sessionId, nonce], {
      signal,
      timeout: 5000,
    })
    const deadline = performance.now() + 10000
    while (performance.now() < deadline) {
      await delay(125, undefined, { signal })
      if (watchHeader) {
        const header = await readSceneDiscovery(container)
        if (
          header?.bundleId !== initial.bundleId ||
          header.build?.id !== initial.build.id ||
          header.refresh?.sessionId !== initial.refresh.sessionId
        )
          throw new Error("The app or inspector session changed during capture")
        if (header.refresh.nonce !== nonce) continue
      }
      const next = await runtimeGraph(container, native)
      if (
        next.bundleId !== initial.bundleId ||
        next.build?.id !== initial.build.id ||
        next.refresh?.sessionId !== initial.refresh.sessionId
      )
        throw new Error("The app or inspector session changed during capture")
      if (next.refresh.nonce === nonce) return next
    }
    throw new Error("The app did not acknowledge the Inspector refresh")
  } finally {
    pendingRefresh.delete(key)
  }
}
const pendingRefresh = new Set<string>()
export async function appContainer(udid: string, bundleId: string, kind: "app" | "data", signal: AbortSignal) {
  const { stdout } = await run("/usr/bin/xcrun", ["simctl", "get_app_container", udid, bundleId, kind], {
    signal,
    env: simulatorToolEnvironment(),
    timeout: 20000,
  })
  const path = stdout.trim()
  if (!isAbsolute(path) || resolve(path) === sep) throw new Error("Invalid simulator app container")
  return realpath(path)
}

const sceneDiscovery = Schema.Struct({
  bundleId: IosSimulator.RuntimeExport.fields.bundleId,
  build: IosSimulator.RuntimeExport.fields.build,
  refresh: IosSimulator.RuntimeExport.fields.refresh,
})

export async function readSceneDiscovery(container: string) {
  const path = join(container, "Library/Caches/OpenCodeInspector/view-scene-info.json")
  const bytes = await scopedBytes(container, path, 8192).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  return bytes && Schema.decodeUnknownSync(sceneDiscovery)(JSON.parse(bytes.toString("utf8")))
}

async function sourceGraph(
  container: string,
  bundleId: string,
  native: typeof IosSimulator.ViewLayerInput.Type | undefined,
  fresh: boolean,
  signal: AbortSignal,
) {
  if (native) {
    const matches = (graph: typeof sceneDiscovery.Type) =>
      graph.bundleId === bundleId &&
      graph.refresh?.sessionId === native.runtimeSessionId &&
      graph.build?.id === native.buildId
    const header = await readSceneDiscovery(container)
    if (header && matches(header)) return freshExport(container, header, signal, true, true)
    // A legacy SDK can inherit the previous build's discovery file in its app container.
    const graph = await runtimeGraph(container, true)
    if (!matches(graph)) throw new Error("The selected native view or its runtime session changed")
    return freshExport(container, graph, signal, true, false)
  }
  const graph = await runtimeGraph(container, false)
  if (graph.bundleId !== bundleId) throw new Error("Inspector export belongs to another bundle")
  return fresh ? freshExport(container, graph, signal, false, false) : graph
}

async function captureApp<T>(
  directory: string,
  udid: string,
  input: typeof IosSimulator.ViewSceneInput.Type,
  capability: "componentCapture" | "viewHierarchy",
  argsForSDK: Record<string, string | boolean>,
  signal: AbortSignal,
  decode: (
    receipt: Record<string, unknown>,
    identity: { bundleId: string; buildId: string; runtimeSessionId: string; capturedAt: string },
    readPage: (index: number, maxBytes: number) => Promise<Buffer>,
  ) => T | Promise<T>,
) {
  Schema.decodeUnknownSync(IosSimulator.ViewSceneInput)(input)
  const unavailable =
    capability === "viewHierarchy"
      ? "The running app has not enabled native view scene capture"
      : "The running app has not enabled app-bound component capture"
  if ((await realpath(directory)) === sep) throw new Error("Select a project directory")
  const container = await appContainer(udid, input.bundleId, "data", signal)
  const mailbox = join(container, "Library/Caches/OpenCodeInspector")
  async function legacy() {
    return runtimeGraph(container, false).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") throw new Error(unavailable)
      throw cause
    })
  }
  async function installedBuild() {
    const bundle = await appContainer(udid, input.bundleId, "app", signal)
    const manifest = Schema.decodeUnknownSync(IosSimulator.EvidenceManifest)(
      JSON.parse((await scopedBytes(bundle, join(bundle, "InspectorEvidence.json"))).toString("utf8")),
    )
    return manifest.build.id
  }
  const small = capability === "viewHierarchy" ? await readSceneDiscovery(container) : undefined
  const installed = small ? await installedBuild() : undefined
  // An older installed SDK can inherit a stale capability file from a previous build.
  const raw = small?.build && small.build.id === installed ? small : await legacy()
  if (raw.bundleId !== input.bundleId || !raw.refresh?.[capability] || !raw.build?.id) throw new Error(unavailable)
  const buildId = raw.build.id
  const runtimeSessionId = raw.refresh.sessionId
  if ((installed ?? (await installedBuild())) !== buildId) throw new Error("The installed build changed")
  if (pendingRefresh.has(container)) throw new Error("An Inspector refresh is already pending for this app")
  pendingRefresh.add(container)
  const nonce = randomUUID().toUpperCase()
  const slot = join(mailbox, "capture-" + nonce)
  const args = ["-I", "-S", "-c", writeRequest, container, runtimeSessionId, nonce]
  const issued = Date.now()
  try {
    const request = {
      version: capability === "viewHierarchy" ? 3 : 2,
      bundleId: input.bundleId,
      ...argsForSDK,
      buildId,
      expiresAt: (issued + 10000) / 1000,
    }
    await run("/usr/bin/python3", [...args, JSON.stringify(request)], { signal, timeout: 5000 })
    while (Date.now() <= issued + 10000) {
      await delay(100, undefined, { signal })
      const data = await scopedBytes(
        container,
        join(slot, "reply.json"),
        capability === "viewHierarchy" ? 4 * 1024 * 1024 : 1200000,
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
      })
      if (!data) continue
      const r = JSON.parse(data.toString("utf8"))
      if (
        r.nonce !== nonce ||
        r.bundleId !== input.bundleId ||
        r.buildId !== buildId ||
        r.sessionId !== runtimeSessionId
      )
        throw new Error("Unexpected component capture receipt")
      if (typeof r.error === "string") throw new Error(r.error.slice(0, 512))
      const time = typeof r.capturedAt === "string" ? Date.parse(r.capturedAt) : NaN
      if (!Number.isFinite(time) || time < issued - 1000 || time > Date.now() + 1000)
        throw new Error("Invalid capture timestamp")
      const result = await decode(
        r,
        { bundleId: input.bundleId, buildId, runtimeSessionId, capturedAt: r.capturedAt },
        (index, maxBytes) => scopedBytes(slot, join(slot, "nodes-" + index + ".json"), maxBytes),
      )
      if ((await installedBuild()) !== buildId) throw new Error("The installed build changed")
      if (raw === small) {
        const current = await readSceneDiscovery(container)
        if (
          current?.bundleId !== input.bundleId ||
          current.build?.id !== buildId ||
          current.refresh?.sessionId !== runtimeSessionId
        )
          throw new Error("The app or inspector session changed during capture")
      }
      return result
    }
    throw new Error("The foreground app did not acknowledge the capture request")
  } finally {
    try {
      await run("/usr/bin/python3", [...args, "cleanup"], { timeout: 5000 })
    } finally {
      pendingRefresh.delete(container)
    }
  }
}

export const captureComponent = Effect.fn(function* (
  directory: string,
  input: { udid: string; bundleId: string; identifier: string },
) {
  const udid = yield* selectDevice(input.udid)
  return yield* Effect.tryPromise({
    try: (signal) =>
      captureApp(
        directory,
        udid,
        input,
        "componentCapture",
        {
          identifier: Schema.decodeUnknownSync(Schema.NonEmptyString.check(Schema.isMaxLength(1024)))(input.identifier),
        },
        signal,
        (r, identity) => {
          const prefix = "data:image/png;base64,"
          if (
            r.identifier !== input.identifier ||
            typeof r.image !== "string" ||
            r.image.length > 1048576 ||
            !r.image.startsWith(prefix)
          )
            throw new Error("Invalid component capture")
          const png = Buffer.from(r.image.slice(prefix.length), "base64")
          if (
            png.length < 33 ||
            !png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
            png.toString("ascii", 12, 16) !== "IHDR" ||
            !png.readUInt32BE(16) ||
            !png.readUInt32BE(20) ||
            Math.max(png.readUInt32BE(16), png.readUInt32BE(20)) > 480
          )
            throw new Error("Invalid component PNG")

          return {
            image: r.image,
            capturedAt: identity.capturedAt,
            buildId: identity.buildId,
            runtimeSessionId: identity.runtimeSessionId,
          }
        },
      ),
    catch: (cause) =>
      new SimulatorError({ message: cause instanceof Error ? cause.message : "Unable to capture component" }),
  })
})

export const viewScene = Effect.fn(function* (
  directory: string,
  input: typeof IosSimulator.ViewSceneInput.Type,
  includeTextures = input.includeTextures ?? true,
) {
  const udid = yield* selectDevice(input.udid)
  return yield* Effect.tryPromise({
    try: (signal) =>
      captureApp(
        directory,
        udid,
        input,
        "viewHierarchy",
        { includeTextures, paged: true },
        signal,
        async (r, identity, readPage) => {
          if (r.version !== 3) throw new Error("Unexpected view scene receipt")
          const nodes = await readSceneNodes(r, readPage, signal)
          return decodeViewScene({ ...r, ...identity, nodes })
        },
      ),
    catch: (cause) =>
      new SimulatorError({ message: cause instanceof Error ? cause.message : "Unable to capture native view scene" }),
  })
})
type NativeLayerIdentity = Pick<
  (typeof IosSimulator.ViewSceneOutput.Type)["nodes"][number],
  "path" | "instanceId" | "siblingIndex" | "parentId"
>
export function validateNativeLayerIdentities(nodes: readonly NativeLayerIdentity[]) {
  const paths = new Map<string, string>()
  const ids = new Set<string>()
  for (const node of nodes) {
    const key = node.path.join("/")
    if (node.path.at(-1) !== node.siblingIndex) throw new Error("Invalid native layer sibling order")
    if (paths.has(key) || ids.has(node.instanceId)) throw new Error("Ambiguous native layer identity")
    ids.add(node.instanceId)
    paths.set(key, node.instanceId)
  }
  for (const n of nodes) {
    const parent = paths.get(n.path.slice(0, -1).join("/"))
    if ((n.path.length > 1 && !parent) || parent !== n.parentId) throw new Error("Invalid native layer parent")
  }
}
export function decodeViewScene(raw: unknown) {
  const scene = Option.getOrUndefined(Schema.decodeUnknownOption(IosSimulator.ViewSceneOutput)(raw))
  if (!scene) throw new Error("Invalid or oversized native view scene")
  if (scene.omittedSubtrees !== undefined && scene.truncated !== scene.omittedSubtrees > 0)
    throw new Error("Invalid native layer truncation count")
  validateNativeLayerIdentities(scene.nodes)
  let total = 0,
    count = 0
  for (const node of scene.nodes) {
    const t = node.texture
    if (t.kind === "isolated") {
      const prefix = "data:image/png;base64,"
      if (!t.image.startsWith(prefix) || /[^A-Za-z0-9+/=]/.test(t.image.slice(prefix.length)))
        throw new Error("Invalid layer PNG")
      const data = Buffer.from(t.image.slice(prefix.length), "base64")
      if (data.toString("base64") !== t.image.slice(prefix.length)) throw new Error("Invalid layer PNG encoding")
      total += data.length
      count++
      if (
        count > 64 ||
        total > 1024 * 1024 ||
        data.length < 33 ||
        data.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
        data.toString("ascii", 12, 16) !== "IHDR" ||
        data.readUInt32BE(16) !== t.pixelWidth ||
        data.readUInt32BE(20) !== t.pixelHeight
      )
        throw new Error("Invalid or oversized native layer texture")
    }
  }
  return scene
}
export function selectedViewLayer(
  scene: typeof IosSimulator.ViewSceneOutput.Type,
  input: typeof IosSimulator.ViewLayerInput.Type,
): typeof IosSimulator.ViewLayerOutput.Type {
  const { bundleId, buildId, runtimeSessionId, capturedAt, truncated } = scene
  const selected = scene.nodes.find(
    (n) => n.instanceId === input.nativeInstanceId && n.path.join("/") === input.nativePath,
  )
  if (
    !selected ||
    bundleId !== input.bundleId ||
    runtimeSessionId !== input.runtimeSessionId ||
    buildId !== input.buildId
  )
    throw new Error("The selected native view or its runtime session changed")
  const { texture, ...layer } = selected
  const relative = (n: typeof selected) => ({
    instanceId: n.instanceId,
    path: n.path,
    className: n.className,
    ...(n.identifier !== undefined && { identifier: n.identifier }),
  })
  const parent = scene.nodes.find((n) => n.instanceId === selected.parentId)
  const children = scene.nodes.filter((n) => n.parentId === selected.instanceId)
  return {
    bundleId,
    buildId,
    runtimeSessionId,
    capturedAt,
    layer,
    ...(parent && { parent: relative(parent) }),
    children: children.slice(0, 16).map(relative),
    childCount: children.length,
    truncated: truncated || children.length > 16,
  }
}
export function viewScenePermission(input: typeof IosSimulator.ViewSceneInput.Type) {
  return {
    action: "ios_simulator_view_scene",
    resources: [input.udid + "/" + input.bundleId],
    save: ["*"],
    metadata: input,
  }
}

const lookup = Effect.fn(function* (
  directory: string,
  input: typeof IosSimulator.SourceMapInput.Type | typeof IosSimulator.SourceTargetsInput.Type,
) {
  const exact =
    "identifier" in input &&
    [input.nativePath, input.nativeInstanceId, input.runtimeSessionId, input.buildId].some((v) => v !== undefined)
  const native = exact
    ? Option.getOrUndefined(Schema.decodeUnknownOption(IosSimulator.ViewLayerInput)(input))
    : undefined
  if (exact && !native)
    return yield* Effect.fail(
      new NativeSelectorError("Select a native instance with its path, build and runtime session"),
    )
  if ("identifier" in input && !native && !input.identifier)
    return yield* Effect.fail(new NativeSelectorError("Select a component identifier"))
  const udid = yield* selectDevice(input.udid)
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const container = await appContainer(udid, input.bundleId, "data", signal)
      const raw = await sourceGraph(
        container,
        input.bundleId,
        native,
        "capture" in input && input.capture === "fresh",
        signal,
      )
      let manifest: typeof IosSimulator.EvidenceManifest.Type | undefined
      if (raw.build || raw.buildId) {
        const bundle = await appContainer(udid, input.bundleId, "app", signal)
        const bytes = await scopedBytes(bundle, join(bundle, "InspectorEvidence.json")).catch(
          (cause: NodeJS.ErrnoException) => {
            if (cause.code !== "ENOENT") throw cause
          },
        )
        if (bytes)
          manifest = Schema.decodeUnknownSync(IosSimulator.EvidenceManifest)(JSON.parse(bytes.toString("utf8")))
      }
      if ("capture" in input && input.capture === "fresh" && (!manifest || manifest.build.id !== raw.build?.id))
        throw new Error("The installed build does not match the fresh inspector export")
      return mapRuntimeExport(
        directory,
        input.bundleId,
        "identifier" in input ? input.identifier : input,
        raw,
        manifest,
        signal,
        "peerIdentifier" in input ? input.peerIdentifier : undefined,
        native,
      )
    },
    catch: (cause) =>
      cause instanceof TrackedRangeError
        ? cause
        : new SimulatorError({ message: cause instanceof Error ? cause.message : "Unable to read inspector export" }),
  })
})

export function sourceMapPermission(input: typeof IosSimulator.SourceMapInput.Type) {
  return {
    action: "ios_simulator_source_map",
    resources: [input.udid + "/" + input.bundleId],
    save: ["*"],
    metadata: input,
  }
}

export function sourceTargetsPermission(input: typeof IosSimulator.SourceTargetsInput.Type) {
  return {
    action: "ios_simulator_source_targets",
    resources: [input.udid + "/" + input.bundleId, input.file],
    save: ["*"],
    metadata: input,
  }
}

export const sourceMap = (directory: string, input: typeof IosSimulator.SourceMapInput.Type) => lookup(directory, input)
export const sourceTargets = (directory: string, input: typeof IosSimulator.SourceTargetsInput.Type) =>
  lookup(directory, input).pipe(
    Effect.map(({ matches, ...info }) => ({
      ...info,
      selectionBasis: input.sha256 === undefined ? ("currentWorkspace" as const) : ("matchedFileHash" as const),
      matches: matches.flatMap((node) =>
        (node.bindings ?? []).flatMap((binding) =>
          binding.source
            ? [
                {
                  identifier: node.identifier ?? "",
                  instanceId: binding.instanceId,
                  path: node.path,
                  frame: node.frame,
                  kind: binding.kind,
                  name: binding.name,
                  source: binding.source,
                },
              ]
            : [],
        ),
      ),
    })),
  )
