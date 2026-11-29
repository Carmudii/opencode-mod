import { expect, test } from "bun:test"
import { createAutoBackground, type AutoBackgroundSnapshot } from "../src/util/auto-background"

type Timer = ReturnType<typeof setTimeout>

function clock() {
  let time = 0
  let id = 0
  const timers = new Map<Timer, { at: number; callback: () => void }>()
  return {
    now: () => time,
    setTimer(callback: () => void, delay: number) {
      const timer = ++id as unknown as Timer
      timers.set(timer, { at: time + delay, callback })
      return timer
    },
    clearTimer(timer: Timer) {
      timers.delete(timer)
    },
    size: () => timers.size,
    async advance(delay: number) {
      const target = time + delay
      while (true) {
        // Let API settlements schedule their next timer before selecting it.
        await Promise.resolve()
        await Promise.resolve()
        const next = Array.from(timers)
          .filter(([, timer]) => timer.at <= target)
          .toSorted((a, b) => a[1].at - b[1].at)[0]
        if (!next) break
        time = next[1].at
        timers.delete(next[0])
        next[1].callback()
      }
      time = target
    },
  }
}

function fixture(background: () => Promise<void> = () => Promise.resolve()) {
  const time = clock()
  const calls: number[] = []
  const errors: unknown[] = []
  const controller = createAutoBackground({
    ...time,
    background() {
      calls.push(time.now())
      return background()
    },
    onError: (error) => errors.push(error),
  })
  let snapshot: AutoBackgroundSnapshot = {
    enabled: true,
    delay: 3_000,
    blocked: false,
    candidates: [{ key: "shell", started: 0 }],
  }
  return {
    time,
    calls,
    errors,
    controller,
    update(value: Partial<AutoBackgroundSnapshot> = {}) {
      snapshot = { ...snapshot, ...value }
      controller.update(snapshot)
    },
  }
}

test("waits until the tool has run for the configured three seconds", async () => {
  const f = fixture()
  f.update()
  await f.time.advance(2_999)
  expect(f.calls).toEqual([])
  await f.time.advance(1)
  expect(f.calls).toEqual([3_000])
})

test("a five-second delay waits from the original tool start", async () => {
  const f = fixture()
  f.update({ delay: 5_000 })
  await f.time.advance(4_999)
  expect(f.calls).toEqual([])
  await f.time.advance(1)
  expect(f.calls).toEqual([5_000])
})

test("increasing the pending delay replaces the old deadline without duplicating timers", async () => {
  const f = fixture()
  f.update({ delay: 5_000 })
  await f.time.advance(2_000)
  f.update({ delay: 8_000 })
  expect(f.time.size()).toBe(1)
  await f.time.advance(5_999)
  expect(f.calls).toEqual([])
  await f.time.advance(1)
  expect(f.calls).toEqual([8_000])
})

test("decreasing the delay backgrounds an overdue running tool once", async () => {
  const f = fixture()
  f.update({ delay: 10_000 })
  await f.time.advance(6_000)
  f.update({ delay: 5_000 })
  f.update({ delay: 5_000 })
  await f.time.advance(0)
  expect(f.calls).toEqual([6_000])
  f.update({ candidates: [] })
  await f.time.advance(60_000)
  expect(f.calls).toEqual([6_000])
})

test("delay edits preserve retry backoff and cannot replenish exhausted attempts", async () => {
  const f = fixture()
  f.update()
  await f.time.advance(3_000)
  f.update({ delay: 1_000 })
  await f.time.advance(249)
  expect(f.calls).toEqual([3_000])
  await f.time.advance(60_000)
  expect(f.calls).toEqual([3_000, 3_250, 4_000, 5_500])
  f.update({ delay: 60_000 })
  f.update({ delay: 1_000 })
  await f.time.advance(60_000)
  expect(f.calls).toHaveLength(4)
  expect(f.time.size()).toBe(0)
})

test("increasing the delay during an in-flight attempt postpones retries without overlapping requests", async () => {
  const response = Promise.withResolvers<void>()
  const f = fixture(() => response.promise)
  f.update()
  await f.time.advance(3_000)
  f.update({ delay: 8_000 })
  await f.time.advance(1_000)
  expect(f.calls).toEqual([3_000])
  response.resolve()
  await f.time.advance(3_999)
  expect(f.calls).toEqual([3_000])
  await f.time.advance(1)
  expect(f.calls).toEqual([3_000, 8_000])
})

