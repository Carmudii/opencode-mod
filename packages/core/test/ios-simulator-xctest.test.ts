import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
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

test("a paired XCTest capture reads only its own screenshot and preserves the quick request", async () => {
  await using dir = await tmpdir()
  const run = randomUUID()
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  )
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
