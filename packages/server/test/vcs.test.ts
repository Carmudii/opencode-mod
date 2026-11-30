import fs from "node:fs/promises"
import path from "node:path"
import { $ } from "bun"
import { describe, expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Bus } from "@opencode/core/bus"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { FileSystem } from "@opencode/schema/filesystem"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Context, Deferred, Effect, Fiber, Layer, Option, Schedule, Stream } from "effect"
import { initRepo } from "../../core/test/fixture/git"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"
import { serveRoutes } from "./fixture/routes"
import { ServerFetch } from "../src/fetch"

it.live(
  "initializes Git in a markerless project and refreshes its location",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-init-")))
      yield* Effect.promise(() => Bun.write(path.join(tmp.path, "hello.txt"), "hello\n"))
      const server = yield* serveRoutes({
        database: { path: ":memory:" },
        config: { directory: path.join(tmp.path, "config") },
        fs: { filewatcher: false },
        models: { fetch: false },
      })
      yield* server.pluginsLoaded(tmp.path)
      const url = new URL("/api/vcs/init", "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      const before = yield* Effect.promise(() =>
        server.fetch(new URL(`/api/location${url.search}`, "http://opencode.local")),
      )
      expect(before.status).toBe(200)
      const original = yield* Effect.promise(() => before.json())
      const initialized = yield* Effect.promise(() => server.fetch(url, { method: "POST" }))
      expect(initialized.status).toBe(204)
      expect(yield* Effect.promise(() => $`git -C ${tmp.path} rev-parse --is-inside-work-tree`.text())).toBe("true\n")
      url.pathname = "/api/location"
      const location = yield* Effect.promise(() => server.fetch(url))
      expect(location.status).toBe(200)
      const refreshed = yield* Effect.promise(() => location.json())
      expect(refreshed).toMatchObject({ project: { directory: tmp.path } })
      expect(refreshed.project.id).not.toBe(original.project.id)
      const projects = yield* Effect.promise(() => server.fetch(new URL("/api/project", "http://opencode.local")))
      expect(yield* Effect.promise(() => projects.json())).toContainEqual(
        expect.objectContaining({ id: refreshed.project.id, vcs: "git" }),
      )
      url.pathname = "/api/vcs"
      const vcs = yield* Effect.tryPromise({
        try: async () => {
          const response = await server.fetch(url)
          const body: unknown = await response.json()
          if (!isRecord(body) || !isRecord(body.data) || body.data.provider !== "git")
            throw new Error("Git provider not ready")
          return body
        },
        catch: (cause) => cause,
      }).pipe(Effect.retry(Schedule.spaced("10 millis")), Effect.timeout("2 seconds"))
      expect(vcs).toMatchObject({ data: { provider: "git" } })
      url.pathname = "/api/vcs/diff"
      url.searchParams.set("mode", "working")
      const diff = yield* Effect.promise(() => server.fetch(url))
      expect(diff.status).toBe(200)
      expect(yield* Effect.promise(() => diff.json())).toMatchObject({
        data: expect.arrayContaining([expect.objectContaining({ file: "hello.txt" })]),
      })
      url.searchParams.delete("mode")
      url.pathname = "/api/vcs/init"
      const repeated = yield* Effect.promise(() => server.fetch(url, { method: "POST" }))
      expect(repeated.status).toBe(409)
    }),
  15_000,
)

