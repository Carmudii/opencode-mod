import { expect, test } from "bun:test"
import { liveHierarchyReader } from "../src/ios-simulator-live-hierarchy"

const root = { attributes: { role: "AXApplication", bounds: "[0,0][100,200]" } }

test("coalesces one native AX read while cancellation affects only its caller", async () => {
  const gate = Promise.withResolvers<void>()
  let calls = 0
  const read = liveHierarchyReader(async (_, signal) => {
    calls++
    await gate.promise
    signal.throwIfAborted()
    return root
  })
  const first = new AbortController()
  const one = read("A", undefined, first.signal)
  const two = read("A", undefined, new AbortController().signal)
  first.abort()
  await expect(one).rejects.toHaveProperty("name", "AbortError")
  gate.resolve()
  expect(await two).toMatchObject({ kind: "hierarchy", udid: "A", width: 100, height: 200 })
  expect(calls).toBe(1)
})

test("returns a new generation after failed observation; cursors do not cross devices", async () => {
  let available = true
  const read = liveHierarchyReader(async () => (available ? root : undefined))
  const signal = new AbortController().signal
  const a = await read("A", undefined, signal)
  const b = await read("B", a.cursor, signal)
  expect(b.cursor).not.toBe(a.cursor)
  available = false
  await expect(read("A", a.cursor, signal)).rejects.toThrow("Live accessibility unavailable")
  available = true
  const recovered = await read("A", a.cursor, signal)
  expect(recovered.kind).toBe("hierarchy")
  expect(recovered.cursor).not.toBe(a.cursor)
})
