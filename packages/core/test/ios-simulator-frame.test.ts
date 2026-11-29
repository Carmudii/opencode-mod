import { expect, test } from "bun:test"
import { sharedFrame } from "../src/ios-simulator-frame"

test("new watchers share one replacement after an abandoned capture finishes cleanup", async () => {
  const cleanup = Promise.withResolvers<void>()
  const frame = { image: "test", pixelWidth: 1, pixelHeight: 1, capturedAt: "now" }
  let starts = 0
  const read = async (_: string, signal: AbortSignal) => {
    if (++starts === 1) {
      await cleanup.promise
      signal.throwIfAborted()
    }
    return frame
  }
  const first = new AbortController()
  const initial = sharedFrame("fixture", first.signal, read)
  first.abort()
  await expect(initial).rejects.toHaveProperty("name", "AbortError")
  const abandoned = new AbortController()
  const pending = sharedFrame("fixture", abandoned.signal, read)
  const survivors = [1, 2].map(() => sharedFrame("fixture", new AbortController().signal, read))
  abandoned.abort()
  await expect(pending).rejects.toHaveProperty("name", "AbortError")
  expect(starts).toBe(1)
  cleanup.resolve()
  expect(await Promise.all(survivors)).toEqual([frame, frame])
  expect(starts).toBe(2)
})
