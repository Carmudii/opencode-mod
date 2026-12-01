import { randomUUID } from "node:crypto"
import { open, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { IosSimulator } from "@opencode/schema/ios-simulator"

export type Orientation = "portrait" | "landscapeLeft" | "landscapeRight" | "portraitUpsideDown"
export type Command =
  | { op: "hierarchy"; detail: "quick" | "full"; screenshot?: true }
  | { op: "action"; action: typeof IosSimulator.Action.Type }
  | { op: "orientation"; value: Orientation }

export class DriverFailure extends Error {
  constructor(
    message: string,
    readonly missingForeground: boolean,
  ) {
    super("XCTest: " + message)
  }
}

async function boundedFile(path: string, maxBytes: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const file = await open(path, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!file) return
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > maxBytes) throw new Error("Invalid or oversized XCTest reply.")
    return await file.readFile({ signal })
  } finally {
    await file.close()
  }
}

export async function packet(path: string, signal: AbortSignal) {
  const bytes = await boundedFile(path, 32 * 1024 * 1024, signal)
  if (!bytes) return
  const value = JSON.parse(bytes.toString())
  if (!value || typeof value !== "object") throw new Error("Invalid XCTest response.")
  return value as { run?: string; id?: string; error?: string; missingForeground?: boolean; result?: unknown }
}

// There is exactly one writer per device. Swift renames request.json before executing it.
// Cancellation can revoke an unclaimed request. After Swift claims it, never repeat the input.
export async function exchange(dir: string, run: string, command: Command, apps: string[], signal: AbortSignal) {
  signal.throwIfAborted()
  const id = randomUUID()
  const tmp = join(dir, id + ".tmp")
  const request = join(dir, "request.json")
  const replyPath = join(dir, "reply-" + id + ".json")
  try {
    await writeFile(tmp, JSON.stringify({ id, run, ...command, apps }), { mode: 0o600, flag: "wx", signal })
    signal.throwIfAborted()
    await rename(tmp, request)
    for (;;) {
      signal.throwIfAborted()
      const reply = await packet(replyPath, signal)
      if (!reply) {
        await delay(15, undefined, { signal })
        continue
      }
      await rm(replyPath)
      signal.throwIfAborted()
      if (reply.run !== run || reply.id !== id) throw new Error("XCTest returned an unrelated response.")
      if (typeof reply.error === "string") throw new DriverFailure(reply.error, reply.missingForeground === true)
      if (!Object.hasOwn(reply, "result")) throw new Error("XCTest did not acknowledge the request.")
      if (command.op !== "hierarchy" || !command.screenshot) return { result: reply.result }
      const image = join(dir, "image-" + id + ".png")
      const png = await boundedFile(image, 64 * 1024 * 1024, signal)
      if (!png || png.length < 24 || !png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
        throw new Error("XCTest returned an invalid screenshot.")
      await rm(image)
      signal.throwIfAborted()
      return { result: reply.result, png }
    }
  } finally {
    await rm(tmp, { force: true })
    if (signal.aborted) await rm(request, { force: true })
  }
}