it.live("the first working diff watches external edits before responding and reuses that subscription", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-review-watch-")))
    const directory = path.join(tmp.path, "repo")
    yield* Effect.promise(() => initRepo(directory))
    const watcher = Context.get(yield* Layer.build(Watcher.testLayer), Watcher.Test)
    const server = yield* serveRoutes(
      {
        database: { path: ":memory:" },
        config: { directory: path.join(tmp.path, "config") },
        models: { fetch: false },
      },
      [Watcher.node.replace(Layer.succeed(Watcher.Service, watcher))],
    )
    yield* server.pluginsLoaded(directory)
    const url = new URL("/api/vcs/diff", "http://opencode.local")
    url.searchParams.set("location[directory]", directory)
    const watches = watcher
      .subscriptions()
      .pipe(Effect.map((all) => all.filter((entry) => entry.type === "directory" && entry.path === directory)))
    url.searchParams.set("mode", "committed")
    expect((yield* Effect.promise(() => server.fetch(url))).status).toBe(200)
    expect(yield* watches).toHaveLength(0)

    url.searchParams.set("mode", "working")
    expect((yield* Effect.promise(() => server.fetch(url))).status).toBe(200)
    expect(yield* watches).toHaveLength(1)
    const file = path.join(directory, "new.ts")
    const observed = yield* Context.get(server.context, Bus.Service)
      .subscribe(FileSystem.Event.Changed)
      .pipe(
        Stream.filter((event) => event.location?.directory === directory && event.data.file === file),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      )
    yield* Effect.promise(() => fs.writeFile(file, "export const changed = true\n"))
    yield* watcher.emit({ type: "create", path: file })
    const [event] = yield* Fiber.join(observed).pipe(Effect.timeout("2 seconds"))
    expect(event.data.event).toBe("add")
    const diff = yield* Effect.promise(async () => (await server.fetch(url)).json())
    expect(diff.data).toContainEqual(
      expect.objectContaining({ file: "new.ts", patch: expect.stringContaining("+export const changed = true") }),
    )
    expect(yield* watches).toHaveLength(1)
  }),
)

it.live("working diffs return during slow watch setup and reconcile once the location is protected", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-review-pending-")))
    const directory = path.join(tmp.path, "repo")
    yield* Effect.promise(() => initRepo(directory))
    const watcher = Context.get(yield* Layer.build(Watcher.testLayer), Watcher.Test)
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const held = Watcher.Service.of({
      subscribe: (input, onReady) =>
        input.type === "directory" && input.path === directory
          ? Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(watcher.subscribe(input, onReady)),
            )
          : watcher.subscribe(input, onReady),
    })
    const server = yield* serveRoutes(
      {
        database: { path: ":memory:" },
        config: { directory: path.join(tmp.path, "config") },
        models: { fetch: false },
      },
      [Watcher.node.replace(Layer.succeed(Watcher.Service, held))],
    )
    yield* server.pluginsLoaded(directory)
    const url = new URL("/api/vcs/diff?mode=working", "http://opencode.local")
    url.searchParams.set("location[directory]", directory)
    const read = () => server.fetch(url).then((response) => response.json())
    const pending = yield* Effect.promise(() => Promise.all([read(), read()])).pipe(Effect.forkScoped())
    yield* Deferred.await(entered)
    const early = yield* Fiber.join(pending).pipe(Effect.timeoutOption("5 seconds"))
    const covered = yield* Deferred.make<void>()
    const observed = yield* Context.get(server.context, Bus.Service)
      .subscribe(FileSystem.Event.Changed)
      .pipe(
        Stream.filter((event) => event.location?.directory === directory),
        Stream.tap((event) => (event.data.file === directory ? Deferred.succeed(covered, undefined) : Effect.void)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      )
    const file = path.join(directory, "during-setup.ts")
    yield* Effect.promise(() => fs.writeFile(file, "export const duringSetup = true\n"))
    yield* Deferred.succeed(release, undefined)
    expect(Option.getOrUndefined(early)?.map((body) => body.data)).toEqual([[], []])
    // An open Review rereads on the directory event before the next file-specific event.
    yield* Deferred.await(covered).pipe(Effect.timeout("2 seconds"))
    const [changed] = yield* Effect.promise(read).pipe(Effect.map((body) => body.data))
    expect(changed.patch).toContain("+export const duringSetup = true")
    yield* watcher.emit({ path: file, type: "update" })
    const events = yield* Fiber.join(observed).pipe(Effect.timeout("2 seconds"))
    expect(events.map((event) => [event.data.file, event.data.event])).toEqual([
      [directory, "change"],
      [file, "change"],
    ])
    expect(
      (yield* watcher.subscriptions()).filter((entry) => entry.type === "directory" && entry.path === directory),
    ).toHaveLength(1)
  }),
)

