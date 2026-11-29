import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test"
import type { SessionMessageAssistant, SessionMessageAssistantTool } from "@opencode/client/promise"
import { backgroundCandidates, backgroundDelay, createBackgroundScheduler } from "./scheduler"

afterEach(() => {
  jest.useRealTimers()
  setSystemTime()
})

describe("auto-background scheduler", () => {
  test("selects only foreground shell and subagent calls on the current unfinished assistant", () => {
    const tool = (name: string, background = false): SessionMessageAssistantTool => ({
      type: "tool",
      id: name,
      name,
      time: { created: 100, ran: 200 },
      state: { status: "running", input: { background }, metadata: { shellID: "shell-1", sessionID: "child-1" } },
    })

    const message: SessionMessageAssistant = {
      type: "assistant",
      id: "current",
      agent: "build",
      model: { id: "model", providerID: "test" },
      time: { created: 100 },
      content: [
        tool("shell"),
        tool("bash"),
        tool("subagent"),
        tool("task"),
        tool("shell", true),
        tool("read"),
        { ...tool("shell"), state: { status: "streaming", input: "" } },
      ],
    }

    expect(backgroundCandidates([{ ...message, id: "previous" }, message])).toEqual([
      { key: "current:shell:shell-1", started: 200 },
      { key: "current:bash:shell-1", started: 200 },
      { key: "current:subagent:child-1", started: 200 },
      { key: "current:task:child-1", started: 200 },
    ])
    expect(backgroundCandidates([{ ...message, time: { created: 0, completed: 0 } }])).toEqual([])
  })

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

  test("a rejected request leaves manual retry available and a different tool can still be scheduled", async () => {
    jest.useFakeTimers()
    setSystemTime(10_000)
    const calls: string[] = []

    const scheduler = createBackgroundScheduler({
      background: async () => {
        calls.push("post")
        throw new Error("offline")
      },
      onError: () => {
        calls.push("error")
      },
    })

    const first = { enabled: true, blocked: false, delay: 1, candidates: [{ key: "job-1", started: 1 }] }
    scheduler.update(first)
    jest.advanceTimersByTime(1)
    await Promise.resolve()
    scheduler.update({ ...first, enabled: false })
    scheduler.update(first)
    jest.advanceTimersByTime(60_000)
    expect(calls).toEqual(["post", "error"])
    scheduler.update({ ...first, candidates: [{ key: "job-2", started: Date.now() }] })
    jest.advanceTimersByTime(1000)
    await Promise.resolve()
    expect(calls).toEqual(["post", "error", "post", "error"])
    scheduler.dispose()
  })

  test.each([0, -1, 3601, 1.5, NaN, Infinity])("invalid delay %s falls back to five seconds", (delay) => {
    expect(backgroundDelay(delay)).toBe(5)
  })
})
