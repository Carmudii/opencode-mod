import { expect, spyOn, test } from "bun:test"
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
  const manual = read("A", undefined, new AbortController().signal)
  gate.resolve()
  expect(await manual).toEqual(await two)
  expect(await two).toMatchObject({ kind: "hierarchy", udid: "A", width: 100, height: 200 })
  expect(calls).toBe(1)
})

test("keeps the last measured cursor when the final observer cancels a pending read", async () => {
  const started = Promise.withResolvers<void>()
  let hold = false
  const read = liveHierarchyReader(async (_, signal) => {
    if (hold) {
      started.resolve()
      await new Promise<void>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      )
    }
    return root
  })
  const controller = new AbortController()
  const first = await read("A", undefined, controller.signal)
  hold = true
  const pending = read("A", first.cursor, controller.signal)
  await started.promise
  hold = false
  controller.abort()
  await expect(pending).rejects.toHaveProperty("name", "AbortError")
  const resumed = await read("A", undefined, new AbortController().signal)
  expect(resumed.cursor).toBe(first.cursor)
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

test("a manual replacement detaches the last cancelled read even before native cleanup settles", async () => {
  const previous = Promise.withResolvers<typeof root>()
  const current = Promise.withResolvers<typeof root>()
  const signals: AbortSignal[] = []
  const read = liveHierarchyReader((_, signal) => {
    signals.push(signal)
    return signals.length === 1 ? previous.promise : current.promise
  })

  const controller = new AbortController()
  const old = read("A", undefined, controller.signal)
  controller.abort()
  const signal = new AbortController().signal
  const next = read("A", undefined, signal)
  await expect(old).rejects.toHaveProperty("name", "AbortError")
  try {
    expect(signals).toHaveLength(2)
    expect(signals[0]?.aborted).toBe(true)
    previous.resolve({ attributes: { role: "AXApplication", bounds: "[0,0][10,20]" } })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const peer = read("A", undefined, signal)
    current.resolve(root)
    const [one, two] = await Promise.all([next, peer])
    expect(one).toMatchObject({ kind: "hierarchy", width: 100 })
    expect(two).toEqual(one)
    expect(signals).toHaveLength(2)
  } finally {
    previous.resolve(root)
    current.resolve(root)
    await next.catch(() => {})
  }
})

test("the native deadline releases shared observers even when the old read has not acknowledged it", async () => {
  const deadline = new AbortController()
  const expired = Promise.withResolvers<typeof root>()
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal)
  let calls = 0
  const observe = liveHierarchyReader(async () => (++calls === 1 ? expired.promise : root))
  const signal = new AbortController().signal
  const one = observe("A", undefined, signal)
  const two = observe("A", undefined, signal)
  const observed = Promise.allSettled([one, two])
  let finished = false
  void observed.then(() => {
    finished = true
  })
  try {
    expect(timeout).toHaveBeenCalledWith(360_000)
    deadline.abort(new DOMException("Synthetic native deadline", "TimeoutError"))
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(finished).toBe(true)
    for (const result of await observed)
      expect(result).toMatchObject({ status: "rejected", reason: { name: "TimeoutError" } })
    const fresh = await observe("A", undefined, signal)
    expect(fresh).toMatchObject({ kind: "hierarchy", width: 100 })
    expect(calls).toBe(2)
  } finally {
    timeout.mockRestore()
    expired.resolve(root)
    await observed
  }
})

test("a fresh request replaces a stalled device sample for all interested observers", async () => {
  const stuck = Promise.withResolvers<typeof root>()
  const current = Promise.withResolvers<typeof root>()
  const elsewhere = Promise.withResolvers<typeof root>()
  const calls: AbortSignal[] = []
  const other: AbortSignal[] = []
  const observe = liveHierarchyReader((device, signal) => {
    if (device === "B") {
      other.push(signal)
      return elsewhere.promise
    }
    calls.push(signal)
    return calls.length === 1 ? stuck.promise : current.promise
  })
  const signal = new AbortController().signal
  const one = observe("A", "last-cursor", signal)
  const two = observe("A", "last-cursor", signal)
  const b = observe("B", undefined, signal)
  const manual = new AbortController()
  const replacement = observe("A", undefined, manual.signal, true)
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(calls).toHaveLength(2)
    expect(calls[0]?.aborted).toBe(true)
    manual.abort()
    await expect(replacement).rejects.toHaveProperty("name", "AbortError")
    expect(calls[1]?.aborted).toBe(false)
    stuck.resolve({ attributes: { role: "AXApplication", bounds: "[0,0][10,20]" } })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const peer = observe("A", undefined, signal)
    current.resolve(root)
    const [first, second, third] = await Promise.all([one, two, peer])
    expect(first).toMatchObject({ kind: "hierarchy", width: 100 })
    expect(second).toEqual(first)
    expect(third).toEqual(first)
    expect(calls).toHaveLength(2)
    expect(other).toHaveLength(1)
    expect(other[0]?.aborted).toBe(false)
  } finally {
    stuck.resolve(root)
    current.resolve(root)
    elsewhere.resolve(root)
    await Promise.allSettled([one, two, replacement, b])
  }
})

function pacingFixture() {
  const state = { now: 0, calls: 0, width: 100, cost: 0 }
  const clock = spyOn(performance, "now").mockImplementation(() => state.now)
  const read = liveHierarchyReader(async () => {
    state.calls++
    state.now += state.cost
    return { attributes: { role: "AXApplication", bounds: `[0,0][${state.width},200]` } }
  })
  async function probe(at: number, immediate: boolean) {
    state.now = at
    const before = state.calls
    const controller = new AbortController()
    const result = read("A", undefined, controller.signal)
    try {
      expect(state.calls - before).toBe(immediate ? 1 : 0)
      if (immediate) await result
      else {
        controller.abort()
        await expect(result).rejects.toHaveProperty("name", "AbortError")
      }
    } finally {
      controller.abort()
      await result.catch(() => {})
    }
  }
  return { state, clock, probe }
}

test("changes accelerate observations and a stationary hierarchy returns to idle cadence", async () => {
  const { state, clock, probe } = pacingFixture()
  try {
    await probe(0, true)
    await probe(299, false)
    state.width++
    await probe(300, true)
    await probe(311, false)
    await probe(312, true)
    await probe(600, false)
    await probe(612, true)
  } finally {
    clock.mockRestore()
  }
})

test("motion cooldown follows the last successful read cost within the fast and idle bounds", async () => {
  const { state, clock, probe } = pacingFixture()
  try {
    await probe(0, true)
    state.width++
    await probe(300, true)
    for (const [gap, nextCost] of [
      [1000 / 90, 85],
      [85, 500],
      [300, 0],
    ]) {
      const eligible = state.now + gap
      state.cost = nextCost
      state.width++
      await probe(eligible - 0.01, false)
      await probe(eligible, true)
    }
  } finally {
    clock.mockRestore()
  }
})
