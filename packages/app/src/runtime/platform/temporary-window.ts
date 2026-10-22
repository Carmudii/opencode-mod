import { Option, Schema } from "effect"
import { ServerHttpBase } from "@/runtime/server/persistence"
import { createApiForServer, authTokenFromCredentials } from "@/runtime/server/api"
import type { ServerConnection } from "@/runtime/server/registry"

const Handoff = Schema.Struct({
  type: Schema.Literal("opencode.temporary.opened"),
  parent: ServerHttpBase,
  server: ServerHttpBase,
  id: Schema.String,
  directory: Schema.optional(Schema.String),
})

export type TemporaryWindow = typeof Handoff.Type

export class TemporaryWindowError extends Error {
  constructor(
    readonly reason: "expired" | "unavailable",
    options?: ErrorOptions,
  ) {
    super(reason, options)
  }
}

/** Keep the isolated document in this tab; credentials cross only a checked same-origin channel. */
export function openTemporaryWindow(parent: ServerConnection.HttpBase, directory: string | undefined, title: string) {
  const api = createApiForServer({ server: parent })
  const frame = document.createElement("iframe")
  frame.title = title
  frame.name = "opencode.temporary"
  frame.src = `${location.origin}/?temporary=1`
  Object.assign(frame.style, {
    position: "fixed",
    inset: "0",
    width: "100%",
    height: "100%",
    border: "0",
    zIndex: "2147483647",
    background: "var(--v2-background-bg-base)",
  })
  const root = document.getElementById("root")
  const inert = root?.inert ?? false
  const focus = document.activeElement
  const overflow = document.body.style.overflow

  if (root) root.inert = true
  document.body.style.overflow = "hidden"
  document.body.append(frame)
  const child = frame.contentWindow

  return new Promise<void>((resolve, reject) => {
    let started = false
    let id: string | undefined
    let done = false
    let accepted = false

    const dispose = () => {
      if (done) return
      done = true
      clearTimeout(timeout)
      window.removeEventListener("message", receive)
      window.removeEventListener("pagehide", release)
      frame.remove()

      if (root) root.inert = inert
      document.body.style.overflow = overflow

      if (focus instanceof HTMLElement && focus.isConnected) focus.focus()
    }

    const fail = (error: TemporaryWindowError) => {
      if (done) return

      if (id) void api.temporary.close({ id }).catch(() => {})
      dispose()
      reject(error)
    }

    const release = () => {
      if (id) releaseTemporaryWindow(parent, id)
      dispose()

      if (!accepted) reject(new TemporaryWindowError("expired"))
    }

    const receive = (event: MessageEvent<unknown>) => {
      if (event.origin !== location.origin || event.source !== child) return

      if (event.data === "opencode.temporary.accepted" && id && !accepted) {
        accepted = true
        clearTimeout(timeout)
        frame.focus()
        resolve()

        return
      }

      if (accepted && event.data === "opencode.temporary.closed") return dispose()

      if (accepted && event.data === "opencode.temporary.return") {
        if (id) void api.temporary.close({ id }).catch(() => {})
        dispose()

        return
      }

      if (event.data !== "opencode.temporary.ready") return

      // The iframe still has a parent after reload, but must never receive its old lease again.
      if (started) {
        if (!accepted) return fail(new TemporaryWindowError("expired"))
        child?.postMessage("opencode.temporary.expired", location.origin)

        return
      }

      started = true
      void api.temporary.create().then(
        (lease) => {
          if (done) {
            void api.temporary.close({ id: lease.id }).catch(() => {})

            return
          }

          id = lease.id
          child?.postMessage(
            {
              type: "opencode.temporary.opened",
              parent,
              server: { ...parent, url: `${parent.url.replace(/\/$/, "")}${lease.basePath}` },
              id: lease.id,
              directory,
            } satisfies TemporaryWindow,
            location.origin,
          )
        },
        (cause) => fail(new TemporaryWindowError("unavailable", { cause })),
      )
    }

    const timeout = setTimeout(() => fail(new TemporaryWindowError("unavailable")), 45_000)
    window.addEventListener("message", receive)
    window.addEventListener("pagehide", release)

    if (!child) fail(new TemporaryWindowError("unavailable"))
  })
}

