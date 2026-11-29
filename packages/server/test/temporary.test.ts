import { expect } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "node:fs/promises"
import path from "node:path"
import { createServer } from "node:http"
import { OpenCode } from "@opencode/client"
import { NodeHttpServer } from "@effect/platform-node"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Integration } from "@opencode/core/integration"
import { Temporary } from "@opencode/schema/temporary"
import { Session } from "@opencode/schema/session"
import { Credential } from "@opencode/schema/credential"
import { PersistentPty } from "@opencode/schema/persistent-pty"
import { Shell } from "@opencode/schema/shell"
import { Context, Effect, Exit, Layer, Option, Schedule, Schema, Scope } from "effect"
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http"
import { TestClock } from "effect/testing"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { createRoutes } from "../src/routes"
import { startServer } from "./fixture/server"

const SessionResponse = Schema.Struct({ data: Schema.toEncoded(Session.Info) })
const SessionsResponse = Schema.Struct({ data: Schema.Array(Schema.toEncoded(Session.Info)) })

const setup = (network = false, replacements: LayerNode.Replacements = []) =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-temporary-test-")))
    const owner = yield* Scope.Scope
    const scope = yield* Scope.fork(owner, "sequential")
    const options = {
      app: { version: "test" },
      password: "temporary-test",
      database: { path: path.join(root.path, "normal.sqlite") },
      config: { directory: path.join(root.path, "config"), project: false, claude: false },
      models: { fetch: false },
      fs: { filewatcher: false, fff: false },
    }
    const overrides = [
      Global.node.replace(
        Global.layerWith({
          home: root.path,
          data: path.join(root.path, "data"),
          config: path.join(root.path, "config"),
          state: path.join(root.path, "state"),
          cache: path.join(root.path, "cache"),
          bin: path.join(root.path, "bin"),
          log: path.join(root.path, "log"),
          repos: path.join(root.path, "repos"),
          tmp: path.join(root.path, "tmp"),
        }),
      ),
      ...replacements,
    ]
    const transport = yield* Effect.gen(function* () {
      if (!network) return { base: "http://opencode.local", handler: yield* ServerFetch.make(options, { overrides }) }
      const context = yield* Layer.build(
        createRoutes(options, () => [], overrides).pipe(Layer.provide(NodeHttpServer.layerHttpServices)),
      )
      const server = yield* NodeHttpServer.make(createServer, { port: 0, host: "127.0.0.1" })
      yield* server
        .serve(Context.get(context, HttpRouter.HttpRouter).asHttpEffect())
        .pipe(Effect.provide(NodeHttpServer.layerHttpServices))
      return { base: HttpServer.formatAddress(server.address), handler: (request: Request) => fetch(request) }
    }).pipe(Effect.provideService(Scope.Scope, scope))
    const request = (url: string, init: RequestInit = {}, status = 200, authorized = true) =>
      Effect.promise(async () => {
        const response = await transport.handler(
          new Request(`${transport.base}${url}`, {
            ...init,
            headers: {
              "content-type": "application/json",
              ...(authorized ? { authorization: `Basic ${btoa("opencode:temporary-test")}` } : {}),
              ...init.headers,
            },
          }),
        )
        expect({
          url,
          status: response.status,
          body: response.status === status ? undefined : await response.text(),
        }).toEqual({ url, status, body: undefined })
        return response
      })
    const json = (url: string, init?: RequestInit) =>
      request(url, init).pipe(Effect.flatMap((response) => Effect.promise(() => response.json() as Promise<unknown>)))
    const waitForCatalog = (basePath: string, group: "integration" | "provider", id: string) =>
      json(`${basePath}/api/${group}?location[directory]=${encodeURIComponent(root.path)}`).pipe(
        Effect.map(
          Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) })),
        ),
        Effect.repeat({
          while: (catalog) => !catalog.data.some((entry) => entry.id === id),
          schedule: Schedule.spaced("25 millis"),
        }),
        Effect.timeout("5 seconds"),
      )
    const create = () =>
      json("/api/temporary", { method: "POST" }).pipe(Effect.map(Schema.decodeUnknownSync(Temporary.Lease)))
    const session = (basePath: string, title: string) =>
      json(`${basePath}/api/session`, {
        method: "POST",
        body: JSON.stringify({ title, location: { directory: root.path } }),
      }).pipe(
        Effect.map(Schema.decodeUnknownSync(SessionResponse)),
        Effect.map((response) => response.data),
      )
    const list = (basePath: string) =>
      json(`${basePath}/api/session`).pipe(
        Effect.map(Schema.decodeUnknownSync(SessionsResponse)),
        Effect.map((response) => response.data.map((session) => session.id)),
      )
    return { root: root.path, scope, base: transport.base, request, json, create, session, list, waitForCatalog }
  })

