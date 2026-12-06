import { Option, Schema } from "effect"
import {
  classifyRequest,
  createRequestQueueState,
  isRequestInflight,
  REQUEST_QUEUE_LIMIT,
  REQUEST_QUEUE_SLOW_LIMIT,
  REQUEST_STALL_MS,
  selectInflightCount,
  selectQueueDisposed,
  selectQueuedCount,
  transitionRequestQueue,
  type RequestQueueEffect,
  type RequestQueueEvent,
  type RequestStallSnapshot,
} from "./request-queue-machine"

// A socket that dies while the device sleeps can leave fetch waiting for response headers until the
// OS gives up on TCP retransmits, which takes minutes. Bound that so a dead request frees its slot
// instead of wedging every later API call; the body may still stream for as long as it needs.
const requestHeadersTimeoutMs = 60_000

// Worktree setup and simulator app builds can take several minutes before the server answers.
const setupRequestHeadersTimeoutMs = 10 * 60_000

// XCTest can wait for the device, build and start the runner (240s), then perform the operation (120s).
const simulatorRunnerHeadersTimeoutMs = 390_000

const usesRunnerAction = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      action: Schema.Struct({
        type: Schema.Literals(["tap", "longPress", "swipe", "scroll", "inputText", "key"]),
      }),
    }),
  ),
)

const rotatesSimulator = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ command: Schema.Struct({ action: Schema.Literal("orientation") }) })),
)

const buildsSimulatorApp = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ command: Schema.Struct({ action: Schema.Literals(["build", "install", "relaunch"]) }) }),
  ),
)

export function createRequestQueue(input: {
  fetch: typeof globalThis.fetch
  /** The server URL's path, such as `/opencode`, when the server sits under a prefix. */
  prefix?: () => string
  limit?: number
  slowLimit?: number
  stallMs?: number
  headersTimeoutMs?: number
  setupHeadersTimeoutMs?: number
  log?: (message: string, data: RequestStallSnapshot) => void
  now?: () => number
}) {
  const config = {
    limit: input.limit ?? REQUEST_QUEUE_LIMIT,
    slowLimit: input.slowLimit ?? REQUEST_QUEUE_SLOW_LIMIT,
    stallMs: input.stallMs ?? REQUEST_STALL_MS,
  }

  const headersTimeoutMs = input.headersTimeoutMs ?? requestHeadersTimeoutMs
  const setupHeadersTimeoutMs = input.setupHeadersTimeoutMs ?? setupRequestHeadersTimeoutMs
  // Call the browser fetch unbound; `input.fetch(...)` would make `this` the options object.
  const base = input.fetch
  const now = input.now ?? Date.now
  const log = input.log ?? ((message, data) => console.warn(`[server-request-queue] ${message}`, data))
  let queue = createRequestQueueState()
  let watcher: ReturnType<typeof setTimeout> | undefined
  // Callers suspended until their queued request gets a slot, and the controllers of requests in flight.
  const waiters = new Map<number, { grant: () => void; cancel: () => void }>()
  const controllers = new Map<number, AbortController>()

  const run = (effect: RequestQueueEffect) => {
    if (effect.type === "request.start") return waiters.get(effect.id)?.grant()

    if (effect.type === "request.cancel")
      return effect.ids.forEach((id) => {
        waiters.get(id)?.cancel()
        controllers.get(id)?.abort(aborted())
      })

    if (effect.type === "log.stall") return log("server thrashing detected", effect.data)

    clearTimeout(watcher)
    watcher =
      effect.type === "watcher.start"
        ? setTimeout(() => dispatch({ type: "watch.due", now: now() }), effect.delayMs)
        : undefined
  }

  const dispatch = (event: RequestQueueEvent) => {
    const result = transitionRequestQueue(queue, event, config)
    queue = result.state
    result.effects.forEach(run)
  }

  const waitForSlot = (id: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const leave = () => {
        signal.removeEventListener("abort", abort)
        waiters.delete(id)
      }

      // A caller that gives up while queued leaves at once instead of waiting for a slot it no longer needs.
      const abort = () => {
        leave()
        dispatch({ type: "request.aborted", id, now: now() })
        reject(reason(signal))
      }

      signal.addEventListener("abort", abort, { once: true })
      waiters.set(id, {
        grant: () => {
          leave()
          resolve()
        },
        cancel: () => {
          leave()
          reject(aborted())
        },
      })
    })

  const fetch: typeof globalThis.fetch = Object.assign(
    async (resource: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(resource, init)
      const url = new URL(request.url)
      const prefix = input.prefix?.() ?? ""
      const kind = classifyRequest(request.method, url, prefix)

      if (kind.bypass) return base(request)

      if (request.signal.aborted || queue.status === "disposed") throw reason(request.signal)

      // Classify the generated client's serialized body when the request enters the queue.
      // The decoder accepts strings and leaves opaque request bodies untouched.
      const simulator = prefix + "/api/experimental/ios-simulator/"

      const reviewCapture =
        request.method === "GET" && url.pathname === simulator + "snapshot" && request.headers.get("Priority") === "u=1"

      const simulatorRunner =
        (request.method === "GET" &&
          (url.pathname === simulator + "snapshot" || url.pathname === simulator + "live-hierarchy")) ||
        (request.method === "POST" &&
          ((url.pathname === simulator + "action" && Option.isSome(usesRunnerAction(init?.body))) ||
            (url.pathname === simulator + "system" && Option.isSome(rotatesSimulator(init?.body)))))

      const id = queue.nextId
      dispatch({
        type: "request.arrived",
        method: request.method,
        url: request.url,
        group: reviewCapture ? "simulatorReview" : kind.group,
        priority: reviewCapture ? 1 : kind.priority,
        now: now(),
      })

      // A free slot must start fetch before the caller's synchronous UI work.
      // Awaiting an already-resolved promise postpones that dispatch until after it.
      if (!isRequestInflight(queue, id)) await waitForSlot(id, request.signal)

      // Aborted or disposed between the grant and this continuation.
      if (request.signal.aborted || selectQueueDisposed(queue)) {
        dispatch({ type: "request.aborted", id, now: now() })
        throw reason(request.signal)
      }

      const controller = new AbortController()
      controllers.set(id, controller)

      const projectBuild =
        request.method === "POST" &&
        url.pathname === prefix + "/api/experimental/ios-project/run" &&
        Option.isSome(buildsSimulatorApp(init?.body))
      let deadline = kind.setup || projectBuild ? setupHeadersTimeoutMs : headersTimeoutMs

      if (simulatorRunner) deadline = simulatorRunnerHeadersTimeoutMs

      const timer = setTimeout(
        () => controller.abort(new DOMException("Timed out waiting for the server to respond", "TimeoutError")),
        deadline,
      )

      // The caller still owns the response body after headers release the queue slot.
      const signal = AbortSignal.any([request.signal, controller.signal])
      return base(new Request(request, { signal })).finally(() => {
        clearTimeout(timer)
        controllers.delete(id)
        dispatch({ type: "request.settled", id, now: now() })
      })
    },
    // Bun's fetch type carries preconnect; the browser never calls it.
    { preconnect: () => {} },
  )

  return {
    fetch,
    inflight: () => selectInflightCount(queue),
    queued: () => selectQueuedCount(queue),
    /** Cancels every queued and in-flight request; later requests reject at once. */
    dispose: () => dispatch({ type: "disposed" }),
  }
}

function aborted() {
  return new DOMException("The operation was aborted.", "AbortError")
}

function reason(signal: AbortSignal) {
  return signal.aborted ? (signal.reason ?? aborted()) : aborted()
}
