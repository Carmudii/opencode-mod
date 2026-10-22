import { afterEach, expect, test } from "bun:test"
import { createRequire } from "node:module"
import { createComponent, createRoot, type JSX } from "solid-js"
import type { Platform } from "@/runtime/platform/platform"

// Bun does not compile Solid JSX; exercise the real context providers with Vite's presets.
const require = createRequire(import.meta.url)

const solid = createRequire(require.resolve("vite-plugin-solid"))

const { transformSync } = solid("@babel/core")

Bun.plugin({
  name: "temporary-servers-solid-context",
  setup(build) {
    build.onLoad({ filter: /[\\/]ui[\\/]src[\\/]context[\\/]helper\.tsx$/ }, async (args) => ({
      contents: transformSync(await Bun.file(args.path).text(), {
        filename: args.path,
        presets: [solid.resolve("babel-preset-solid"), solid.resolve("@babel/preset-typescript")],
      }).code,
      loader: "js",
    }))
  },
})

const { PlatformProvider } = await import("@/runtime/platform/platform")

const { ServerConnection, ServersProvider, useServers } = await import("@/runtime/server/registry")

const { GlobalProvider, useGlobal } = await import("@/runtime/server/runtime")

const { useCheckServerHealth } = await import("@/runtime/server/health")

const cleanups: Array<() => void> = []

afterEach(() => cleanups.splice(0).forEach((dispose) => dispose()))

const temporary: ServerConnection.Http = {
  type: "http",
  http: { url: "https://server.example.test/temporary/lease", password: "lease-password" },
}

const regular: ServerConnection.Http = { type: "http", http: { url: "https://server.example.test" } }

async function fixture(input: {
  temporary?: boolean
  canonicalLocalServer?: ServerConnection.Key
  servers?: ServerConnection.Any[]
  stored?: ServerConnection.Http[]
  fetch?: Platform["fetch"]
  children?: () => JSX.Element
}) {
  const memory = new Map([["server", JSON.stringify({ list: input.stored ?? [] })]])

  const platform: Platform = {
    platform: "web",
    temporary: input.temporary,
    fetch: input.fetch,
    openExternal() {},
    restart: async () => {},
    notify: async () => {},
    storage: () => ({
      getItem: (key) => memory.get(key) ?? null,
      setItem: (key, value) => {
        memory.set(key, value)
      },
      removeItem: (key) => {
        memory.delete(key)
      },
    }),
  }

  let servers!: ReturnType<typeof useServers>
  cleanups.push(
    createRoot((dispose) => {
      createComponent(PlatformProvider, {
        value: platform,
        get children() {
          return createComponent(ServersProvider, {
            canonicalLocalServer: input.canonicalLocalServer,
            servers: input.servers,
            get children() {
              servers = useServers()

              return input.children?.() ?? null
            },
          })
        },
      })

      return dispose
    }),
  )
  await servers.hydrated.promise

  return servers
}

test("temporary windows only expose the supplied canonical connection and its credentials", async () => {
  const servers = await fixture({
    temporary: true,
    canonicalLocalServer: ServerConnection.key(temporary),
    servers: [regular, temporary],
    stored: [regular, { ...temporary, http: { ...temporary.http, password: "stored-password" } }],
  })

  expect(servers.list).toEqual([temporary])
  expect(servers.visible).toEqual([temporary])
  expect(servers.canManage).toBe(false)
  expect(servers.scope(ServerConnection.key(temporary))).toBe(ServerConnection.key(temporary))
})

test("temporary connection management cannot add, replace, remove or hide its supplied server", async () => {
  const servers = await fixture({
    temporary: true,
    canonicalLocalServer: ServerConnection.key(temporary),
    servers: [temporary],
  })

  expect(servers.add(regular)).toBeUndefined()
  expect(servers.add({ ...temporary, http: { ...temporary.http, password: "replacement-password" } })).toBeUndefined()
  const key = ServerConnection.key(temporary)
  servers.remove(key)
  servers.setHidden(key, true)
  expect(servers.canRemove(key)).toBe(false)
  expect(servers.isHidden(key)).toBe(false)
  expect(servers.list).toEqual([temporary])
  expect(servers.visible).toEqual([temporary])
})