it.live("exposes typed leases and authenticated child requests through the normal process dispatcher", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-lease-client-")))
    const server = yield* startServer(root.path)
    const client = OpenCode.make({ baseUrl: server.base, headers: server.headers })
    yield* Effect.promise(async () => {
      const lease = await client.temporary.create()
      const url = new URL(lease.basePath + "/api/info", server.base)
      expect((await fetch(url)).status).toBe(401)
      const child = OpenCode.make({ baseUrl: new URL(lease.basePath, server.base).href, headers: server.headers })
      expect(await child.server.info()).toMatchObject({ version: "test-version" })
      const session = await child.session.create({ title: "lease-only", location: { directory: root.path } })
      expect((await child.session.list()).data.map((item) => item.id)).toContain(session.id)
      expect((await client.session.list()).data.map((item) => item.id)).not.toContain(session.id)
      const renewed = await client.temporary.heartbeat({ id: lease.id })
      expect(renewed.id).toBe(lease.id)
      expect(renewed.expiresAt).toBeGreaterThanOrEqual(lease.expiresAt)
      await client.temporary.close({ id: lease.id })
      expect((await fetch(url, { headers: server.headers })).status).toBe(404)
      expect(await client.server.info()).toMatchObject({ version: "test-version" })
    })
  }),
)