it.live(
  "does not create a project directory while initializing Git",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-missing-")))
      const server = yield* startServer(path.join(tmp.path, "config"))
      const directory = path.join(tmp.path, "absent")
      const url = new URL("/api/vcs/init", server.base)
      url.searchParams.set("location[directory]", directory)
      const response = yield* Effect.promise(() => fetch(url, { method: "POST", headers: server.headers }))
      expect(response.status).not.toBe(204)
      expect(yield* Effect.promise(() => Bun.file(path.join(directory, ".git", "HEAD")).exists())).toBe(false)
    }),
  15_000,
)

it.live(
  "accepts an explicit Git provider and rejects unknown providers without initializing",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-provider-")))
      const server = yield* serveRoutes({
        database: { path: ":memory:" },
        config: { directory: path.join(tmp.path, "config") },
        fs: { filewatcher: false },
        models: { fetch: false },
      })
      yield* server.pluginsLoaded(tmp.path)
      const url = new URL("/api/vcs/init", "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      url.searchParams.set("provider", "unknown")
      const unsupported = yield* Effect.promise(() => server.fetch(url, { method: "POST" }))
      expect(unsupported.status).toBe(400)
      expect(yield* Effect.promise(() => unsupported.json())).toMatchObject({
        _tag: "InvalidRequestError",
        field: "provider",
      })
      expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, ".git", "HEAD")).exists())).toBe(false)
      expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, ".hg", "requires")).exists())).toBe(false)
      url.searchParams.set("provider", "git")
      const initialized = yield* Effect.promise(() => server.fetch(url, { method: "POST" }))
      expect(initialized.status).toBe(204)
      expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, ".git", "HEAD")).exists())).toBe(true)
    }),
  15_000,
)

it.live("returns 501 when a registered VCS provider has no initializer", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-no-init-")))
    const server = yield* serveRoutes(
      {
        database: { path: ":memory:" },
        config: { directory: tmp.path },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      [
        SdkPlugins.node.replace(
          Layer.succeed(
            SdkPlugins.Service,
            SdkPlugins.Service.of({
              register: () => Effect.void,
              all: () => [
                {
                  id: "read-only-vcs",
                  revision: "test",
                  effect: (ctx) =>
                    ctx.vcs
                      .transform((editor) => {
                        editor.add({
                          id: "read-only",
                          name: "Read-only VCS",
                          info: () => Effect.succeed({ branch: {} }),
                          branches: () => Effect.succeed([]),
                          status: () => Effect.succeed([]),
                          diff: () => Effect.succeed([]),
                        })
                      })
                      .pipe(Effect.asVoid),
                },
              ],
            }),
          ),
        ),
      ],
    )
    yield* server.pluginsLoaded(tmp.path)
    const url = new URL("http://opencode.local/api/vcs/init")
    url.searchParams.set("location[directory]", tmp.path)
    url.searchParams.set("provider", "read-only")
    const response = yield* Effect.promise(() => server.handler(new Request(url, { method: "POST" })))
    expect(response.status).toBe(501)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      _tag: "VcsInitNotSupportedError",
      providerID: "read-only",
    })
    expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, ".git", "HEAD")).exists())).toBe(false)
    expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, ".hg", "requires")).exists())).toBe(false)
  }),
)

const describeHg = Bun.which("hg") ? describe : describe.skip

