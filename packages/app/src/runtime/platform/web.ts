import { createBrowserDraftStore } from "@/runtime/persistence/drafts"
import { createMemoryDraftStore } from "@/runtime/persistence/memory-drafts"
import type { Platform } from "./platform"

export function createWebPlatform(version: string, options: { temporary?: boolean } = {}) {
  const temporary = options.temporary === true
  const memory = new Map<string, string>()
  const abort = temporary ? new AbortController() : undefined
  const drafts = temporary ? createMemoryDraftStore() : undefined

  const platform: Platform = {
    platform: "web",
    temporary,
    storage: temporary
      ? (name = "default") => ({
          getItem: (key) => memory.get(JSON.stringify([name, key])) ?? null,
          setItem: (key, value) => {
            if (abort?.signal.aborted) return
            memory.set(JSON.stringify([name, key]), value)
          },
          removeItem: (key) => {
            memory.delete(JSON.stringify([name, key]))
          },
        })
      : undefined,
    draftStore: drafts ?? createBrowserDraftStore(),
    fetch: abort
      ? Object.assign(
          async (resource: RequestInfo | URL, init?: RequestInit) => {
            abort.signal.throwIfAborted()
            const request = new Request(resource, init)

            return globalThis.fetch(new Request(request, { signal: AbortSignal.any([request.signal, abort.signal]) }))
          },
          { preconnect() {} },
        )
      : undefined,
    version,
    openExternal(value) {
      if (!URL.canParse(value)) return
      const url = new URL(value)

      if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "mailto:") return
      window.open(url.href, "_blank", "noopener,noreferrer")
    },
    restart: async () => window.location.reload(),
    async notify(title, description, onClick) {
      if (temporary) return

      if (!("Notification" in window)) return

      const permission =
        Notification.permission === "default"
          ? await Notification.requestPermission().catch(() => "denied")
          : Notification.permission

      if (permission !== "granted") return

      if (document.visibilityState === "visible" && document.hasFocus()) return

      const notification = new Notification(title, {
        body: description ?? "",
        icon: "https://opencode.ai/favicon-96x96-v3.png",
      })

      notification.onclick = () => {
        window.focus()
        onClick?.()
        notification.close()
      }
    },
  }

  return {
    platform,
    currentServerUrl: getCurrentServerUrl(),
    dispose() {
      if (!abort || abort.signal.aborted) return
      abort.abort()
      drafts?.dispose()
      memory.clear()
    },
  }
}

function getCurrentServerUrl() {
  if (import.meta.env.VITE_OPENCODE_SERVER_MODE === "none") return undefined

  if (import.meta.env.DEV) {
    const loopback =
      location.hostname === "localhost" || location.hostname === "[::1]" || location.hostname.startsWith("127.")

    const host = import.meta.env.VITE_OPENCODE_SERVER_HOST ?? (loopback ? location.hostname : "localhost")

    return `http://${host}:${import.meta.env.VITE_OPENCODE_SERVER_PORT ?? "4096"}`
  }

  return location.origin
}