it.live("isolates temporary history from other leases and the normal database, then revokes and cleans it", () =>
  Effect.gen(function* () {
    const server = yield* setup()
    const normal = yield* server.session("", "normal-session-control")
    const first = yield* server.create()
    const second = yield* server.create()
    expect(first.capabilities).toEqual({ history: "memory", artifacts: "temporary-disk", providerPrivacy: false })
    expect(first.heartbeatIntervalMs).toBe(30_000)
    expect(first.idleTimeoutMs).toBe(1_800_000)
    expect(first.id).not.toBe(second.id)
    const canary = `temporary-history-${crypto.randomUUID()}`
    const ephemeral = yield* server.session(first.basePath, canary)
    const other = yield* server.session(second.basePath, "second lease")
    yield* server.json(`${first.basePath}/api/session/${ephemeral.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: canary, resume: false }),
    })
    expect(yield* server.json(`${first.basePath}/api/session/${ephemeral.id}/inbox`)).toMatchObject({
      data: [{ payload: { text: canary } }],
    })
    expect(yield* server.list("")).toEqual([normal.id])
    expect(yield* server.list(first.basePath)).toEqual([ephemeral.id])
    expect(yield* server.list(second.basePath)).toEqual([other.id])
    yield* server.request(`/api/session/${ephemeral.id}`, {}, 404)
    yield* server.request(`${second.basePath}/api/session/${ephemeral.id}`, {}, 404)
    yield* server.request(`${first.basePath}/api/session/${normal.id}`, {}, 404)
    yield* server.request(`${first.basePath}/api/temporary`, { method: "POST" }, 503)
    const roots = yield* Effect.promise(() => fs.readdir(path.join(server.root, "tmp")))
    expect(roots.filter((name) => name.startsWith("temporary-"))).toHaveLength(2)
    if (process.platform !== "win32") {
      for (const name of roots) {
        expect((yield* Effect.promise(() => fs.stat(path.join(server.root, "tmp", name)))).mode & 0o777).toBe(0o700)
      }
    }
    const files = yield* Effect.promise(() => fs.readdir(server.root, { recursive: true, withFileTypes: true }))
    for (const entry of files.filter((entry) => entry.isFile())) {
      const bytes = yield* Effect.promise(() => fs.readFile(path.join(entry.parentPath, entry.name)))
      expect(bytes.includes(Buffer.from(canary))).toBe(false)
      if (entry.name.endsWith(".sqlite")) expect(entry.name).toBe("normal.sqlite")
    }
    yield* server.request(`/api/temporary/${first.id}`, { method: "DELETE", keepalive: true }, 204)
    yield* server.request(`/api/temporary/${first.id}`, { method: "DELETE" }, 204)
    yield* server.request(`${first.basePath}/api/session`, {}, 404)
    yield* server.request(`/api/temporary/${first.id}/heartbeat`, { method: "POST" }, 404)
    expect(yield* server.list(second.basePath)).toEqual([other.id])
    expect(yield* server.list("")).toEqual([normal.id])
    expect(yield* Effect.promise(() => fs.readdir(path.join(server.root, "tmp")))).toHaveLength(1)
    yield* Scope.close(server.scope, Exit.void)
    expect(yield* Effect.promise(() => fs.readdir(path.join(server.root, "tmp")))).toEqual([])
    using database = new Database(path.join(server.root, "normal.sqlite"), { readonly: true })
    expect(database.query("SELECT id FROM session_v2").all()).toEqual([{ id: normal.id }])
    expect(database.query("SELECT count(*) AS count FROM session_inbox").get()).toEqual({ count: 0 })
    expect(database.query("SELECT count(*) AS count FROM session_message").get()).toEqual({ count: 0 })
  }),
)

it.live("requires parent authorization for management and every temporary namespace path", () =>
  Effect.gen(function* () {
    const server = yield* setup()
    const lease = yield* server.create()
    for (const [url, method] of [
      ["/api/temporary", "POST"],
      [`/api/temporary/${lease.id}/heartbeat`, "POST"],
      [`/api/temporary/${lease.id}`, "DELETE"],
      [lease.basePath, "GET"],
      [`${lease.basePath}/api/info`, "GET"],
      [`${lease.basePath}/api/session`, "POST"],
      [`${lease.basePath}/api/credential?ticket=unrelated`, "GET"],
      [`${lease.basePath}/api/experimental/persistent-pty/pty_test/connect`, "GET"],
      [`${lease.basePath}/api/experimental/persistent-pty/pty_test/connect?ticket=unrelated`, "POST"],
    ])
      yield* server.request(url, { method }, 401, false)
    yield* server.request(
      `${lease.basePath}/api/experimental/persistent-pty/pty_test/connect?ticket=unrelated`,
      {},
      403,
      false,
    )
    yield* server.request(
      `${lease.basePath}/api/info`,
      {
        headers: { authorization: `Basic ${btoa("opencode:wrong-password")}` },
      },
      401,
    )
    yield* server.request(
      `${lease.basePath}/api/info`,
      {
        headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
      },
      403,
    )
    yield* server.request(`${lease.basePath}/api/info`)
  }),
)

it.live("reads parent database credentials without permitting account or global config writes", () =>
  Effect.gen(function* () {
    const server = yield* setup()
    const config = JSON.stringify({
      providers: {
        temporary_fixture: {
          name: "Parent provider fixture",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: "http://127.0.0.1:1" },
          models: { fixture: {} },
        },
      },
    })
    const configPath = path.join(server.root, "config", "opencode.json")
    yield* Effect.promise(() => fs.writeFile(configPath, config, { flag: "wx" }))
    const credential = Schema.decodeUnknownSync(Schema.Struct({ data: Credential.Entry }))(
      yield* server.json("/api/credential", {
        method: "POST",
        body: JSON.stringify({ integrationID: "openai", value: { type: "key", key: "fixture-only" } }),
      }),
    ).data
    const lease = yield* server.create()
    expect(yield* server.json(`${lease.basePath}/api/credential`)).toEqual({ data: [credential] })
    const query = `?location[directory]=${encodeURIComponent(server.root)}`
    for (const basePath of ["", lease.basePath]) {
      yield* server.waitForCatalog(basePath, "integration", "openai")
      yield* server.waitForCatalog(basePath, "provider", "temporary_fixture")
      expect(yield* server.json(`${basePath}/api/integration${query}`)).toMatchObject({
        data: expect.arrayContaining([
          expect.objectContaining({
            id: "openai",
            connections: expect.arrayContaining([expect.objectContaining({ type: "credential", id: credential.id })]),
          }),
        ]),
      })
    }
    const normalProvider = yield* server.json(`/api/provider/temporary_fixture${query}`)
    expect(normalProvider).toMatchObject({ data: { name: "Parent provider fixture" } })
    expect(yield* server.json(`${lease.basePath}/api/provider/temporary_fixture${query}`)).toEqual(normalProvider)
    for (const [url, method] of [
      [`${lease.basePath}/api/credential`, "POST"],
      [`${lease.basePath}/api/credential/${credential.id}`, "DELETE"],
      [`${lease.basePath}/api/experimental/config`, "PATCH"],
      [`${lease.basePath}/api/integration/openai/connect/key`, "POST"],
    ])
      yield* server.request(url, { method, body: "{}" }, 403)
    yield* server.request(`/api/temporary/${lease.id}`, { method: "DELETE" }, 204)
    expect(yield* server.json("/api/credential")).toEqual({ data: [credential] })
    expect(yield* Effect.promise(() => fs.readFile(configPath, "utf8"))).toBe(config)
  }),
)

it.live("rejects account and config mutations through normalized HTTP paths", () =>
  Effect.gen(function* () {
    const server = yield* setup(true)
    const configPath = path.join(server.root, "config", "opencode.json")
    const config = JSON.stringify({ shell: process.execPath })
    yield* Effect.promise(() => fs.writeFile(configPath, config, { flag: "wx" }))
    const credential = Schema.decodeUnknownSync(Schema.Struct({ data: Credential.Entry }))(
      yield* server.json("/api/credential", {
        method: "POST",
        body: JSON.stringify({ integrationID: "openai", value: { type: "key", key: "fixture-only" } }),
      }),
    ).data
    const lease = yield* server.create()
    const query = `?location[directory]=${encodeURIComponent(server.root)}`
    for (const pathname of [
      "/api/EXPERIMENTAL/config",
      "/api/%65xperimental/config",
      "/api//experimental/config",
      "/api/experimental/config;ignored=1",
    ])
      yield* server.request(
        `${lease.basePath}${pathname}${query}`,
        { method: "PATCH", body: JSON.stringify({ shell: "temporary-forbidden-shell" }) },
        403,
      )
    for (const mutation of [
      { path: "/api/CREDENTIAL", method: "POST", payload: { integrationID: "openai", value: credential.value } },
      { path: `/api/%63redential/${credential.id}`, method: "PATCH", payload: { label: "forbidden" } },
      { path: `/api//credential/${credential.id}`, method: "DELETE", payload: {} },
      { path: `/api/credential/${credential.id}/activate;ignored=1`, method: "POST", payload: {} },
      { path: "/api/%69ntegration/openai/connect/key", method: "POST", payload: { key: "fixture-forbidden" } },
      {
        path: "/api/EXPERIMENTAL/integration/wellknown",
        method: "POST",
        payload: { url: "http://127.0.0.1:1" },
      },
      { path: "/api/PLUGIN/update", method: "POST", payload: { targets: [] } },
    ])
      yield* server.request(
        `${lease.basePath}${mutation.path}${query}`,
        { method: mutation.method, body: JSON.stringify(mutation.payload) },
        403,
      )
    expect(yield* server.json(`${lease.basePath}/api/CREDENTIAL`)).toEqual({ data: [credential] })
    expect(yield* server.json("/api/credential")).toEqual({ data: [credential] })
    expect(yield* Effect.promise(() => fs.readFile(configPath, "utf8"))).toBe(config)
    yield* server.request(
      `/api/experimental/config${query}`,
      { method: "PATCH", body: JSON.stringify({ shell: "normal-shell" }) },
      204,
    )
    expect(yield* Effect.promise(() => fs.readFile(configPath, "utf8"))).toContain("normal-shell")
  }),
)

