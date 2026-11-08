import fs from "node:fs/promises"
import path from "node:path"
import { $ } from "bun"
import { expect } from "bun:test"
import { Effect, Schema } from "effect"
import { GitWorkspace } from "@opencode/schema/git-workspace"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { OpenCode } from "@opencode/client"
import { initGit } from "../../core/test/fixture/git"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"

it.live(
  "serves Git workspace operations with location envelopes and typed failures",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-git-workspace-api-")))
      const directory = AbsolutePath.make(path.join(tmp.path, "repo"))
      const remote = path.join(tmp.path, "remote.git")
      yield* Effect.promise(async () => {
        await initGit(directory, "-b", "main")
        await $`git init --bare ${remote}`.quiet()
        await fs.writeFile(path.join(directory, "file.txt"), "initial\n")
      })
      const server = yield* startServer(path.join(tmp.path, "config"))
      const api = OpenCode.make({ baseUrl: server.base, headers: server.headers })
      const request = (endpoint: string, method = "GET", payload?: unknown, query?: Record<string, string>) =>
        Effect.promise(async () => {
          const url = new URL(`/api/git-workspace/${endpoint}`, server.base)
          url.searchParams.set("location[directory]", directory)
          for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value)
          const response = await fetch(url, {
            method,
            headers: { ...server.headers, "content-type": "application/json" },
            body: payload === undefined ? undefined : JSON.stringify(payload),
          })
          const body: unknown = await response.json()
          return { status: response.status, body }
        })
      const status = (endpoint: string, payload?: unknown) =>
        request(endpoint, payload === undefined ? "GET" : "POST", payload).pipe(
          Effect.map((result) => {
            expect({ endpoint, ...result }).toMatchObject({ status: 200 })
            const body = Schema.decodeUnknownSync(Location.response(GitWorkspace.Status))(result.body)
            expect(body.location.directory).toBe(directory)
            return body.data
          }),
        )

      expect(yield* status("status")).toMatchObject({ branch: "main", unborn: true })
      const unauthorized = new URL("/api/git-workspace/stage", server.base)
      unauthorized.searchParams.set("location[directory]", directory)
      expect(
        (yield* Effect.promise(() =>
          fetch(unauthorized, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ paths: ["file.txt"] }),
          }),
        )).status,
      ).toBe(401)
      expect((yield* status("status")).entries[0]?.untracked).toBe(true)
      expect((yield* status("stage", { paths: ["file.txt"] })).entries[0]?.index).toBe("A")
      expect((yield* status("unstage", { paths: ["file.txt"] })).entries[0]?.untracked).toBe(true)
      yield* status("stage", { paths: ["file.txt"] })
      const committed = yield* status("commit", { message: "initial" })
      expect(committed.entries).toEqual([])
      expect(committed.head).toMatch(/^[0-9a-f]+$/)
      expect(yield* Effect.promise(() => api.git.workspace.status({ location: { directory } }))).toMatchObject({
        location: { directory },
        data: { head: committed.head },
      })
      yield* Effect.promise(async () => {
        await expect(api.git.workspace.commit({ location: { directory }, message: "empty" })).rejects.toMatchObject({
          _tag: "GitWorkspaceError",
          operation: "commit",
          code: "empty-index",
        })
      })
      expect(yield* request("commit", "POST", { message: "empty" })).toMatchObject({
        status: 422,
        body: { _tag: "GitWorkspaceError", operation: "commit", code: "empty-index" },
      })
      expect((yield* request("stage", "POST", { paths: [] })).status).toBe(400)
      expect((yield* request("log", "GET", undefined, { limit: "201" })).status).toBe(400)
      expect(yield* request("stage", "POST", { paths: ["../outside"] })).toMatchObject({
        status: 422,
        body: { _tag: "GitWorkspaceError", code: "invalid-input" },
      })

      expect((yield* status("branch", { name: "feature", switch: true })).branch).toBe("feature")
      expect((yield* status("branch/switch", { name: "main" })).branch).toBe("main")
      expect(yield* request("branch")).toMatchObject({
        status: 200,
        body: { data: expect.arrayContaining([expect.objectContaining({ name: "main", current: true })]) },
      })
      expect(yield* request("log", "GET", undefined, { limit: "1", offset: "0", ref: "HEAD" })).toMatchObject({
        status: 200,
        body: {
          data: { items: [expect.objectContaining({ hash: committed.head, subject: "initial" })], hasMore: false },
        },
      })
      expect(yield* request("diff", "GET", undefined, { ref: "HEAD", path: "file.txt", context: "0" })).toMatchObject({
        status: 200,
        body: { data: [expect.objectContaining({ file: "file.txt", patch: expect.stringContaining("+initial") })] },
      })

      yield* status("remote", { name: "origin", url: remote })
      expect(yield* request("remote")).toMatchObject({
        status: 200,
        body: { data: [{ name: "origin", fetchURL: remote, pushURL: remote }] },
      })
      expect((yield* status("push", {})).upstream).toBe("origin/main")
      yield* status("fetch", { remote: "origin", branch: "main" })
      expect((yield* status("pull", {})).head).toBe(committed.head)
      expect((yield* request("remote", "DELETE", { name: "origin" })).status).toBe(200)
      expect(yield* request("remote")).toMatchObject({ status: 200, body: { data: [] } })

      yield* Effect.promise(() => fs.writeFile(path.join(directory, "file.txt"), "saved\n"))
      expect((yield* status("stash", { message: "save" })).entries).toEqual([])
      const saved = yield* request("stash")
      expect(saved.status).toBe(200)
      const stashes = Schema.decodeUnknownSync(Location.response(Schema.Array(GitWorkspace.Stash)))(saved.body).data
      const selected = stashes[0]
      if (!selected) throw new Error("stash missing")
      for (const operation of ["pop", "drop"]) {
        expect(yield* request(`stash/${operation}`, "POST", { ref: selected.hash })).toMatchObject({
          status: 422,
          body: {
            _tag: "GitWorkspaceError",
            operation: `stash.${operation}`,
            code: "rejected",
            message: expect.stringContaining("retained"),
          },
        })
      }
      expect(yield* Effect.promise(() => fs.readFile(path.join(directory, "file.txt"), "utf8"))).toBe("initial\n")
      expect(yield* request("stash")).toEqual(saved)
      yield* status("stash/apply", { ref: selected.hash })
      expect(yield* Effect.promise(() => fs.readFile(path.join(directory, "file.txt"), "utf8"))).toBe("saved\n")
      expect(yield* request("stash")).toEqual(saved)
      yield* status("stash", {})
      yield* status("stash/apply", { ref: "stash@{0}" })
      expect(yield* request("stash/pop", "POST", { ref: "stash@{999}" })).toMatchObject({
        status: 422,
        body: { _tag: "GitWorkspaceError", operation: "stash.pop", code: "not-found" },
      })
    }),
  // Boots a real server and invokes all 20 routes, spawning Git against disposable local repositories.
  30_000,
)

it.live("returns a typed non-repository error over HTTP without initializing Git", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-git-workspace-missing-")))
    const directory = path.join(tmp.path, "plain")
    yield* Effect.promise(() => fs.mkdir(directory))
    const server = yield* startServer(path.join(tmp.path, "config"))
    const url = new URL("/api/git-workspace/status", server.base)
    url.searchParams.set("location[directory]", directory)
    const response = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
    expect(response.status).toBe(422)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      _tag: "GitWorkspaceError",
      operation: "status",
      code: "not-repository",
    })
    expect(yield* Effect.promise(() => Bun.file(path.join(directory, ".git", "HEAD")).exists())).toBe(false)
  }),
)
