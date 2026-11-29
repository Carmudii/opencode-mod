import { describe, expect, test } from "bun:test"
import { INITIAL_STREAM_CADENCE, transitionStreamCadence } from "./stream-cadence-machine"

describe("stream cadence", () => {
  test("ignores empty arrivals and stale clock events without creating a reveal budget", () => {
    expect(transitionStreamCadence(INITIAL_STREAM_CADENCE, { type: "receive", at: 10, count: 0 })).toBe(
      INITIAL_STREAM_CADENCE,
    )
    const active = transitionStreamCadence(INITIAL_STREAM_CADENCE, { type: "receive", at: 10, count: 4 })
    expect(transitionStreamCadence(active, { type: "receive", at: 10, count: 100 })).toBe(active)
    expect(transitionStreamCadence(active, { type: "frame", at: 9, pending: 4 })).toBe(active)
    expect(transitionStreamCadence(active, { type: "reset" })).toBe(INITIAL_STREAM_CADENCE)
  })

  test("a stalled frame cannot spend the entire paused interval", () => {
    const active = transitionStreamCadence(INITIAL_STREAM_CADENCE, { type: "receive", at: 0, count: 200 })
    const normal = transitionStreamCadence(active, { type: "frame", at: 32, pending: 200 })
    const resumed = transitionStreamCadence(active, { type: "frame", at: 5000, pending: 200 })
    expect(normal.status).toBe("running")
    expect(resumed.status).toBe("running")

    if (normal.status !== "running" || resumed.status !== "running") throw new Error("Missing frame budget")
    expect(resumed.budget).toBe(normal.budget)
    expect(resumed.budget).toBeLessThan(200)
  })

  test("fractional progress eventually reveals a last character and an empty queue keeps no credit", () => {
    let state = transitionStreamCadence(INITIAL_STREAM_CADENCE, { type: "receive", at: 0, count: 1 })
    state = transitionStreamCadence(state, { type: "frame", at: 8, pending: 1 })
    expect(state.status === "running" && state.budget).toBe(0)
    state = transitionStreamCadence(state, { type: "frame", at: 16, pending: 1 })
    expect(state.status === "running" && state.budget).toBe(0)
    state = transitionStreamCadence(state, { type: "frame", at: 24, pending: 1 })
    expect(state.status === "running" && state.budget).toBe(1)
    state = transitionStreamCadence(state, { type: "frame", at: 40, pending: 0 })
    expect(state.status === "running" && state.credit).toBe(0)
    expect(state.status === "running" && state.budget).toBe(0)
  })
})
