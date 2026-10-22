import { expect, spyOn, test } from "bun:test"
import { createRoot } from "solid-js"
import { Schema } from "effect"
import type { Platform } from "@/runtime/platform/platform"
import { persisted, removePersisted } from "@/runtime/persistence/storage"
import { flushPersisted } from "@/runtime/persistence/persist"
import { createWebPlatform } from "@/runtime/platform/web"
import { retainTemporaryWindow } from "@/runtime/platform/temporary-window"

test("a web storage override never reads, migrates or deletes normal browser history", async () => {
  const key = "temporary-storage-isolation"
  const memory = new Map<string, string>()

  const platform: Platform = {
    platform: "web",
    openExternal() {},
    restart: async () => {},
    notify: async () => {},
    storage: () => ({
      getItem: (name) => memory.get(name) ?? null,
      setItem: (name, value) => {
        memory.set(name, value)
      },
      removeItem: (name) => {
        memory.delete(name)
      },
    }),
  }

  localStorage.setItem(key, '{"text":"normal history"}')
  localStorage.setItem(`${key}-legacy`, '{"text":"legacy history"}')
  const target = { key, previousKey: `${key}-legacy` }

  const state = createRoot((dispose) => ({
    value: persisted(target, Schema.Struct({ text: Schema.String }), { text: "" }, platform),
    dispose,
  }))

  try {
    await state.value[2]
    expect(state.value[0].text).toBe("")
    state.value[1]("text", "temporary canary")
    flushPersisted()
    await Promise.resolve()
    expect(memory.get(key)).toContain("temporary canary")
    removePersisted(target, platform)
    expect(memory.has(key)).toBe(false)
    expect(localStorage.getItem(key)).toBe('{"text":"normal history"}')
    expect(localStorage.getItem(`${key}-legacy`)).toBe('{"text":"legacy history"}')
  } finally {
    state.dispose()
    localStorage.removeItem(key)
    localStorage.removeItem(`${key}-legacy`)
  }
})

test("disposing a private platform aborts its requests and cannot refill its memory storage", async () => {
  const arrived = Promise.withResolvers<AbortSignal>()

  const fetch = spyOn(globalThis, "fetch").mockImplementation((resource, init) => {
    const request = new Request(resource, init)
    arrived.resolve(request.signal)

    return new Promise<Response>((_, reject) => {
      if (request.signal.aborted) return reject(request.signal.reason)
      request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true })
    })
  })

  const web = createWebPlatform("test", { temporary: true })
  const storage = web.platform.storage!()

  try {
    expect(web.platform.fetch).toBeFunction()
    await storage.setItem("private", "canary")

    const pending = web.platform.fetch!("https://server.example.test/temporary/lease/api/event").then(
      () => undefined,
      (error: DOMException) => error,
    )

    const signal = await arrived.promise
    web.dispose()
    web.dispose()
    expect(signal.aborted).toBe(true)
    expect(await pending).toMatchObject({ name: "AbortError" })
    expect(await storage.getItem("private")).toBeNull()
    await storage.setItem("private", "late flush")
    expect(await storage.getItem("private")).toBeNull()
    await expect(web.platform.fetch!("https://server.example.test/temporary/lease/api/info")).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  } finally {
    web.dispose?.()
    fetch.mockRestore()
  }
})

test("ending a private lease keeps revocation alive across immediate navigation", async () => {
  const requests: { request: Request; keepalive?: boolean }[] = []
  const response = Promise.withResolvers<Response>()
  const fetch = spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    requests.push({ request: new Request(input, init), keepalive: init?.keepalive })
    return response.promise
  })
  const lease = retainTemporaryWindow(
    {
      type: "opencode.temporary.opened",
      id: "lease-close-test",
      parent: { url: "https://server.example.test" },
      server: { url: "https://server.example.test/temporary/lease-close-test" },
    },
    () => {},
  )
  try {
    const close = lease.close()
    expect(requests).toHaveLength(1)
    expect(requests[0].request.method).toBe("DELETE")
    expect(requests[0].keepalive).toBe(true)
    expect(lease.close()).toBe(close)
    response.resolve(new Response(null, { status: 204 }))
    await close
  } finally {
    response.resolve(new Response(null, { status: 204 }))
    lease.release()
    fetch.mockRestore()
  }
})