describeHg("Mercurial initialization", () => {
  it.live(
    "initializes and serves an untracked-file diff through the Hg provider",
    () =>
      Effect.gen(function* () {
        const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-hg-init-")))
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "hello.txt"), "hello\n"))
        const server = yield* serveRoutes({
          database: { path: ":memory:" },
          config: { directory: path.join(tmp.path, "config") },
          fs: { filewatcher: false },
          models: { fetch: false },
        })
        yield* server.pluginsLoaded(tmp.path)
        const url = new URL("/api/vcs/init", "http://opencode.local")
        url.searchParams.set("location[directory]", tmp.path)
        url.searchParams.set("provider", "hg")
        const initialized = yield* Effect.promise(() => server.fetch(url, { method: "POST" }))
        expect(initialized.status).toBe(204)
        expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, ".hg", "requires")).exists())).toBe(true)
        url.pathname = "/api/vcs"
        const info = yield* Effect.tryPromise({
          try: async () => {
            const response = await server.fetch(url)
            const body: unknown = await response.json()
            if (!isRecord(body) || !isRecord(body.data) || body.data.provider !== "hg")
              throw new Error("Mercurial provider not ready")
            return body
          },
          catch: (cause) => cause,
        }).pipe(Effect.retry(Schedule.spaced("10 millis")), Effect.timeout("2 seconds"))
        expect(info).toMatchObject({ data: { provider: "hg" } })
        url.pathname = "/api/vcs/diff"
        url.searchParams.set("mode", "working")
        const diff = yield* Effect.promise(() => server.fetch(url))
        expect(diff.status).toBe(200)
        expect(yield* Effect.promise(() => diff.json())).toMatchObject({
          data: expect.arrayContaining([expect.objectContaining({ file: "hello.txt" })]),
        })
        url.pathname = "/api/vcs/init"
        url.searchParams.delete("mode")
        url.searchParams.set("provider", "git")
        const repeated = yield* Effect.promise(() => server.fetch(url, { method: "POST" }))
        expect(repeated.status).toBe(409)
      }),
    15_000,
  )
})

it.live(
  "serves lazy review bases, committed diffs, and unavailable-base errors",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-endpoint-")))
      yield* Effect.promise(async () => {
        await $`git init -b main`.cwd(tmp.path).quiet()
        await $`git config commit.gpgsign false`.cwd(tmp.path).quiet()
        await $`git config user.email test@opencode.test`.cwd(tmp.path).quiet()
        await $`git config user.name Test`.cwd(tmp.path).quiet()
        await Bun.write(path.join(tmp.path, "file.txt"), "base\n")
        await Bun.write(path.join(tmp.path, "other.txt"), "base\n")
        await $`git add .`.cwd(tmp.path).quiet()
        await $`git commit -m initial`.cwd(tmp.path).quiet()
        await $`git checkout -b feature main`.cwd(tmp.path).quiet()
        await Bun.write(path.join(tmp.path, "file.txt"), "committed\n")
        await Bun.write(path.join(tmp.path, "other.txt"), "other\n")
        await $`git commit -am feature`.cwd(tmp.path).quiet()
        await Bun.write(path.join(tmp.path, "file.txt"), "dirty\n")
      })
      const server = yield* startServer(path.join(tmp.path, "config"))
      const url = new URL("/api/vcs/base", server.base)
      url.searchParams.set("location[directory]", tmp.path)
      const base = yield* Effect.tryPromise({
        try: async () => {
          const response = await fetch(url, { headers: server.headers })
          const body: unknown = await response.json()
          if (!isRecord(body) || !isRecord(body.data)) throw new Error("VCS provider not ready")
          return body
        },
        catch: (cause) => cause,
      }).pipe(Effect.retry(Schedule.spaced("10 millis")), Effect.timeout("2 seconds"))
      expect(base).toMatchObject({
        data: { name: "main", ref: "refs/heads/main", source: "reflog" },
      })
      yield* Effect.promise(() => $`git branch -m ambiguous`.cwd(tmp.path).quiet())
      const ambiguous = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
      expect(ambiguous.status).toBe(503)
      expect(yield* Effect.promise(() => ambiguous.json())).toMatchObject({
        _tag: "ServiceUnavailableError",
        message: "Choose a review base",
      })
      url.pathname = "/api/vcs/diff"
      url.searchParams.set("mode", "committed")
      url.searchParams.set("base", "refs/heads/main")
      const diff = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
      expect(diff.status).toBe(200)
      expect(yield* Effect.promise(() => diff.json())).toMatchObject({
        data: [
          { file: "file.txt", patch: expect.stringContaining("-base\n+committed"), additions: 1, deletions: 1 },
          { file: "other.txt", additions: 1, deletions: 1 },
        ],
      })
      url.searchParams.set("path", "file.txt")
      url.searchParams.set("context", "3")
      const selected = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
      expect(selected.status).toBe(200)
      expect(yield* Effect.promise(() => selected.json())).toMatchObject({
        data: [{ file: "file.txt", patch: expect.stringContaining("-base\n+committed"), additions: 1, deletions: 1 }],
      })
      url.searchParams.set("path", "missing.txt")
      const absent = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
      expect(absent.status).toBe(200)
      expect(yield* Effect.promise(() => absent.json())).toMatchObject({ data: [] })
      url.searchParams.delete("path")
      url.searchParams.set("base", "missing")
      const unavailable = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
      expect(unavailable.status).toBe(503)
      expect(yield* Effect.promise(() => unavailable.json())).toMatchObject({
        _tag: "ServiceUnavailableError",
        service: "vcs",
      })
      yield* Effect.promise(() => $`git branch -D main`.cwd(tmp.path).quiet())
      url.searchParams.delete("base")
      url.searchParams.set("mode", "branch")
      const noBase = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
      expect(noBase.status).toBe(503)
      expect(yield* Effect.promise(() => noBase.json())).toMatchObject({
        _tag: "ServiceUnavailableError",
        service: "vcs",
        message: "No review base available",
      })
    }),
  20_000,
)