it.live("admits API-key and external credentials with unused OAuth before and after lease creation", () =>
  Effect.gen(function* () {
    const server = yield* setup(true)
    const create = (input: Credential.CreateInput) =>
      server
        .json("/api/credential", { method: "POST", body: JSON.stringify(input) })
        .pipe(Effect.map(Schema.decodeUnknownSync(Schema.Struct({ data: Credential.Entry }))))
    const key = (yield* create({
      integrationID: Integration.ID.make("openai"),
      value: { type: "key", key: "fixture-api-key" },
    })).data
    const external = (yield* create({
      integrationID: Integration.ID.make("temporary-external-fixture"),
      value: { type: "external", methodID: Integration.MethodID.make("fixture-external") },
    })).data
    yield* create({
      integrationID: Integration.ID.make("temporary-unused-oauth"),
      value: {
        type: "oauth",
        methodID: Integration.MethodID.make("fixture-oauth"),
        access: "fixture-access",
        refresh: "fixture-refresh",
        expires: 1,
      },
    })
    const lease = yield* server.create()
    const query = `?location[directory]=${encodeURIComponent(server.root)}`
    yield* server.waitForCatalog(lease.basePath, "integration", key.integrationID)
    for (const late of [false, true]) {
      if (late)
        yield* create({
          integrationID: key.integrationID,
          value: {
            type: "oauth",
            methodID: Integration.MethodID.make("fixture-oauth"),
            access: "fixture-late-access",
            refresh: "fixture-late-refresh",
            expires: 1,
          },
        })
      expect(yield* server.json(`${lease.basePath}/api/credential`)).toEqual({ data: [key, external] })
      expect(yield* server.json(`${lease.basePath}/api/integration${query}`)).toMatchObject({
        data: expect.arrayContaining([expect.objectContaining({ id: key.integrationID })]),
      })
      expect(yield* server.json(`${lease.basePath}/api/integration/openai${query}`)).toMatchObject({
        data: { connections: [{ id: key.id, method: "key" }] },
      })
      yield* server.session(lease.basePath, late ? "key after OAuth addition" : "key with unused OAuth")
    }
    yield* server.request(`/api/temporary/${lease.id}`, { method: "DELETE" }, 204)
    expect(yield* server.json("/api/credential")).toMatchObject({
      data: expect.arrayContaining([expect.objectContaining({ id: key.id }), external]),
    })
  }),
)

