import { IosSimulator } from "@opencode/schema/ios-simulator"
import { Effect, Schema } from "effect"
import { execFile } from "node:child_process"
import { lstat, realpath } from "node:fs/promises"
import { join, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { isFrameDeviceId } from "./ios-simulator-frame.js"
import { appContainer, readSceneDiscovery, scopedBytes, validateNativeLayerIdentities } from "./ios-simulator-source.js"
import { selectDevice, SimulatorError } from "./ios-simulator.js"

const exec = promisify(execFile)
type Lease = { version: number; bundleId: string; buildId: string; sessionId: string; expiresAt: number }
type Input = typeof IosSimulator.InspectionFrameInput.Type
type Output = typeof IosSimulator.InspectionFrameOutput.Type
type Sample = Extract<Output, { kind: "frame" }>
const unavailable = { kind: "unavailable" } as const
const mailbox = "Library/Caches/OpenCodeInspector"

// The app owns the components below its container. Pin each directory descriptor before
// creating the temporary file, then replace the lease atomically in that same directory.
const issueLease = `import json, os, sys, uuid
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
fd = os.open(sys.argv[1], flags)
for component in ("Library","Caches","OpenCodeInspector"):
    child = os.open(component, flags, dir_fd=fd)
    os.close(fd)
    fd = child
tmp = ".inspection-lease-" + uuid.uuid4().hex
out = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_WRONLY, 0o600, dir_fd=fd)
try:
    with os.fdopen(out, "w") as stream: stream.write(sys.argv[2])
    os.replace(tmp,"inspection-lease.json",src_dir_fd=fd,dst_dir_fd=fd)
finally:
    try: os.unlink(tmp,dir_fd=fd)
    except FileNotFoundError: pass
    os.close(fd)`

export async function writeInspectionLease(root: string, lease: Lease, signal: AbortSignal) {
  await exec("/usr/bin/python3", ["-I", "-S", "-c", issueLease, root, JSON.stringify(lease)], { signal, timeout: 2000 })
}

// simctl can hardlink unchanged signed resources across installations. Only the
// installed bundle gets this exception; all mutable mailbox reads still require nlink=1.
const sealedBuild = `import hashlib, json, os, plistlib, stat, subprocess, sys
app = sys.argv[1]
dirs = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
root = os.open(app, dirs)
sig = os.open("_CodeSignature", dirs, dir_fd=root)
def resource(directory, name, limit):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, "rb") as file:
        meta = os.fstat(file.fileno())
        if not stat.S_ISREG(meta.st_mode) or meta.st_size > limit: raise ValueError("Invalid signed resource")
        data = file.read(limit + 1)
        if len(data) != meta.st_size: raise ValueError("Changed signed resource")
        return data
seal = resource(sig, "CodeResources", 16 * 1024 * 1024)
manifest = resource(root, "InspectorEvidence.json", 8 * 1024 * 1024)
subprocess.run(["/usr/bin/codesign", "--verify", "--strict", app], check=True, capture_output=True, timeout=8)
if seal != resource(sig, "CodeResources", 16 * 1024 * 1024): raise ValueError("Signature changed")
entry = plistlib.loads(seal)["files2"]["InspectorEvidence.json"]
if entry["hash2"] != hashlib.sha256(manifest).digest(): raise ValueError("Manifest is not sealed")
build = json.loads(manifest)["build"]["id"]
if not isinstance(build, str) or not 0 < len(build) <= 256: raise ValueError("Invalid build id")
print(json.dumps(build))`

export async function installedInspectionBuild(app: string, signal: AbortSignal) {
  const path = join(app, "InspectorEvidence.json")
  if ((await lstat(path)).nlink > 1) {
    const { stdout } = await exec("/usr/bin/python3", ["-I", "-S", "-c", sealedBuild, app], {
      signal,
      timeout: 10000,
      maxBuffer: 4096,
    })
    return Schema.decodeUnknownSync(Schema.NonEmptyString)(JSON.parse(stdout))
  }
  const bytes = await scopedBytes(app, path)
  return Schema.decodeUnknownSync(IosSimulator.EvidenceManifest)(JSON.parse(bytes.toString("utf8"))).build.id
}

async function resolveInstallation(directory: string, input: Input, signal: AbortSignal) {
  if ((await realpath(directory)) === sep) throw new Error("Select a project directory")
  const device = await Effect.runPromise(selectDevice(input.udid.toUpperCase()), { signal })
  const container = await appContainer(device, input.bundleId, "data", signal)
  const header = await readSceneDiscovery(container)
  if (!header?.refresh?.inspectionFrame || header.bundleId !== input.bundleId || !header.build?.id) return
  const app = await appContainer(device, input.bundleId, "app", signal)
  const buildId = await installedInspectionBuild(app, signal)
  if (buildId === header.build.id) return { container, buildId, sessionId: header.refresh.sessionId }
}

type Installation = NonNullable<Awaited<ReturnType<typeof resolveInstallation>>>
type State = {
  installed?: Installation
  resolveAfter: number
  runtime?: string
  leaseStart: number
  leaseUntil: number
  renewal?: { controller: AbortController; result: Promise<void> }
  renewAt: number
  sequence: number
  latest?: Sample
  flight?: { result: Promise<Sample | undefined>; controller: AbortController; readers: number }
  readers: number
  stopRenewal?: ReturnType<typeof setTimeout>
  expiry?: ReturnType<typeof setTimeout>
}

function invalidateInstallation(state: State) {
  state.renewal?.controller.abort()
  state.installed = undefined
  state.latest = undefined
  state.runtime = undefined
  state.leaseUntil = 0
  state.renewAt = 0
}

export function inspectionFrameReader(
  resolve = resolveInstallation,
  writeLease = writeInspectionLease,
  leaseClock = Date.now,
) {
  const states = new Map<string, State>()
  async function sample(state: State, directory: string, input: Input, signal: AbortSignal) {
    if (!state.installed && Date.now() >= state.resolveAfter) {
      const resolved = await resolve(directory, input, signal).catch(() => undefined)
      signal.throwIfAborted()
      state.installed = resolved
      state.resolveAfter = resolved ? 0 : Date.now() + 2000
    }
    const installed = state.installed
    if (!installed) return
    const { container, buildId } = installed
    const header = await readSceneDiscovery(container).catch(() => undefined)
    const runtime = header?.refresh?.sessionId
    if (
      !runtime ||
      runtime !== installed.sessionId ||
      !header.refresh?.inspectionFrame ||
      header.bundleId !== input.bundleId ||
      header.build?.id !== buildId
    ) {
      invalidateInstallation(state)
      return
    }
    const now = leaseClock()
    if (runtime !== state.runtime) {
      state.sequence = 0
      state.runtime = runtime
      state.latest = undefined
    }
    if (!state.renewal && now >= state.renewAt) {
      const controller = new AbortController()
      const until = now + 4000
      const result = writeLease(
        container,
        { version: 1, bundleId: input.bundleId, buildId, sessionId: runtime, expiresAt: until / 1000 },
        controller.signal,
      )
        .then(() => {
          if (controller.signal.aborted) return
          if (leaseClock() >= state.leaseUntil) {
            state.leaseStart = state.leaseUntil ? leaseClock() : now
            state.latest = undefined
          }
          state.leaseUntil = until
          state.renewAt = now + 2000
        })
        .catch(() => {
          if (!controller.signal.aborted) state.renewAt = leaseClock() + 100
        })
        .finally(() => {
          state.renewal = undefined
        })
      state.renewal = { controller, result }
    }
    // An in-flight renewal cannot extend the previous grant until its atomic write succeeds.
    if (now >= state.leaseUntil) {
      await state.renewal?.result
      if (leaseClock() >= state.leaseUntil) return
    }
    signal.throwIfAborted()
    const bytes = await scopedBytes(container, join(container, mailbox, "inspection-latest.json"), 4 * 1024 * 1024)
    const raw = JSON.parse(bytes.toString("utf8"))
    if (
      raw?.version !== 1 ||
      raw.bundleId !== input.bundleId ||
      raw.buildId !== buildId ||
      raw.runtimeSessionId !== runtime
    )
      return
    const captured = Date.parse(raw.capturedAt)
    if (
      !Number.isFinite(captured) ||
      captured < state.leaseStart ||
      captured < Date.now() - 1000 ||
      captured > Date.now()
    )
      return
    if (raw.sequence < state.sequence || (raw.sequence === state.sequence && !state.latest)) return
    const current = await readSceneDiscovery(container).catch(() => undefined)
    if (
      !current?.refresh?.inspectionFrame ||
      current.refresh.sessionId !== runtime ||
      current.bundleId !== input.bundleId ||
      current.build?.id !== buildId
    ) {
      invalidateInstallation(state)
      return
    }
    if (leaseClock() >= state.leaseUntil) return
    if (state.latest && raw.sequence === state.latest.sequence)
      return raw.capturedAt === state.latest.capturedAt ? state.latest : undefined
    const frame = Schema.decodeUnknownSync(IosSimulator.InspectionFrame)(raw)
    validateNativeLayerIdentities(frame.nodes)
    if (
      Math.abs(frame.pixelWidth * frame.screen.height - frame.pixelHeight * frame.screen.width) >
      Math.max(frame.screen.height, frame.screen.width)
    )
      return
    const encoded = frame.image.slice("data:image/jpeg;base64,".length)
    const jpeg = Buffer.from(encoded, "base64")
    if (jpeg.toString("base64") !== encoded) return
    if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg.at(-2) !== 0xff || jpeg.at(-1) !== 0xd9) return
    const meta = await new Bun.Image(jpeg).metadata()
    if (meta.width !== frame.pixelWidth || meta.height !== frame.pixelHeight) return
    signal.throwIfAborted()
    if (leaseClock() >= state.leaseUntil) return
    state.sequence = frame.sequence
    state.latest = { ...frame, kind: "frame", cursor: runtime + ":" + frame.sequence }
    return state.latest
  }

  async function shared(
    state: State,
    directory: string,
    input: Input,
    signal: AbortSignal,
  ): Promise<Sample | undefined> {
    signal.throwIfAborted()
    if (state.flight?.controller.signal.aborted) {
      await state.flight.result
      return shared(state, directory, input, signal)
    }
    if (!state.flight) {
      const controller = new AbortController()
      const result = sample(state, directory, input, controller.signal)
        .catch(() => undefined)
        .then((frame) => {
          if (!frame && !controller.signal.aborted) state.latest = undefined
          return frame
        })
        .finally(() => {
          state.flight = undefined
        })
      state.flight = { controller, result, readers: 0 }
    }
    const flight = state.flight
    flight.readers++
    const cancel = Promise.withResolvers<never>()
    let active = true
    const leave = () => {
      if (!active) return
      active = false
      if (!--flight.readers) flight.controller.abort()
    }
    const abort = () => {
      leave()
      cancel.reject(signal.reason)
    }
    signal.addEventListener("abort", abort, { once: true })
    try {
      return await Promise.race([flight.result, cancel.promise])
    } finally {
      signal.removeEventListener("abort", abort)
      leave()
    }
  }

  return async (directory: string, input: Input, signal: AbortSignal): Promise<Output> => {
    signal.throwIfAborted()
    const requestedAt = input.fresh ? Date.now() : undefined
    const key = JSON.stringify([directory, input.udid.toUpperCase(), input.bundleId])
    let state = states.get(key)
    if (!state) {
      if (states.size >= 16) return unavailable
      state = { resolveAfter: 0, leaseStart: 0, leaseUntil: 0, renewAt: 0, sequence: 0, readers: 0 }
      states.set(key, state)
    }
    if (state.readers >= 32) return unavailable
    clearTimeout(state.stopRenewal)
    clearTimeout(state.expiry)
    state.readers++
    try {
      // Give a newly leased foreground producer time to publish its first complete sample.
      let end: number | undefined
      for (;;) {
        const frame = await shared(state, directory, input, signal)
        signal.throwIfAborted()
        const eligible = frame && (requestedAt === undefined || Date.parse(frame.capturedAt) > requestedAt)
        if (eligible && input.after !== frame.cursor) {
          const prefix = frame.runtimeSessionId + ":"
          if (!input.after?.startsWith(prefix) || Number(input.after.slice(prefix.length)) < frame.sequence)
            return frame
          return unavailable
        }
        end ??= performance.now() + 400
        if (!state.runtime || performance.now() >= end)
          return eligible && requestedAt === undefined ? { kind: "idle", cursor: frame.cursor } : unavailable
        await delay(frame ? 10 : 25, undefined, { signal })
      }
    } finally {
      if (!--state.readers) {
        if (signal.aborted) state.renewal?.controller.abort()
        const renewal = state.renewal
        if (renewal && !signal.aborted) {
          // Consecutive stream reads share a grant. Drop an outstanding write if polling stops.
          state.stopRenewal = setTimeout(() => renewal.controller.abort(), 400).unref()
        }
        const idleState = state
        state.expiry = setTimeout(() => {
          idleState.renewal?.controller.abort()
          states.delete(key)
        }, 6000).unref()
      }
    }
  }
}

const read = inspectionFrameReader()
export function simulatorInspectionFrame(directory: string, input: Input) {
  return Effect.tryPromise({
    try: (signal) => {
      Schema.decodeUnknownSync(IosSimulator.InspectionFrameInput)(input)
      if (!isFrameDeviceId(input.udid)) throw new Error("Specify a simulator UDID")
      return read(directory, input, signal)
    },
    catch: (cause) =>
      new SimulatorError({ message: cause instanceof Error ? cause.message : "Unable to read inspection frame" }),
  })
}