test("temporary runtime scopes reject unlisted servers before a controller can start", async () => {
  const servers = await fixture({
    temporary: true,
    canonicalLocalServer: ServerConnection.key(temporary),
    servers: [temporary],
  })

  // GlobalProvider.ensureServerCtx obtains the scope before constructing the SDK, including its input fallback.
  for (const url of [regular.http.url, "https://other.example.test", `${temporary.http.url}/../other`]) {
    const key = ServerConnection.Key.make(url)
    expect(() => servers.scope(key)).toThrow()
    expect(() => servers.projects.forServer(key)).toThrow()
  }
})

test("the runtime's unlisted connection fallback rejects regular servers in a temporary window", async () => {
  let global!: ReturnType<typeof useGlobal>
  await fixture({
    temporary: true,
    canonicalLocalServer: ServerConnection.key(temporary),
    children: () =>
      createComponent(GlobalProvider, {
        get children() {
          global = useGlobal()

          return null
        },
      }),
  })

  expect(global.serverCtx(ServerConnection.key(regular))).toBeUndefined()
  expect(() => global.ensureServerCtx(regular)).toThrow("Server is not available in this temporary window")
  expect(global.servers.list()).toEqual([])
})

test.each([
  { canonicalLocalServer: undefined, servers: [temporary] },
  { canonicalLocalServer: ServerConnection.key(temporary), servers: [regular] },
  { canonicalLocalServer: ServerConnection.key(temporary), servers: [] },
])("temporary windows fail closed without a supplied canonical server: %j", async (input) => {
  const servers = await fixture({ ...input, temporary: true, stored: [regular, temporary] })
  expect(servers.list).toEqual([])
  expect(servers.visible).toEqual([])
  expect(servers.add(regular)).toBeUndefined()
  expect(() => servers.scope(ServerConnection.key(temporary))).toThrow()
})

test("normal windows retain stored credentials and can manage other servers", async () => {
  const saved = { ...temporary, http: { ...temporary.http, password: "stored-password" } }

  const servers = await fixture({
    canonicalLocalServer: ServerConnection.key(temporary),
    servers: [temporary],
    stored: [saved],
  })

  expect(servers.canManage).toBe(true)
  expect(servers.list).toEqual([saved])
  expect(servers.add(regular)?.http).toEqual(regular.http)
  const key = ServerConnection.key(regular)
  expect(servers.canRemove(key)).toBe(true)
  expect(servers.scope(key)).toBe(key)
  servers.setHidden(key, true)
  expect(servers.visible).toEqual([saved])
  servers.remove(key)
  expect(servers.list).toEqual([saved])
})

test("temporary windows do not mount add, edit or sign-in controls", async () => {
  const { AddServerMenu } = await import("@/servers/registry/add-menu")

  const { DialogServer } = await import("@/servers/connect/dialog")

  const { ConnectServerScreen } = await import("@/servers/connect/screen")

  await fixture({
    temporary: true,
    canonicalLocalServer: ServerConnection.key(temporary),
    servers: [temporary],
    children: () => {
      expect(createComponent(AddServerMenu, { onAddServer() {} })).toBeNull()
      expect(createComponent(DialogServer, { mode: "add" })).toBeNull()
      expect(createComponent(DialogServer, { mode: "edit", server: temporary })).toBeNull()
      expect(createComponent(ConnectServerScreen, { url: regular.http.url })).toBeNull()

      return null
    },
  })
})

test.each([true, false])("health cache ownership follows the private platform (%s)", async (privateMode) => {
  let calls = 0
  let check!: ReturnType<typeof useCheckServerHealth>
  const connection = { url: `https://server.example.test/temporary/health-${privateMode}`, password: "private-key" }

  const fetch = Object.assign(
    async () => {
      calls++

      return Response.json({ version: "2.1.2", pid: 1, urls: [connection.url], paths: { tmp: "/tmp/opencode" } })
    },
    { preconnect() {} },
  )

  await fixture({
    temporary: privateMode,
    fetch,
    children: () => {
      check = useCheckServerHealth()

      return null
    },
  })

  expect(await check(connection)).toMatchObject({ healthy: true })
  expect(await check(connection)).toMatchObject({ healthy: true })
  expect(calls).toBe(privateMode ? 2 : 1)
})

test("a disposed runtime rejects late controller creation", async () => {
  let global!: ReturnType<typeof useGlobal>
  await fixture({
    children: () =>
      createComponent(GlobalProvider, {
        get children() {
          global = useGlobal()

          return null
        },
      }),
  })
  cleanups.pop()!()
  expect(() => global.ensureServerCtx(regular)).toThrow("Server runtime is closed")
})
