import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test"
import { backgroundDelay, createBackgroundScheduler } from "./scheduler"

afterEach(() => {
  jest.useRealTimers()
  setSystemTime()
})

describe("auto-background scheduler", () => {
  test("reschedules a live delay and serializes bounded readiness retries", async () => {
    jest.useFakeTimers()
    setSystemTime(10_000)
    const pending: ReturnType<typeof Promise.withResolvers<void>>[] = []

    const scheduler = createBackgroundScheduler({
      background: () => {
        const request = Promise.withResolvers<void>()

        pending.push(request)

        return request.promise
      },
      onError: () => {
        throw new Error("unexpected error")
      },
    })

    const snapshot = { enabled: true, blocked: false, delay: 5, candidates: [{ key: "tool:1", started: 10_000 }] }

    scheduler.update(snapshot)
    jest.advanceTimersByTime(4000)
    expect(pending).toHaveLength(0)
    scheduler.update({ ...snapshot, delay: 10 })
    jest.advanceTimersByTime(5999)
    expect(pending).toHaveLength(0)
    jest.advanceTimersByTime(1)
    expect(pending).toHaveLength(1)
    jest.advanceTimersByTime(50_000)
    expect(pending).toHaveLength(1)

    for (const retry of [250, 750, 1500]) {
      pending.at(-1)?.resolve()
      await Promise.resolve()
      await Promise.resolve()
      const count = pending.length

      jest.advanceTimersByTime(retry - 1)
      expect(pending).toHaveLength(count)
      jest.advanceTimersByTime(1)
      expect(pending).toHaveLength(count + 1)
    }

    pending.at(-1)?.resolve()
    await Promise.resolve()
    await Promise.resolve()
    jest.advanceTimersByTime(60_000)
    expect(pending).toHaveLength(4)
    scheduler.dispose()
  })

  test("pending user requests, disabled settings and disposal prevent automatic work", () => {
    jest.useFakeTimers()
    setSystemTime(10_000)
    const calls: string[] = []

    const scheduler = createBackgroundScheduler({
      background: async () => {
        calls.push("background")
      },
      onError() {},
    })

    const snapshot = { enabled: true, blocked: true, delay: 1, candidates: [{ key: "tool", started: 10_000 }] }

    scheduler.update(snapshot)
    jest.advanceTimersByTime(5000)
    expect(calls).toEqual([])
    scheduler.update({ ...snapshot, enabled: false, blocked: false })
    jest.advanceTimersByTime(5000)
    expect(calls).toEqual([])
    scheduler.update({ ...snapshot, blocked: false })
    scheduler.dispose()
    jest.advanceTimersByTime(5000)
    expect(calls).toEqual([])
  })

  test.each([0, -1, 3601, 1.5, NaN, Infinity])("invalid delay %s falls back to five seconds", (delay) => {
    expect(backgroundDelay(delay)).toBe(5)
  })
})
