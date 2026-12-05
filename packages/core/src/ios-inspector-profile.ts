import { IosSimulator } from "@opencode/schema/ios-simulator"
import { Schema } from "effect"
import { createHash } from "node:crypto"
import { lstat, open, realpath } from "node:fs/promises"
import { constants } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, sep } from "node:path"

const Profile = Schema.Struct({
  version: Schema.Literal(1),
  directory: Schema.String,
  project: Schema.String,
  scheme: Schema.NonEmptyString,
  bundleId: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+$/i)),
})

async function jsonFile(path: string, max: number, registered = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > max || (registered && (stat.uid !== process.getuid?.() || stat.mode & 0o022)))
      throw new Error("Invalid inspector file: " + path)
    const bytes = Buffer.alloc(stat.size + 1)
    let size = 0
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size !== stat.size) throw new Error("Inspector file changed: " + path)
    return JSON.parse(bytes.toString("utf8", 0, size))
  } finally {
    await file.close()
  }
}

function relativePath(path: string) {
  return !isAbsolute(path) && path.split(sep).every((part) => part && part !== "." && part !== "..")
}

export async function inspectorProfile(root: string, home = homedir()) {
  const base = join(await realpath(home), "Library/Application Support/OpenCode/ios-inspector/projects")
  const dir = join(base, createHash("sha256").update(root).digest("hex"))
  const stat = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!stat) return
  if (!stat.isDirectory() || (await realpath(dir)) !== dir || stat.uid !== process.getuid?.() || stat.mode & 0o022)
    throw new Error("Invalid inspector registration directory")
  const profile = Schema.decodeUnknownSync(Profile)(await jsonFile(join(dir, "profile.json"), 65536, true))
  if (
    profile.directory !== root ||
    !relativePath(profile.project) ||
    !/\.(xcworkspace|xcodeproj)$/.test(profile.project)
  )
    throw new Error("Inspector profile does not match workspace")
  const builder = join(dir, "build")
  const executable = await lstat(builder)
  if (
    !executable.isFile() ||
    executable.uid !== process.getuid?.() ||
    executable.mode & 0o022 ||
    !(executable.mode & 0o100)
  )
    throw new Error("Invalid registered inspector builder")
  return { ...profile, builder }
}

export async function inspectorProduct(output: string) {
  const product = Schema.decodeUnknownSync(Schema.Struct({ app: Schema.NonEmptyString }))(
    await jsonFile(join(output, "product.json"), 65536),
  )
  if (!relativePath(product.app) || !product.app.endsWith(".app")) throw new Error("Invalid inspector app product")
  const app = join(output, product.app)
  if ((await realpath(app)) !== app || !(await lstat(app)).isDirectory())
    throw new Error("Invalid inspector app location")
  const manifest = Schema.decodeUnknownSync(IosSimulator.EvidenceManifest)(
    await jsonFile(join(app, "InspectorEvidence.json"), 8 * 1024 * 1024),
  )
  if (!manifest.build.id.trim()) throw new Error("Missing inspector evidence build id")
  return app
}