/** A reloaded or directly opened temporary window fails closed rather than opening persistent history. */
export function receiveTemporaryWindow() {
  const parent = window.parent === window ? window.opener : window.parent

  if (!parent) return Promise.reject(new TemporaryWindowError("expired"))

  return new Promise<TemporaryWindow>((resolve, reject) => {
    const receive = (event: MessageEvent<unknown>) => {
      if (event.origin !== location.origin || event.source !== parent) return

      if (event.data === "opencode.temporary.expired") {
        clearTimeout(timeout)
        window.removeEventListener("message", receive)
        reject(new TemporaryWindowError("expired"))

        return
      }

      const result = Schema.decodeUnknownOption(Handoff)(event.data)

      if (Option.isNone(result)) return
      clearTimeout(timeout)
      window.removeEventListener("message", receive)
      parent.postMessage("opencode.temporary.accepted", location.origin)
      window.opener = null
      resolve(result.value)
    }

    const timeout = setTimeout(() => {
      window.removeEventListener("message", receive)
      reject(new TemporaryWindowError("expired"))
    }, 45_000)

    window.addEventListener("message", receive)
    parent.postMessage("opencode.temporary.ready", location.origin)
  })
}

/** Return to the untouched regular draft without moving private content into its document. */
export function leaveTemporaryWindow(input: { released: boolean }) {
  if (window.parent !== window) {
    window.parent.postMessage(
      input.released ? "opencode.temporary.closed" : "opencode.temporary.return",
      location.origin,
    )

    return
  }

  window.name = ""
  location.assign("/")
}

/** Keep a live window's namespace alive; closing the window releases the server graph and its jobs. */
export function retainTemporaryWindow(input: TemporaryWindow, expired: () => void) {
  const api = createApiForServer({
    server: input.parent,
    fetch: Object.assign(
      (resource: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(resource, { ...init, keepalive: true }),
      { preconnect() {} },
    ),
  })
  let ended = false
  let pending = false
  let closing: Promise<void> | undefined

  const heartbeat = async () => {
    if (ended || pending) return
    pending = true

    try {
      await api.temporary.heartbeat({ id: input.id })
    } catch (error) {
      // Network loss must not end a still-live lease. The next foreground heartbeat can reconnect.
      if (error instanceof Error && error.name === "TemporaryNotFoundError") {
        cleanup()
        expired()
      }
    } finally {
      pending = false
    }
  }

  const visible = () => {
    if (document.visibilityState === "visible") void heartbeat()
  }

  const cleanup = () => {
    ended = true
    clearInterval(timer)
    document.removeEventListener("visibilitychange", visible)
    window.removeEventListener("pagehide", release)
  }

  const release = () => {
    if (ended) return
    cleanup()
    releaseTemporaryWindow(input.parent, input.id)
  }

  const timer = setInterval(() => void heartbeat(), 30_000)
  document.addEventListener("visibilitychange", visible)
  window.addEventListener("pagehide", release)

  return {
    release,
    close() {
      cleanup()
      closing ??= api.temporary.close({ id: input.id }).catch((error) => {
        closing = undefined
        throw error
      })

      return closing
    },
  }
}

function releaseTemporaryWindow(parent: ServerConnection.HttpBase, id: string) {
  void fetch(`${parent.url.replace(/\/$/, "")}/api/temporary/${encodeURIComponent(id)}`, {
    method: "DELETE",
    keepalive: true,
    credentials: "same-origin",
    headers: parent.password
      ? { Authorization: `Basic ${authTokenFromCredentials({ password: parent.password })}` }
      : undefined,
  }).catch(() => {})
}
