import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { runXCTestCommand } from "../src/ios-simulator-xctest"
import { acquireDevice } from "../src/ios-simulator-xctest/lease"
import { exchange } from "../src/ios-simulator-xctest/mailbox"
import { tmpdir } from "./fixture/tmpdir"

async function claim(dir: string) {
  const path = join(dir, "claimed.json")
  const deadline = AbortSignal.timeout(5000)
  for (;;) {
    try {
      await rename(join(dir, "request.json"), path)
      const request = JSON.parse(await readFile(path, "utf8"))
      await rm(path)
      return request as { run: string; id: string; op: string; action?: unknown; screenshot?: boolean }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      await delay(5, undefined, { signal: deadline })
    }
  }
}

async function reply(dir: string, id: string, value: object) {
  const tmp = join(dir, "result.tmp")
  await writeFile(tmp, JSON.stringify(value))
  await rename(tmp, join(dir, "reply-" + id + ".json"))
}

test("only the current XCTest run and request can acknowledge an input", async () => {
  await using dir = await tmpdir()
  const run = randomUUID()
  const action = { type: "inputText", text: "synthetic café" } as const
  const command = { op: "action", action } as const
  for (const reason of ["wrong run", "wrong id", "missing result", "ok"]) {
    const output = exchange(dir.path, run, command, ["org.test.fixture"], new AbortController().signal)
    const req = await claim(dir.path)
    expect(req).toMatchObject({ op: "action", run, action, apps: ["org.test.fixture"] })
    await reply(dir.path, req.id, {
      run: reason === "wrong run" ? randomUUID() : run,
      id: reason === "wrong id" ? randomUUID() : req.id,
      ...(reason === "missing result" ? {} : { result: null }),
    })
    if (reason === "ok") expect(await output).toEqual({ result: null })
    else await expect(output).rejects.toThrow(reason === "missing result" ? "acknowledge" : "unrelated")
    expect(await readdir(dir.path)).toEqual([])
  }
})

test("canceling a claimed XCTest input never publishes it again", async () => {
  await using dir = await tmpdir()
  const run = randomUUID()
  const cancel = new AbortController()
  const command = { op: "action", action: { type: "key", key: "Enter" } } as const
  const output = exchange(dir.path, run, command, [], cancel.signal)
  const req = await claim(dir.path)
  cancel.abort()
  await expect(output).rejects.toHaveProperty("name", "AbortError")
  expect(await readdir(dir.path)).toEqual([])
  await reply(dir.path, req.id, { run, id: req.id, result: null })
  await expect(exchange(dir.path, run, command, [], cancel.signal)).rejects.toHaveProperty("name", "AbortError")
  expect(await readdir(dir.path)).toEqual(["reply-" + req.id + ".json"])
})

test("canceling an unclaimed input removes it before it can execute", async () => {
  await using dir = await tmpdir()
  const cancel = new AbortController()
  const command = { op: "action", action: { type: "key", key: "Enter" } } as const
  const output = exchange(dir.path, randomUUID(), command, [], cancel.signal)
  const deadline = AbortSignal.timeout(5000)
  while (!(await readdir(dir.path)).includes("request.json")) await delay(5, undefined, { signal: deadline })
  cancel.abort()
  await expect(output).rejects.toHaveProperty("name", "AbortError")
  expect(await readdir(dir.path)).toEqual([])
})

test.skipIf(process.platform !== "darwin")("canceling a device contender removes its handoff request", async () => {
  const udid = randomUUID()
  const signal = AbortSignal.timeout(5000)
  const owner = await acquireDevice(udid, signal)
  const cancel = new AbortController()
  const pending = acquireDevice(udid, AbortSignal.any([cancel.signal, signal]))
  try {
    while (!(await owner.waiting())) await delay(5, undefined, { signal })
    cancel.abort()
    await expect(pending).rejects.toHaveProperty("name", "AbortError")
    expect(await owner.waiting()).toBe(false)
  } finally {
    cancel.abort()
    await owner.release()
  }
})

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
)

test("a paired XCTest capture reads only its own screenshot and preserves the quick request", async () => {
  await using dir = await tmpdir()
  const run = randomUUID()
  const result = { attributes: { role: "XCUIElementTypeApplication", bounds: "[0,0][1,1]" } }
  const command = { op: "hierarchy", detail: "quick", screenshot: true } as const
  const output = exchange(dir.path, run, command, [], new AbortController().signal)
  const req = await claim(dir.path)
  expect(req).toMatchObject(command)
  await writeFile(join(dir.path, "image-other.png"), "old")
  await writeFile(join(dir.path, "image-" + req.id + ".png"), png)
  await reply(dir.path, req.id, { run, id: req.id, result })
  expect(await output).toEqual({ result, png })
  expect(await readdir(dir.path)).toEqual(["image-other.png"])
})

function mailboxRunner(dir: string) {
  const run = randomUUID()
  const events: string[] = []
  const runner: Parameters<typeof runXCTestCommand>[0] = {
    runtime: "com.apple.CoreSimulator.SimRuntime.iOS-18-6",
    lifetime: new AbortController(),
    pause() {},
    request: (command, _, issue) => exchange(dir, run, command, [], issue()),
    async rest() {
      events.push("rest")
    },
    async stop() {
      events.push("stop")
    },
  }
  return { runner, events }
}