it.live("preserves rotating OAuth credentials for normal refresh after a lease closes", () =>
  Effect.gen(function* () {
    const integrationID = Integration.ID.make("temporary-rotation-fixture")
    const methodID = Integration.MethodID.make("fixture-oauth")
    const spent = new Set<string>()
    const oauthIDs: Credential.ID[] = []
    const resolved: (Credential.Value | undefined)[] = []
    const server = yield* setup(true, [
      Integration.node.replace(
        Integration.node.mapLayer((layer) =>
          Layer.flatMap(layer, (context) =>
            Layer.effect(
              Integration.Service,
              Effect.gen(function* () {
                const integration = Context.get(context, Integration.Service)
                yield* integration.transform((editor) => {
                  editor.update(integrationID, (entry) => {
                    entry.name = "Rotating token fixture"
                  })
                  editor.method.update({
                    integrationID,
                    method: { type: "oauth", id: methodID, label: "Fixture OAuth" },
                    authorize: () => Effect.die(new Error("Interactive authorization is not used by this fixture")),
                    refresh: (value) =>
                      Effect.try(() => {
                        if (spent.has(value.refresh)) throw new Error("Fixture refresh token was already consumed")
                        spent.add(value.refresh)
                        return Credential.OAuth.make({
                          ...value,
                          access: "fixture-rotated-access",
                          refresh: "fixture-rotated-refresh",
                          expires: Date.now() + 3_600_000,
                        })
                      }),
                  })
                })
                return Integration.Service.of({
                  ...integration,
                  list: () =>
                    Effect.gen(function* () {
                      // Provider catalog reconciliation also lists integrations. Exercise refresh only for the
                      // explicit HTTP reads below, so normal-server background reads cannot consume the fixture.
                      const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest)
                      if (
                        Option.isNone(request) ||
                        new URL(request.value.url, "http://opencode.local").pathname !== "/api/integration"
                      )
                        return yield* integration.list()
                      const connection = yield* integration.connection.active(integrationID)
                      if (connection) yield* integration.connection.resolve(connection).pipe(Effect.orDie)
                      for (const id of oauthIDs)
                        resolved.push(
                          yield* integration.connection
                            .resolve({ type: "credential", id, label: "Fixture OAuth", method: "oauth" })
                            .pipe(Effect.orDie),
                        )
                      return yield* integration.list()
                    }),
                })
              }),
            ),
          ),
        ),
      ),
    ])
    const lease = yield* server.create()
    const credential = Schema.decodeUnknownSync(Schema.Struct({ data: Credential.Entry }))(
      yield* server.json("/api/credential", {
        method: "POST",
        body: JSON.stringify({
          integrationID,
          value: { type: "oauth", methodID, access: "fixture-access", refresh: "fixture-refresh", expires: 1 },
        }),
      }),
    ).data
    oauthIDs.push(credential.id)
    const query = `?location[directory]=${encodeURIComponent(server.root)}`
    expect(yield* server.json(`${lease.basePath}/api/integration${query}`)).toMatchObject({
      data: expect.arrayContaining([expect.objectContaining({ id: integrationID, connections: [] })]),
    })
    expect(resolved).toEqual([undefined])
    expect(spent.size).toBe(0)
    expect(yield* server.json(`${lease.basePath}/api/credential`)).toEqual({ data: [] })
    expect(yield* server.json("/api/credential")).toEqual({ data: [credential] })
    const another = yield* server.create()
    yield* server.request(`/api/temporary/${another.id}`, { method: "DELETE" }, 204)
    yield* server.request(`/api/temporary/${lease.id}`, { method: "DELETE" }, 204)
    yield* server.request(`/api/integration${query}`)
    yield* server.request(`/api/integration${query}`)
    expect(spent.size).toBe(1)
    expect(yield* server.json("/api/credential")).toMatchObject({
      data: [{ value: { refresh: "fixture-rotated-refresh" } }],
    })
  }),
)

