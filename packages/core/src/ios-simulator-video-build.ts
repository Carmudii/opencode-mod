import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import source from "./ios-simulator-video-native.m" with { type: "text" }
import { simulatorToolEnvironment } from "./ios-simulator-xcode.js"

const run = promisify(execFile)
const digest = createHash("sha256").update(source).digest("hex")
let build: Promise<string | undefined> | undefined
let retryAt = 0

async function compile(env: NodeJS.ProcessEnv) {
  const directory = join(await realpath(homedir()), "Library", "Caches", "OpenCode", "simulator-video")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const info = await lstat(directory)
  if ((await realpath(directory)) !== directory || info.uid !== process.getuid?.() || info.mode & 0o022)
    throw new Error("Invalid simulator video cache directory")
  const name = `sender-${process.arch}-${digest}`
  const result = join(directory, name)
  const cached = await lstat(result).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (cached?.isFile() && cached.uid === info.uid && (cached.mode & 0o777) === 0o700) return result
  const temporary = await mkdtemp(join(directory, "build-"))
  try {
    await writeFile(join(temporary, "sender.m"), source, { mode: 0o600 })
    await run(
      "/usr/bin/xcrun",
      [
        "--sdk",
        "macosx",
        "clang",
        "-fobjc-arc",
        "-O2",
        "sender.m",
        "-o",
        "sender",
        "-framework",
        "Foundation",
        "-framework",
        "CoreGraphics",
        "-framework",
        "CoreImage",
        "-framework",
        "IOSurface",
        "-framework",
        "ImageIO",
      ],
      { cwd: temporary, env, timeout: 60_000 },
    )
    const output = join(temporary, "sender")
    await chmod(output, 0o700)
    await rename(output, result)
    return result
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

export async function nativeVideoCommand(udid: string, signal: AbortSignal) {
  if (process.platform !== "darwin" || performance.now() < retryAt) return
  const env = simulatorToolEnvironment()
  if (!env.DEVELOPER_DIR) return
  signal.throwIfAborted()
  // Compilation is shared by devices. An abandoned request may leave a warm
  // compiler cache, but cannot start a sender or wait on another device.
  const ready = (build ??= compile(env)
    .catch(() => {
      retryAt = performance.now() + 5000
      return undefined
    })
    .finally(() => {
      build = undefined
    }))
  const canceled = Promise.withResolvers<never>()
  const abort = () => canceled.reject(signal.reason)
  signal.addEventListener("abort", abort, { once: true })
  try {
    const file = await Promise.race([ready, canceled.promise])
    if (file) return { file, args: [udid, env.DEVELOPER_DIR], env }
  } finally {
    signal.removeEventListener("abort", abort)
  }
}