const quick = { op: "hierarchy", detail: "quick" } as const

test("a superseded quick read drains its own reply without returning it or stopping the runner", async () => {
  await using dir = await tmpdir()
  const { runner, events } = mailboxRunner(dir.path)
  const cancel = new AbortController()
  const reason = Symbol("superseded")
  const first = runXCTestCommand(runner, quick, cancel.signal)
  const old = await claim(dir.path)
  cancel.abort(reason)
  await reply(dir.path, old.id, { run: old.run, id: old.id, result: "old" })
  await expect(first).rejects.toBe(reason)
  expect(events).toEqual(["rest"])
  expect(await readdir(dir.path)).toEqual([])

  const second = runXCTestCommand(runner, quick, new AbortController().signal)
  const next = await claim(dir.path)
  expect(next.id).not.toBe(old.id)
  await reply(dir.path, next.id, { run: next.run, id: next.id, result: "new" })
  expect(await second).toEqual({ result: "new" })
  expect(events).toEqual(["rest", "rest"])
})

test("a cancelled iOS 27.2 quick capture drains its own image and keeps XCTest ready for a tap", async () => {
  await using dir = await tmpdir()
  const { runner, events } = mailboxRunner(dir.path)
  runner.runtime = "com.apple.CoreSimulator.SimRuntime.iOS-27-2"
  const cancel = new AbortController()
  const output = runXCTestCommand(runner, { ...quick, screenshot: true }, cancel.signal)
  const req = await claim(dir.path)
  await writeFile(join(dir.path, "image-" + req.id + ".png"), png)
  const rejected = output.catch((error) => error)
  cancel.abort()
  await reply(dir.path, req.id, { run: req.run, id: req.id, result: "stale" })
  expect(await rejected).toBe(cancel.signal.reason)
  expect(events).toEqual(["rest"])
  expect(await readdir(dir.path)).toEqual([])

  const action = { type: "tap", x: 20, y: 40 } as const
  const tap = runXCTestCommand(runner, { op: "action", action }, new AbortController().signal)
  const next = await claim(dir.path)
  expect(next).toMatchObject({ run: req.run, action })
  await reply(dir.path, next.id, { run: req.run, id: next.id, result: null })
  expect(await tap).toEqual({ result: null })
  expect(events).toEqual(["rest", "rest"])
  expect(await readdir(dir.path)).toEqual([])
})

test("a cancelled quick read without a reply still stops the runner", async () => {
  await using dir = await tmpdir()
  const { runner, events } = mailboxRunner(dir.path)
  const cancel = new AbortController()
  const output = runXCTestCommand(runner, quick, cancel.signal)
  await claim(dir.path)
  cancel.abort()
  await expect(output).rejects.toHaveProperty("name", "AbortError")
  expect(events).toEqual(["stop"])
})

test("cancelled app discovery leaves a warm XCTest runner available before dispatch", async () => {
  await using dir = await tmpdir()
  const { runner, events } = mailboxRunner(dir.path)
  runner.runtime = "com.apple.CoreSimulator.SimRuntime.iOS-27-2"
  const cancel = new AbortController()
  const result = runXCTestCommand(
    {
      ...runner,
      async request(_, discovery) {
        cancel.abort()
        discovery.throwIfAborted()
        throw new Error("Expected cancellation")
      },
    },
    { ...quick, screenshot: true },
    cancel.signal,
  )
  await expect(result).rejects.toBe(cancel.signal.reason)
  expect(events).toEqual(["rest"])
  expect(await readdir(dir.path)).toEqual([])
})

test("only an issued quick hierarchy read defers requester cancellation", async () => {
  await using dir = await tmpdir()
  const { runner } = mailboxRunner(dir.path)
  const timeout = new DOMException("Deadline", "TimeoutError")
  const fallback = "com.apple.CoreSimulator.SimRuntime.iOS-27-2-1"
  for (const [command, reason, runtime = runner.runtime] of [
    [quick, undefined],
    [quick, timeout],
    [{ ...quick, screenshot: true }, undefined],
    [{ ...quick, screenshot: true }, timeout, fallback],
    [{ op: "action", action: { type: "tap", x: 20, y: 40 } }, undefined, fallback],
    [{ op: "hierarchy", detail: "full", screenshot: true }, undefined, fallback],
    [{ op: "hierarchy", detail: "full" }, undefined],
    [{ op: "action", action: { type: "key", key: "Enter" } }, undefined],
    [{ op: "orientation", value: "portrait" }, undefined],
  ] as const) {
    const cancel = new AbortController()
    const lifetime = new AbortController()
    const started = Promise.withResolvers<{ discovery: AbortSignal; exchange: AbortSignal }>()
    const output = runXCTestCommand(
      {
        ...runner,
        runtime,
        lifetime,
        async request(_, discovery, issue) {
          const exchange = issue()
          started.resolve({ discovery, exchange })
          await delay(5000, undefined, { signal: exchange })
          throw new Error("Expected cancellation")
        },
      },
      command,
      cancel.signal,
    )
    const signals = await started.promise
    cancel.abort(reason)
    expect(signals.discovery.aborted).toBe(true)
    expect(signals.exchange.aborted).toBe(command !== quick || reason === timeout)
    lifetime.abort()
    expect(signals.exchange.aborted).toBe(true)
    await expect(output).rejects.toBe(cancel.signal.reason)
  }
})