it.live("cancels a running shell and deletes its private output when the lease closes", () =>
  Effect.gen(function* () {
    const server = yield* setup()
    const lease = yield* server.create()
    const query = `?location[directory]=${encodeURIComponent(server.root)}`
    const command =
      process.platform === "win32"
        ? `"${process.execPath}" -e "process.stdout.write('temporary-tool-output'); setInterval(() => {}, 1000)"`
        : `exec '${process.execPath.replaceAll("'", "'\\''")}' -e 'process.stdout.write("temporary-tool-output"); setInterval(() => {}, 1000)'`
    const shell = Schema.decodeUnknownSync(Schema.Struct({ data: Shell.Info }))(
      yield* server.json(`${lease.basePath}/api/shell${query}`, {
        method: "POST",
        body: JSON.stringify({ command, cwd: server.root }),
      }),
    ).data
    expect(shell.status).toBe("running")
    expect(shell.file.startsWith(path.join(server.root, "tmp", "temporary-"))).toBe(true)
    const pid = shell.pid
    if (!pid) throw new Error("Expected a running shell PID")
    yield* Effect.promise(() => fs.readFile(shell.file, "utf8")).pipe(
      Effect.filterOrFail((output) => output.includes("temporary-tool-output")),
      Effect.retry(Schedule.spaced("10 millis")),
      Effect.timeout("2 seconds"),
    )
    expect(yield* server.json(`/api/shell${query}`)).toMatchObject({ data: [] })
    yield* server.request(`/api/temporary/${lease.id}`, { method: "DELETE" }, 204)
    expect(
      yield* Effect.promise(() =>
        fs.access(shell.file).then(
          () => true,
          () => false,
        ),
      ),
    ).toBe(false)
    yield* Effect.sync(() => {
      try {
        process.kill(pid, 0)
        return false
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return true
        throw error
      }
    }).pipe(
      Effect.filterOrFail((stopped) => stopped),
      Effect.retry(Schedule.spaced("10 millis")),
      Effect.timeout("2 seconds"),
    )
  }),
)

it.live("closes an existing temporary event stream when its lease is closed", () =>
  Effect.gen(function* () {
    const server = yield* setup()
    const lease = yield* server.create()
    const response = yield* server.request(`${lease.basePath}/api/event`)
    if (!response.body) throw new Error("Expected an event stream")
    const reader = response.body.getReader()
    yield* Effect.addFinalizer(() => Effect.promise(() => reader.cancel()).pipe(Effect.ignore))
    const connected = yield* Effect.promise(() => reader.read())
    expect(new TextDecoder().decode(connected.value)).toContain("server.connected")
    yield* server.request(`/api/temporary/${lease.id}`, { method: "DELETE" }, 204)
    yield* Effect.promise(async () => {
      while (!(await reader.read()).done) {
        /* Drain already-buffered frames before observing EOF. */
      }
    }).pipe(Effect.timeout("1 second"))
  }),
)

it.effect("heartbeats extend the lease and an orphan expires without affecting the normal backend", () =>
  Effect.gen(function* () {
    const server = yield* setup()
    const lease = yield* server.create()
    yield* TestClock.adjust("29 minutes")
    const renewed = Schema.decodeUnknownSync(Temporary.Lease)(
      yield* server.json(`/api/temporary/${lease.id}/heartbeat`, { method: "POST" }),
    )
    expect(renewed.expiresAt).toBe(lease.expiresAt + 29 * 60_000)
    yield* TestClock.adjust("29 minutes")
    yield* server.request(`${lease.basePath}/api/info`)
    yield* TestClock.adjust("2 minutes")
    yield* server.request(`${lease.basePath}/api/info`, {}, 404)
    yield* server.request(`/api/temporary/${lease.id}/heartbeat`, { method: "POST" }, 404)
    yield* server.request("/api/info")
    // Admission is revoked immediately; the sweeper's filesystem cleanup completes asynchronously.
    yield* TestClock.withLive(
      Effect.promise(() => fs.readdir(path.join(server.root, "tmp"))).pipe(
        Effect.filterOrFail((entries) => entries.length === 0),
        Effect.retry(Schedule.spaced("10 millis")),
        Effect.timeout("2 seconds"),
      ),
    )
  }),
)

