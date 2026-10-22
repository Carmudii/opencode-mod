import { afterEach, expect, test } from "bun:test"
import { resolveObjectURL } from "node:buffer"
import { Schema } from "effect"
import { createDraftStore, draftTextChunk, resolveBlobUrl } from "./drafts"
import { createMemoryDraftStore } from "./memory-drafts"

const stores: ReturnType<typeof createMemoryDraftStore>[] = []

afterEach(() => stores.splice(0).forEach((store) => store.dispose?.()))

function privateStore() {
  const store = createMemoryDraftStore()
  stores.push(store)

  return store
}

const Document = Schema.fromJsonString(
  Schema.Struct({
    text: Schema.String,
    image: Schema.Struct({
      blob: Schema.Struct({ id: Schema.String, url: Schema.optional(Schema.String) }),
    }),
  }),
)

test("temporary drafts round-trip large text and attachments without sharing another window's documents", async () => {
  const first = privateStore()
  const second = privateStore()
  const text = Array.from({ length: 3 * draftTextChunk }, (_, i) => String.fromCharCode(97 + (i % 26))).join("")
  const image = await first.putBlob(new Blob(["temporary image"], { type: "image/png" }))
  await first.setDocument("prompt", { text, image: { blob: image } })
  const restored = Schema.decodeUnknownSync(Document)(await first.getItem("prompt"))
  expect(restored.text).toBe(text)
  expect(await resolveBlobUrl(restored.image.blob)).toBe(image.url)
  expect(await second.getItem("prompt")).toBeNull()
  await first.removeItem("prompt")
  expect(await first.getItem("prompt")).toBeNull()
})

test("private stores do not replace the normal lazy attachment loader", async () => {
  const id = `normal-lazy-${crypto.randomUUID()}`
  const blob = new Blob(["normal attachment"], { type: "image/png" })
  createDraftStore({
    get: async () => null,
    set: async () => [],
    remove: async () => {},
    putBlob: async () => id,
    getBlob: async (key) => (key === id ? blob : null),
  })
  privateStore()
  const url = await resolveBlobUrl({ id })
  expect(url).toStartWith("blob:")
  expect(await resolveObjectURL(url!)?.text()).toBe("normal attachment")
})

test("discard revokes only the owning private store's attachments and documents", async () => {
  const first = privateStore()
  const second = privateStore()
  const blob = new Blob(["same image"], { type: "image/png" })
  const a = await first.putBlob(blob)
  const b = await second.putBlob(blob)
  expect(a.url).not.toBe(b.url)
  await first.setDocument("prompt", { image: { blob: a } })
  await second.setDocument("prompt", { image: { blob: b } })

  first.dispose()
  first.dispose()
  expect(await first.getItem("prompt")).toBeNull()
  expect(await resolveBlobUrl(a)).toBeUndefined()
  expect(resolveObjectURL(a.url)).toBeUndefined()
  expect(await resolveBlobUrl({ id: b.id })).toBe(b.url)
  expect(await resolveObjectURL(b.url)?.text()).toBe("same image")
  expect(await second.getItem("prompt")).not.toBeNull()

  await first.setDocument("prompt", { text: "late save" })
  expect(await first.getItem("prompt")).toBeNull()
})

test("discard during attachment hashing cannot publish bytes or an object URL later", async () => {
  const store = privateStore()
  const reading = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<ArrayBuffer>()
  const blob = new Blob(["pending private image"], { type: "image/png" })
  blob.arrayBuffer = () => {
    reading.resolve()

    return gate.promise
  }

  const upload = store.putBlob(blob)

  const result = upload.then(
    () => undefined,
    (error: DOMException) => error,
  )

  await reading.promise
  store.dispose()
  gate.resolve(new Uint8Array([1, 2, 3]).buffer)
  expect(await result).toMatchObject({ name: "AbortError" })
  expect(await store.getItem("prompt")).toBeNull()
})