test("Off keeps delay changes inert until enabled and completion still cancels", async () => {
  const f = fixture()
  f.update({ delay: 5_000 })
  await f.time.advance(1_000)
  f.update({ enabled: false, delay: 2_000 })
  await f.time.advance(5_000)
  expect(f.calls).toEqual([])
  expect(f.time.size()).toBe(0)
  f.update({ enabled: true })
  f.update({ candidates: [] })
  await f.time.advance(60_000)
  expect(f.calls).toEqual([])
})

test("a permission wait honors the latest delay after clearance", async () => {
  const f = fixture()
  f.update({ delay: 5_000, blocked: true })
  await f.time.advance(4_000)
  f.update({ delay: 8_000, blocked: false })
  await f.time.advance(3_999)
  expect(f.calls).toEqual([])
  await f.time.advance(1)
  expect(f.calls).toEqual([8_000])
})

test("uses the tool start time when attached to an existing session", async () => {
  const f = fixture()
  f.update({ candidates: [{ key: "subagent", started: -2_000 }] })
  await f.time.advance(1_000)
  expect(f.calls).toEqual([1_000])
})

test("quick completion cancels the initial timer", async () => {
  const f = fixture()
  f.update()
  await f.time.advance(2_999)
  f.update({ candidates: [] })
  expect(f.time.size()).toBe(0)
  await f.time.advance(60_000)
  expect(f.calls).toEqual([])
})

test("bounds no-op responses to an initial attempt and three spaced retries", async () => {
  const f = fixture()
  f.update()
  await f.time.advance(60_000)
  expect(f.calls).toEqual([3_000, 3_250, 4_000, 5_500])
  expect(f.time.size()).toBe(0)
  expect(f.errors).toEqual([])
})

test("unrelated reactive updates neither postpone deadlines nor reset attempts", async () => {
  const f = fixture()
  for (let index = 0; index < 100; index++) {
    f.update({ candidates: [{ key: "shell", started: 0 }] })
    await f.time.advance(100)
  }
  expect(f.calls).toEqual([3_000, 3_250, 4_000, 5_500])
  expect(f.time.size()).toBe(0)
})

test("Off cancels timers and On preserves the same episode's attempt budget", async () => {
  const f = fixture()
  f.update()
  await f.time.advance(2_000)
  f.update({ enabled: false })
  expect(f.time.size()).toBe(0)
  await f.time.advance(8_000)
  expect(f.calls).toEqual([])
  f.update({ enabled: true })
  await f.time.advance(0)
  expect(f.calls).toEqual([10_000])
  f.update({ enabled: false })
  await f.time.advance(10_000)
  f.update({ enabled: true })
  await f.time.advance(10_000)
  expect(f.calls).toEqual([10_000, 20_000, 20_750, 22_250])
  f.update({ enabled: false })
  f.update({ enabled: true })
  await f.time.advance(60_000)
  expect(f.calls).toHaveLength(4)
})

test("Off and On cannot overlap an in-flight request", async () => {
  const response = Promise.withResolvers<void>()
  const f = fixture(() => response.promise)
  f.update()
  await f.time.advance(3_000)
  f.update({ enabled: false })
  f.update({ enabled: true })
  await f.time.advance(10_000)
  expect(f.calls).toEqual([3_000])
  expect(f.time.size()).toBe(0)
  response.resolve()
  await f.time.advance(249)
  expect(f.calls).toEqual([3_000])
  await f.time.advance(1)
  expect(f.calls).toEqual([3_000, 13_250])
})

test("permission waits pause requests and clearing them starts a fresh bounded episode", async () => {
  const f = fixture()
  f.update({ blocked: true })
  await f.time.advance(10_000)
  expect(f.calls).toEqual([])
  f.update({ blocked: false })
  await f.time.advance(10_000)
  expect(f.calls).toEqual([10_000, 10_250, 11_000, 12_500])
  f.update({ blocked: true })
  f.update({ blocked: false })
  await f.time.advance(0)
  expect(f.calls).toHaveLength(5)
})

test("blocking cancels a retry timer and does not shorten the initial threshold", async () => {
  const f = fixture()
  f.update()
  await f.time.advance(1_000)
  f.update({ blocked: true })
  f.update({ blocked: false })
  await f.time.advance(1_999)
  expect(f.calls).toEqual([])
  await f.time.advance(1)
  f.update({ blocked: true })
  expect(f.time.size()).toBe(0)
  await f.time.advance(10_000)
  expect(f.calls).toEqual([3_000])
})

test("permission clearance during a request waits for it and ignores its obsolete retry state", async () => {
  const response = Promise.withResolvers<void>()
  const f = fixture(() => response.promise)
  f.update()
  await f.time.advance(3_000)
  f.update({ blocked: true })
  f.update({ blocked: false })
  await f.time.advance(1_000)
  expect(f.calls).toEqual([3_000])
  response.resolve()
  await f.time.advance(0)
  expect(f.calls).toEqual([3_000, 4_000])
})