it.live(
  "preserves ticketed WebSocket upgrades and terminates only the closed lease's terminals",
  () =>
    Effect.gen(function* () {
      const server = yield* setup(true)
      const lease = yield* server.create()
      const other = yield* server.create()
      const normal = yield* server.session("", "normal terminal")
      const ephemeral = yield* server.session(lease.basePath, "temporary terminal")
      const terminal = (basePath: string, sessionID: string) =>
        server
          .json(`${basePath}/api/experimental/session/${sessionID}/terminal`, {
            method: "POST",
            body: JSON.stringify({
              command: process.execPath,
              args: ["-e", "process.stdout.write('temporary-pty-ready\\n'); setInterval(() => {}, 1000)"],
              cwd: server.root,
              title: "temporary fixture",
              env: {},
            }),
          })
          .pipe(
            Effect.map(Schema.decodeUnknownSync(Schema.Struct({ data: PersistentPty.Info }))),
            Effect.map((result) => result.data),
          )
      const retained = yield* terminal("", normal.id)
      yield* Effect.addFinalizer(() =>
        server.request("/api/experimental/persistent-pty/shutdown", { method: "POST" }, 204).pipe(Effect.asVoid),
      )
      const removed = yield* terminal(lease.basePath, ephemeral.id)
      const token = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ ticket: Schema.String }) }))(
        yield* server.json(`${lease.basePath}/api/experimental/persistent-pty/${removed.id}/connect-token`, {
          method: "POST",
          headers: { "x-opencode-ticket": "1" },
        }),
      ).data.ticket
      // The other lease must not consume this lease's ticket, even with the same requested PTY ID.
      yield* server.request(
        `${other.basePath}/api/experimental/persistent-pty/${removed.id}/connect?ticket=${token}`,
        {},
        403,
        false,
      )
      const url = new URL(
        `${lease.basePath}/api/experimental/persistent-pty/${removed.id}/connect?ticket=${token}`,
        server.base,
      )
      url.protocol = "ws:"
      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => new WebSocket(url)),
        (socket) => Effect.sync(() => socket.close()),
      )
      const ended = new Promise<void>((resolve) => socket.addEventListener("close", () => resolve(), { once: true }))
      const received = yield* Effect.promise(
        () =>
          new Promise<string>((resolve, reject) => {
            const decoder = new TextDecoder()
            const chunks: string[] = []
            socket.binaryType = "arraybuffer"
            socket.addEventListener("message", (event) => {
              chunks.push(typeof event.data === "string" ? event.data : decoder.decode(event.data))
              if (chunks.join("").includes("temporary-pty-ready")) resolve(chunks.join(""))
            })
            socket.addEventListener("error", () => reject(new Error("Temporary WebSocket failed")), { once: true })
          }),
      ).pipe(Effect.timeout("5 seconds"))
      expect(received).toContain("temporary-pty-ready")
      yield* server.request(`/api/temporary/${lease.id}`, { method: "DELETE" }, 204)
      yield* Effect.promise(() => ended).pipe(Effect.timeout("2 seconds"))
      yield* Effect.sync(() => {
        try {
          process.kill(removed.pid, 0)
          return false
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") return true
          throw error
        }
      }).pipe(
        Effect.filterOrFail((stopped) => stopped),
        Effect.retry(Schedule.spaced("10 millis")),
        Effect.timeout("2 seconds"),
      )
      expect(() => process.kill(retained.pid, 0)).not.toThrow()
      yield* server.request(
        `${lease.basePath}/api/experimental/persistent-pty/${removed.id}/connect?ticket=${token}`,
        {},
        404,
        false,
      )
      yield* server.request("/api/info")
    }),
  // Starts two real PTY daemons and exercises a native WebSocket upgrade and orderly shutdown.
  { timeout: 15_000 },
)