it.live(
  "lists cold nested Git folders through the active root without booting child Locations",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-folders-")))
      const directory = path.join(tmp.path, "repo")
      const folder = "maestro/cases/login_page"
      yield* Effect.promise(async () => {
        await fs.mkdir(directory)
        await initRepo(directory)
        const child = path.join(directory, "modules/library")
        await fs.mkdir(child, { recursive: true })
        await initRepo(child)
        await Bun.write(path.join(child, "src/value.ts"), "export const value = 'base'\n")
        await $`git add .`.cwd(child).quiet()
        await $`git commit -m source`.cwd(child).quiet()
        await $`git -c protocol.file.allow=always submodule add ./modules/library modules/library`
          .cwd(directory)
          .quiet()
        await $`git submodule absorbgitdirs modules/library`.cwd(directory).quiet()
        await $`git commit -m submodule`.cwd(directory).quiet()
        await Bun.write(path.join(child, "src/value.ts"), "export const value = 'changed'\n")
        await Bun.write(path.join(child, "src/new.ts"), "export const created = true\n")
        await fs.mkdir(path.join(directory, folder, "details"), { recursive: true })
        await fs.mkdir(path.join(directory, "maestro/cases/start_page"), { recursive: true })
        await Promise.all([
          Bun.write(path.join(directory, ".gitignore"), "ignored.yaml\n"),
          Bun.write(path.join(directory, "outside.yaml"), "outside: true\n"),
          Bun.write(path.join(directory, folder, "invalid.yaml"), "login: invalid\n"),
          Bun.write(path.join(directory, folder, "valid.yaml"), "login: valid\n"),
          Bun.write(path.join(directory, folder, "ignored.yaml"), "ignored: true\n"),
          Bun.write(path.join(directory, folder, "details/flow.yaml"), "flow: details\n"),
          Bun.write(path.join(directory, "maestro/cases/start_page/main.yaml"), "start: true\n"),
        ])
      })
      const activations: string[] = []
      const server = yield* serveRoutes(
        {
          database: { path: ":memory:" },
          config: { directory: path.join(tmp.path, "config"), project: false },
          fs: { filewatcher: false },
          models: { fetch: false },
        },
        [
          SdkPlugins.node.replace(
            Layer.succeed(
              SdkPlugins.Service,
              SdkPlugins.Service.of({
                register: () => Effect.void,
                all: () => [
                  {
                    id: "observe-folder-locations",
                    revision: "test",
                    effect: (ctx) => Effect.sync(() => void activations.push(ctx.location.directory)),
                  },
                ],
              }),
            ),
          ),
        ],
      )
      yield* server.pluginsLoaded(directory)
      const handler = server.handler
      expect(activations).toEqual([directory])
      const requests: URL[] = []
      const client = OpenCode.make({
        baseUrl: "http://opencode.local",
        fetch: Object.assign(
          (input: string | URL | Request, init?: RequestInit) => {
            const request = new Request(input, init)
            requests.push(new URL(request.url))
            return handler(request)
          },
          { preconnect: fetch.preconnect },
        ),
      })
      const list = (folder: string) =>
        Effect.promise(async (signal) => {
          const body = await client.vcs.diff(
            { location: { directory }, mode: "working", untracked: "folders", "experimental.folder": folder },
            { signal },
          )
          expect(body.location.directory).toBe(directory)
          return body.data
        })

      const login = yield* list(folder)
      expect(login.map((row) => row.file)).toEqual([
        `${folder}/details/`,
        `${folder}/invalid.yaml`,
        `${folder}/valid.yaml`,
      ])
      expect(login[2]).toMatchObject({ status: "added", patch: expect.stringContaining("+login: valid") })
      const details = yield* list(`${folder}/details`)
      expect(details).toHaveLength(1)
      expect(details[0]).toMatchObject({ file: `${folder}/details/flow.yaml`, status: "added" })
      const start = yield* list("maestro/cases/start_page")
      expect(start).toHaveLength(1)
      expect(start[0]).toMatchObject({ file: "maestro/cases/start_page/main.yaml", status: "added" })
      expect(requests.map((request) => request.searchParams.get("experimental.folder"))).toEqual([
        folder,
        `${folder}/details`,
        "maestro/cases/start_page",
      ])
      const module = yield* list("modules/library/src")
      expect(module.map((row) => row.file)).toEqual(["modules/library/src/new.ts", "modules/library/src/value.ts"])
      expect(module[1]).toMatchObject({
        status: "modified",
        patch: expect.stringContaining("-export const value = 'base'\n+export const value = 'changed'"),
      })
      const exact = yield* Effect.promise((signal) =>
        client.vcs.diff({ location: { directory }, mode: "working", path: "modules/library/src/value.ts" }, { signal }),
      )
      expect(exact.data).toHaveLength(1)
      expect(exact.data[0]?.patch).toContain("+++ b/modules/library/src/value.ts")
      const loaded = yield* Effect.promise((signal) =>
        handler(new Request("http://opencode.local/api/debug/location", { signal })),
      )
      expect(loaded.status).toBe(200)
      expect(yield* Effect.promise(() => loaded.json())).toEqual([{ directory }])
      expect(activations).toEqual([directory])
    }),
  // Real Git fixture and HTTP routing, without sleeps or timing assertions.
  15_000,
)

