import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { watch, type FSWatcher } from "node:fs"
import { lstat, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { Flock } from "@opencode/util/flock"

const exec = promisify(execFile)
const ticketName = /^wait-(\d{16})-([1-9]\d{0,9})-[a-f0-9-]{36}$/
let userTemp: string | undefined

async function privateDir(path: string) {
  const info = await lstat(path)
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077 || (await realpath(path)) !== path) {
    throw new Error("The XCTest device lock requires an owner-only directory.")
  }
  return path
}

async function directory(udid: string, signal: AbortSignal) {
  if (process.platform !== "darwin" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(udid)) {
    throw new Error("A macOS simulator UDID is required for XCTest.")
  }
  if (!userTemp) {
    // Unlike HOME, XDG_CACHE_HOME and TMPDIR, this directory belongs to the login user
    // even when two independent OpenCode profiles serve the same CoreSimulator device.
    const { stdout } = await exec("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { signal, timeout: 5000 })
    if (!isAbsolute(stdout.trim())) throw new Error("Cannot locate the macOS user temporary directory.")
    userTemp = await privateDir(await realpath(stdout.trim()))
  }
  const dir = join(userTemp, "opencode-xctest-" + udid.toUpperCase())
  await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error
  })
  return privateDir(dir)
}

async function waiters(dir: string) {
  const tickets: string[] = []
  for (const name of await readdir(dir)) {
    const match = ticketName.exec(name)
    if (!match) continue
    // The caller's startup deadline is four minutes. Expiry also covers PID reuse.
    if (Date.now() - Number(match[1]) / 1000 <= 245_000) {
      try {
        process.kill(Number(match[2]), 0)
        tickets.push(name)
        continue
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
      }
    }
    await rm(join(dir, name), { force: true })
  }
  return tickets.sort()
}

export async function acquireDevice(udid: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const dir = await directory(udid, signal)
  const stamp = Math.floor((performance.timeOrigin + performance.now()) * 1000)
    .toString()
    .padStart(16, "0")
  const ticket = "wait-" + stamp + "-" + process.pid + "-" + randomUUID()
  const path = join(dir, ticket)
  let lease: Flock.Lease | undefined
  try {
    await writeFile(path, "", { flag: "wx", mode: 0o600, signal })
    while ((await waiters(dir))[0] !== ticket) await delay(40, undefined, { signal })
    // A crashed owner's runner has its own 45s idle timeout after the current operation.
    // Give an in-flight 120s command time to finish before treating an abandoned seat as stale.
    lease = await Flock.acquire("runner", { dir, signal, staleMs: 180_000, baseDelayMs: 40, maxDelayMs: 200 })
    signal.throwIfAborted()
  } catch (error) {
    await lease?.release()
    throw error
  } finally {
    await rm(path, { force: true })
  }
  const owner = lease
  let watcher: FSWatcher | undefined
  return {
    runnerMarker: join(dir, "driver-run"),
    waiting: async () => (await waiters(dir)).length > 0,
    onWait(callback: () => void) {
      watcher = watch(dir, { persistent: false }, (_, name) => {
        if (!name || name.startsWith("wait-")) callback()
      })
      watcher.on("error", callback)
    },
    async release() {
      watcher?.close()
      await owner.release()
    },
  }
}
