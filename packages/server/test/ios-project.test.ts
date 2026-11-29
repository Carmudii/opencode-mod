import { OpenCode } from "@opencode/client/promise"
import { expect } from "bun:test"
import { Effect } from "effect"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

if (process.platform === "darwin")
  it.live(
    "generated client discovers the session's projects and respects that session's denied lifecycle operation",
    Effect.gen(function* () {
      const folder = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      yield* Effect.promise(async () => {
        await mkdir(join(folder.path, "Example.xcodeproj"))
      })
      const handler = yield* ServerFetch.make({
        database: { path: ":memory:" },
        models: { fetch: false },
        fs: { filewatcher: false },
        password: "test",
      })
      const client = OpenCode.make({
        baseUrl: "http://opencode.local",
        headers: { authorization: "Basic " + btoa("opencode:test") },
        fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init)), {
          preconnect: fetch.preconnect,
        }),
      })
      yield* Effect.promise(async () => {
        const session = await client.session.create({
          location: { directory: folder.path },
          permissions: [
            { action: "ios_project_runtimeLogs", resource: "*", effect: "deny" },
            { action: "ios_project_discover", resource: "*", effect: "allow" },
            { action: "ios_project_schemes", resource: "*", effect: "deny" },
          ],
        })
        const run = client.experimental.iosProject.run
        await expect(
          run({
            sessionID: session.id,
            command: {
              action: "runtimeLogs",
              udid: "01234567-1234-1234-1234-0123456789ab",
              bundleId: "org.example.App",
            },
          }),
        ).rejects.toThrow(/denied/i)
        const result = await run({ sessionID: session.id, command: { action: "discover" } })
        expect(result.projects).toEqual(["Example.xcodeproj"])
        await expect(
          run({ sessionID: session.id, command: { action: "schemes", project: "Example.xcodeproj" } }),
        ).rejects.toThrow(/denied/i)
      })
    }),
  )