it.live("maps a failing base provider to HTTP 503 instead of null metadata", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-failure-")))
    const handler = yield* ServerFetch.make(
      {
        database: { path: ":memory:" },
        config: { directory: tmp.path },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      {
        overrides: [
          SdkPlugins.node.replace(
            Layer.succeed(
              SdkPlugins.Service,
              SdkPlugins.Service.of({
                register: () => Effect.void,
                all: () => [
                  {
                    id: "failing-vcs",
                    revision: "test",
                    effect: (ctx) =>
                      ctx.vcs
                        .transform((editor) => {
                          editor.add({
                            id: "failing",
                            name: "Failing VCS",
                            info: () => Effect.succeed({ branch: {} }),
                            branches: () => Effect.succeed([]),
                            status: () => Effect.succeed([]),
                            diff: () => Effect.succeed([]),
                            base: () => Effect.fail(new Error("provider failure")),
                          })
                          editor.default.set("failing")
                        })
                        .pipe(Effect.asVoid),
                  },
                ],
              }),
            ),
          ),
        ],
      },
    )
    const url = new URL("http://opencode.local/api/vcs/base")
    url.searchParams.set("location[directory]", tmp.path)
    const response = yield* Effect.promise(() => handler(new Request(url))).pipe(
      Effect.filterOrFail((response) => response.status === 503),
      Effect.retry(Schedule.spaced("10 millis")),
      Effect.timeout("2 seconds"),
    )
    expect(response.status).toBe(503)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      _tag: "ServiceUnavailableError",
      service: "vcs",
      message: "VCS provider could not resolve a review base",
    })
  }),
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
