import { simulatorToolEnvironment } from "./ios-simulator-xcode.js"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { realpath } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { IosPreview } from "@opencode/schema/ios-preview"
import { Effect, Schema } from "effect"
import { selectDevice } from "./ios-simulator.js"
import { scopedBytes } from "./ios-simulator-source.js"

const exec = promisify(execFile)
const pending = new Set<string>()
const Runtime = Schema.Struct({
  bundleId: Schema.String,
  build: Schema.Struct({ id: Schema.String }),
  refresh: Schema.Struct({ sessionId: Schema.String }),
  previewEnabled: Schema.Boolean,
})
const Reply = Schema.Struct({
  ...IosPreview.Output.fields,
  sessionId: Schema.String,
  buildId: Schema.String,
  owner: Schema.String,
  error: Schema.optionalKey(Schema.String),
})
const Manifest = Schema.Struct({ build: Schema.Struct({ id: Schema.String }) })
// Pin all destination directories and atomically replace only the fixed request filename.
const writer = `import os,sys
root,nonce,payload=sys.argv[1:]
flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
directory=os.open(root,flags)
for name in ("Library","Caches","OpenCodeInspector"):
    child=os.open(name,flags,dir_fd=directory)
    os.close(directory)
    directory=child
tmp="."+nonce+".tmp"
fd=os.open(tmp,os.O_WRONLY|os.O_NOFOLLOW|os.O_EXCL|os.O_CREAT,0o600,dir_fd=directory)
try:
    with os.fdopen(fd,"w",encoding="utf-8") as file: file.write(payload)
    os.replace(tmp,"preview-request.json",src_dir_fd=directory,dst_dir_fd=directory)
finally:
    try: os.unlink(tmp,dir_fd=directory)
    except FileNotFoundError: pass
    os.close(directory)`

export function previewPermission(input: IosPreview.Target) {
  const c = input.command
  return {
    action: "ios_preview",
    resources: [
      JSON.stringify([
        input.udid,
        input.bundleId,
        input.buildId,
        input.runtimeSessionId,
        c.action,
        ...(c.action === "apply" ? [c.targetId, c.field] : c.action === "undo" ? [c.editId] : []),
      ]),
    ],
    metadata: { ...input },
  }
}

export const preview = Effect.fn("iosPreview.run")(function* (owner: string, input: IosPreview.Target) {
  const udid = yield* selectDevice(input.udid)
  return yield* Effect.tryPromise({
    try: async (abort) => {
      const target = Schema.decodeUnknownSync(IosPreview.Target)(input)
      const signal = AbortSignal.any([abort, AbortSignal.timeout(12000)])
      const container = async (kind: "data" | "app") => {
        const { stdout } = await exec("/usr/bin/xcrun", ["simctl", "get_app_container", udid, target.bundleId, kind], {
          signal,
          env: simulatorToolEnvironment(),
          timeout: 5000,
        })
        return realpath(stdout.trim())
      }
      const [data, app] = await Promise.all([container("data"), container("app")])
      const directory = join(data, "Library/Caches/OpenCodeInspector")
      const read = async (root: string, path: string) => JSON.parse((await scopedBytes(root, path)).toString("utf8"))
      const [raw, manifest] = await Promise.all([
        read(data, join(directory, "v1.json")),
        read(app, join(app, "InspectorEvidence.json")),
      ])
      const runtime = Schema.decodeUnknownSync(Runtime)(raw)
      const build = Schema.decodeUnknownSync(Manifest)(manifest).build.id
      if (!runtime.previewEnabled) throw Error("The app has not enabled runtime previews")
      if (
        runtime.bundleId !== target.bundleId ||
        runtime.build.id !== target.buildId ||
        build !== target.buildId ||
        runtime.refresh.sessionId !== target.runtimeSessionId
      )
        throw Error("The selected build or inspector session has changed")
      if (pending.has(data)) throw Error("A preview request is already pending for this app")
      pending.add(data)
      const nonce = randomUUID().toUpperCase()
      const write = (id: string, command: IosPreview.Target["command"], cancel: AbortSignal) =>
        exec(
          "/usr/bin/python3",
          [
            "-I",
            "-S",
            "-c",
            writer,
            data,
            id,
            JSON.stringify({
              version: 1,
              sessionId: target.runtimeSessionId,
              buildId: target.buildId,
              owner,
              nonce: id,
              expiresAt: Date.now() + 8000,
              command,
            }),
          ],
          { signal: cancel, timeout: 3000 },
        )
      let sent = false
      try {
        signal.throwIfAborted()
        sent = true
        await write(nonce, target.command, signal)
        for (;;) {
          await delay(90, undefined, { signal })
          const ack = await read(data, join(directory, "preview-response.json")).catch((e: NodeJS.ErrnoException) => {
            if (e.code !== "ENOENT") throw e
          })
          if (!ack) continue
          const result = Schema.decodeUnknownSync(Reply)(ack)
          if (
            result.nonce !== nonce ||
            result.owner !== owner ||
            result.sessionId !== target.runtimeSessionId ||
            result.buildId.toLowerCase() !== target.buildId.toLowerCase()
          )
            continue
          sent = false
          if (result.error) throw Error(result.error)
          return Schema.decodeUnknownSync(IosPreview.Output)(result)
        }
      } finally {
        try {
          if (sent && target.command.action === "apply") {
            // A lost acknowledgement may follow a successful mutation. Only undo our nonce.
            // If the listener has stopped or a newer edit intervened, the SDK lease restores it.
            await write(randomUUID().toUpperCase(), { action: "undo", editId: nonce }, AbortSignal.timeout(2000)).catch(
              () => undefined,
            )
          }
        } finally {
          pending.delete(data)
        }
      }
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })
})
