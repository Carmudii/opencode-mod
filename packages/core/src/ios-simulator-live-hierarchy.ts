import { createHash, randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { Effect } from "effect"
import { isFrameDeviceId } from "./ios-simulator-frame.js"
import { idbHierarchy } from "./ios-simulator-idb.js"
import { DeviceSelectionError, SimulatorError, snapshotElements } from "./ios-simulator.js"

type Root = NonNullable<Awaited<ReturnType<typeof idbHierarchy>>>

function flatten(root: Root) {
  const stack = [{ node: root, depth: 0 }]
  let count = 0
  while (stack.length) {
    const entry = stack.pop()
    if (!entry) break
    if (++count > 4096 || entry.depth > 64 || count + stack.length + (entry.node.children?.length ?? 0) > 4096)
      throw new Error("Live accessibility hierarchy exceeds the supported size")
    for (const child of entry.node.children ?? []) stack.push({ node: child, depth: entry.depth + 1 })
  }
  const elements = []
  const hash = createHash("sha256")
  let bytes = 0
  for (const element of snapshotElements(root, "quick")) {
    const json = JSON.stringify(element)
    bytes += Buffer.byteLength(json) + 1
    if (bytes > 4 * 1024 * 1024) throw new Error("Live accessibility elements exceed 4 MiB")
    hash.update(json).update("\n")
    elements.push(element)
  }
  const screen = elements.find((element) => !element.path.length && element.x === 0 && element.y === 0)
  if (!screen) throw new Error("Live accessibility hierarchy has no measured application bounds")
  return { data: { width: screen.width, height: screen.height, elements }, digest: hash.digest("hex") }
}

type Sample = ReturnType<typeof flatten>["data"] & {
  kind: "hierarchy"
  hierarchyKind: "accessibility"
  udid: string
  capturedAt: string
  cursor: string
}
type Flight = { controller: AbortController; result: Promise<Sample>; readers: number }
type State = {
  completed: number
  readers: number
  latest?: Sample
  digest?: string
  flight?: Flight
  expiry?: ReturnType<typeof setTimeout>
}

export function liveHierarchyReader(read: typeof idbHierarchy) {
  const devices = new Map<string, State>()
  async function sample(udid: string, state: State, signal: AbortSignal): Promise<Sample> {
    const remaining = state.completed + 300 - performance.now()
    if (remaining > 0) await delay(remaining, undefined, { signal })
    signal.throwIfAborted()
    if (!state.flight) {
      const controller = new AbortController()
      const deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(6000)])
      const result = read(udid, deadline)
        .then((root) => {
          deadline.throwIfAborted()
          if (!root)
            throw new Error(
              "Live accessibility unavailable. Check idb and the selected booted simulator, or use a manual snapshot.",
            )
          const { data, digest } = flatten(root)
          if (digest !== state.digest || !state.latest) {
            state.latest = {
              ...data,
              udid,
              kind: "hierarchy",
              hierarchyKind: "accessibility",
              capturedAt: new Date().toISOString(),
              cursor: randomUUID(),
            }
            state.digest = digest
          }
          return state.latest
        })
        .catch((error) => {
          state.latest = undefined
          state.digest = undefined
          throw error
        })
        .finally(() => {
          state.flight = undefined
          state.completed = performance.now()
        })
      state.flight = { result, controller, readers: 0 }
    }
    const flight = state.flight
    const stopping = flight.controller.signal.aborted
    flight.readers++
    try {
      return await new Promise<Sample>((resolve, reject) => {
        const abort = () => reject(signal.reason)
        signal.addEventListener("abort", abort, { once: true })
        flight.result.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
      })
    } catch (error) {
      signal.throwIfAborted()
      if (stopping) return sample(udid, state, signal)
      throw error
    } finally {
      if (!--flight.readers) flight.controller.abort()
    }
  }
  return async (udid: string, after: string | undefined, signal: AbortSignal) => {
    signal.throwIfAborted()
    let state = devices.get(udid)
    if (!state) {
      if (devices.size >= 8) throw new Error("Too many live simulator hierarchy readers")
      state = { readers: 0, completed: -Infinity }
      devices.set(udid, state)
    }
    if (state.readers >= 32) throw new Error("Too many observers for this simulator")
    clearTimeout(state.expiry)
    state.readers++
    const end = performance.now() + 1500
    try {
      for (;;) {
        const latest = await sample(udid, state, signal)
        if (after !== latest.cursor) return latest
        if (performance.now() >= end) return { kind: "idle" as const, udid, cursor: latest.cursor }
      }
    } finally {
      if (!--state.readers) state.expiry = setTimeout(() => devices.delete(udid), 10000).unref()
    }
  }
}

const observe = liveHierarchyReader(idbHierarchy)

export function simulatorLiveHierarchy(udid: string, after?: string) {
  if (!isFrameDeviceId(udid)) return Effect.fail(new DeviceSelectionError({ message: "Specify a simulator UDID" }))
  return Effect.tryPromise({
    try: (signal) => observe(udid.toUpperCase(), after, signal),
    catch: (cause) =>
      new SimulatorError({ message: cause instanceof Error ? cause.message : "Live accessibility unavailable" }),
  })
}