test("a delayed registration can succeed on retry without further progress events", async () => {
  let registered = false
  const f = fixture(() => {
    if (registered) f.update({ candidates: [] })
    return Promise.resolve()
  })
  f.update()
  await f.time.advance(3_000)
  expect(f.calls).toHaveLength(1)
  registered = true
  await f.time.advance(250)
  expect(f.calls).toHaveLength(2)
  expect(f.time.size()).toBe(0)
  await f.time.advance(60_000)
  expect(f.calls).toHaveLength(2)
})

test("multiple tools share one session request and their bounded retry window", async () => {
  const f = fixture()
  f.update({
    candidates: [
      { key: "shell", started: 0 },
      { key: "subagent", started: 0 },
    ],
  })
  await f.time.advance(60_000)
  expect(f.calls).toEqual([3_000, 3_250, 4_000, 5_500])
})

test("new tools wait for a slow in-flight request, even when earlier tools disappear", async () => {
  const response = Promise.withResolvers<void>()
  const f = fixture(() => response.promise)
  f.update()
  await f.time.advance(3_000)
  f.update({ candidates: [{ key: "subagent", started: 3_000 }] })
  await f.time.advance(10_000)
  expect(f.calls).toEqual([3_000])
  response.resolve()
  await f.time.advance(0)
  expect(f.calls).toEqual([3_000, 13_000])
})

test.each(["completion", "manual backgrounding"])("%s during a request cancels subsequent attempts", async () => {
  const response = Promise.withResolvers<void>()
  const f = fixture(() => response.promise)
  f.update()
  await f.time.advance(3_000)
  f.update({ candidates: [] })
  response.resolve()
  await f.time.advance(60_000)
  expect(f.calls).toEqual([3_000])
  expect(f.time.size()).toBe(0)
})

test("new readiness keys reset only their own episode", async () => {
  const f = fixture()
  f.update({
    candidates: [
      { key: "shell", started: 0 },
      { key: "subagent", started: 0 },
    ],
  })
  await f.time.advance(10_000)
  f.update({
    candidates: [
      { key: "shell:sh_ready", started: 0 },
      { key: "subagent", started: 0 },
    ],
  })
  await f.time.advance(0)
  expect(f.calls).toHaveLength(5)
  f.update({ candidates: [{ key: "subagent", started: 0 }] })
  await f.time.advance(60_000)
  expect(f.calls).toHaveLength(5)
})

test("a changed start time gets a fresh three-second threshold", async () => {
  const f = fixture()
  f.update()
  await f.time.advance(10_000)
  f.update({ candidates: [{ key: "shell", started: 10_000 }] })
  await f.time.advance(2_999)
  expect(f.calls).toHaveLength(4)
  await f.time.advance(1)
  expect(f.calls.at(-1)).toBe(13_000)
})

test("API failure reports once and stops retries for unchanged candidates", async () => {
  const error = new Error("Background request failed")
  const f = fixture(() => Promise.reject(error))
  f.update()
  await f.time.advance(3_000)
  f.update()
  f.update({ enabled: false })
  f.update({ enabled: true })
  await f.time.advance(60_000)
  expect(f.calls).toEqual([3_000])
  expect(f.errors).toEqual([error])
  expect(f.time.size()).toBe(0)
})

test("synchronous API exceptions are also reported once", async () => {
  const error = new Error("Disconnected")
  const f = fixture(() => {
    throw error
  })
  f.update()
  await f.time.advance(60_000)
  expect(f.calls).toEqual([3_000])
  expect(f.errors).toEqual([error])
})

test("dispose cancels scheduled work and makes further updates inert", async () => {
  const f = fixture()
  f.update()
  f.controller.dispose()
  f.controller.dispose()
  f.update()
  await f.time.advance(60_000)
  expect(f.calls).toEqual([])
  expect(f.time.size()).toBe(0)
})

test.each(["resolve", "reject"] as const)(
  "a request that %ss after disposal cannot retry or report",
  async (outcome) => {
    const response = Promise.withResolvers<void>()
    const f = fixture(() => response.promise)
    f.update()
    await f.time.advance(3_000)
    f.controller.dispose()
    if (outcome === "resolve") response.resolve()
    if (outcome === "reject") response.reject(new Error("Disposed request"))
    await f.time.advance(60_000)
    expect(f.calls).toEqual([3_000])
    expect(f.errors).toEqual([])
    expect(f.time.size()).toBe(0)
  },
)
