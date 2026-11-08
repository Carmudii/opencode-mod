import { Option, Schema } from "effect"
import { uuid } from "@opencode/util/uuid"
import { createDraftStore } from "./drafts"

const reference = Schema.decodeUnknownOption(
  Schema.Struct({
    blob: Schema.Struct({
      id: Schema.optional(Schema.String),
      ids: Schema.optional(Schema.Array(Schema.String)),
    }),
  }),
)

/** A private window's drafts and attachments; no IndexedDB or localStorage access. */
export function createMemoryDraftStore() {
  const documents = new Map<string, string>()
  const blobs = new Map<string, Blob>()
  const scope = `temporary:${uuid()}:`
  let disposed = false

  const store = createDraftStore(
    {
      get: async (key) => documents.get(key) ?? null,
      set: async (key, value, strict) => {
        if (disposed) return []
        const missing = new Set<string>()
        JSON.parse(value, (_key, item) => {
          const parsed = reference(item)

          if (Option.isNone(parsed)) return item
          const blob = parsed.value.blob
          const ids = blob.id === undefined ? (blob.ids ?? []) : [blob.id, ...(blob.ids ?? [])]

          for (const id of ids) if (!blobs.has(id)) missing.add(id)

          return item
        })

        if (!strict || missing.size === 0) documents.set(key, value)

        return [...missing]
      },
      remove: async (key) => {
        documents.delete(key)
      },
      putBlob: async (blob) => {
        if (disposed) throw new DOMException("Draft store is closed", "AbortError")

        const bytes = crypto.subtle
          ? new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()))
          : crypto.getRandomValues(new Uint8Array(16))

        if (disposed) throw new DOMException("Draft store is closed", "AbortError")

        const hash = Array.from(bytes)
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join("")

        const id = scope + hash

        blobs.set(id, blob)

        return id
      },
      getBlob: async (id) => blobs.get(id) ?? null,
    },
    { scope },
  )

  return {
    ...store,
    dispose() {
      if (disposed) return
      disposed = true
      store.dispose()
      documents.clear()
      blobs.clear()
    },
  }
}
