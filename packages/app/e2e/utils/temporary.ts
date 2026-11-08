import type { FrameLocator, Page, Route } from "@playwright/test"
import { base64Encode } from "@opencode/util/encode"
import { project, provider, SERVER, type SeedInput } from "./app"
import { createMockServerHandler } from "./mock-server"
import { openDraft, openSession } from "./workspace"

export async function persistedBrowserData(page: Page | FrameLocator) {
  return page.locator("body").evaluate(async () => {
    const values: unknown[] = [
      Object.fromEntries(Object.entries(localStorage)),
      Object.fromEntries(Object.entries(sessionStorage)),
      document.cookie,
      history.state,
    ]

    for (const info of await indexedDB.databases()) {
      if (!info.name) continue

      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(info.name!)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })

      try {
        for (const name of database.objectStoreNames) {
          values.push(info.name, name)
          values.push(
            await new Promise<IDBValidKey[]>((resolve, reject) => {
              const request = database.transaction(name).objectStore(name).getAllKeys()
              request.onsuccess = () => resolve(request.result)
              request.onerror = () => reject(request.error)
            }),
            await new Promise<unknown[]>((resolve, reject) => {
              const request = database.transaction(name).objectStore(name).getAll()
              request.onsuccess = () => resolve(request.result)
              request.onerror = () => reject(request.error)
            }),
          )
        }
      } finally {
        database.close()
      }
    }

    return JSON.stringify(values)
  })
}

export async function temporaryWorkspace(
  page: Page,
  input: {
    existing?: boolean
    beforeCreate?: () => Promise<void>
    beforeClose?: () => Promise<void>
    failRequest?: string
    provider?: ReturnType<typeof provider>
    projects?: { name: string; sessions: string[] }[]
    seed?: SeedInput
    worktree?: { directory: string; branch: string }
  } = {},
) {
  const open = input.existing ? openSession : openDraft
  const projects = ["NormalHistory", ...(input.projects ?? []).map((item) => item.name)].map((name) =>
    project({
      id: `proj_${name.toLowerCase()}`,
      directory: `C:/OpenCode/${name}`,
      name,
      sandboxes: name === "NormalHistory" && input.worktree ? [input.worktree.directory] : [],
    }),
  )

  const workspace = await open(page, {
    name: "NormalHistory",
    findFiles: () => [],
    provider: input.provider ?? provider(),
    seed: {
      usedProjects: { local: projects.map((item) => item.id) },
      ...input.seed,
    },
    project: { sandboxes: input.worktree ? [input.worktree.directory] : [] },
    projects,
    // These extra projects have no worktrees; the single-project default would alias NormalHistory into each one.
    ...(input.projects?.length ? { worktrees: [] } : {}),
    sessions: [
      { id: "ses_normalhistory", title: "NormalHistory" },
      ...(input.projects ?? []).flatMap((item) =>
        item.sessions.map((title, index) => ({
          id: `ses_${item.name.toLowerCase()}_${index + 1}`,
          title,
          directory: `C:/OpenCode/${item.name}`,
          projectID: `proj_${item.name.toLowerCase()}`,
        })),
      ),
    ],
  })

  const id = "d8f35191-6f9c-41c1-b559-432629b94456"
  const basePath = `/temporary/${id}`
  const operations: string[] = []
  const uploads: string[] = []
  const prompts: { sessionID: string; body: unknown }[] = []
  const popups: Page[] = []
  const navigations: string[] = []
  const documents: string[] = []
  const regularWrites: string[] = []

  page.on("popup", (popup) => popups.push(popup))
  page.on("framenavigated", (frame) => navigations.push(frame.url()))
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents.push(request.url())
    const path = new URL(request.url()).pathname
    if (/^\/api\/session(?:\/|$)/.test(path) && !["GET", "OPTIONS"].includes(request.method()))
      regularWrites.push(`${request.method()} ${path} ${request.postData() ?? ""}`)
  })

  const transport = createMockServerHandler({
    directory: workspace.directory,
    project: project({
      id: workspace.projectID,
      directory: workspace.directory,
      name: "NormalHistory",
      sandboxes: input.worktree ? [input.worktree.directory] : [],
    }),
    sessions: [],
    createdSessionTitle: "TemporaryHistory",
    findFiles: () => [],
    provider: input.provider ?? provider(),
    pageMessages: () => ({ items: [] }),
    onFileWrite: (input) => uploads.push(input.body),
    onPrompt: (input) => prompts.push(input),
  })
  // The shared mock's VCS response uses its configured directory. Give an existing
  // worktree its own read-only handler so its branch is cached under the right location.
  const worktree = input.worktree
    ? createMockServerHandler({
        directory: input.worktree.directory,
        project: project({ id: workspace.projectID, directory: workspace.directory, name: "NormalHistory" }),
        provider: input.provider ?? provider(),
        sessions: [],
        pageMessages: () => ({ items: [] }),
        vcs: { current: input.worktree.branch, default: "main" },
      })
    : undefined

  const context = page.context()

  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "*",
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  }

  const lease = {
    id,
    basePath,
    expiresAt: Date.now() + 1_800_000,
    heartbeatIntervalMs: 30_000,
    idleTimeoutMs: 1_800_000,
    capabilities: { history: "memory", artifacts: "temporary-disk", providerPrivacy: false },
  }

  const management = async (route: Route) => {
    const request = route.request()

    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors })
    operations.push(`${request.method()} ${new URL(request.url()).pathname}`)

    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/temporary")
      await input.beforeCreate?.()

    if (request.method() === "DELETE") await input.beforeClose?.()
    await route.fulfill({ headers: cors, ...(request.method() === "DELETE" ? { status: 204 } : { json: lease }) })
  }

  const upload = async (route: Route) => {
    if (new URL(route.request().url()).pathname !== "/api/experimental/fs/write") return route.fallback()

    await route.fulfill({ status: 500, headers: cors, json: { message: "Temporary upload escaped its namespace" } })
  }

  const api = async (route: Route) => {
    const request = route.request()

    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors })
    const url = new URL(request.url())
    const selected =
      url.pathname.endsWith("/api/vcs") && url.searchParams.get("location[directory]") === input.worktree?.directory
    if (url.pathname.startsWith(basePath)) url.pathname = url.pathname.slice(basePath.length)
    else if (!selected) return route.fallback()
    if (url.pathname === input.failRequest)
      return route.fulfill({ status: 503, headers: cors, json: { message: "Startup unavailable" } })
    const body = request.postDataBuffer()

    const response = await (selected && worktree ? worktree : transport).handler(
      new Request(url, {
        method: request.method(),
        headers: request.headers(),
        body: body ? Uint8Array.from(body) : undefined,
      }),
    )

    await route.fulfill({
      status: response.status,
      headers: { ...Object.fromEntries(response.headers), ...cors },
      body: Buffer.from(await response.arrayBuffer()),
    })
  }

  // Page routes run before context routes, including requests from the isolated iframe.
  for (const target of [context, page]) {
    await target.route(/\/api\/temporary(?:\/[^/]+(?:\/heartbeat)?)?(?:\?.*)?$/, management)
    await target.route("**/api/experimental/fs/write**", upload)
    await target.route(`**${basePath}/api/**`, api)
    if (worktree) await target.route(`${SERVER}/api/vcs?*`, api)
  }

  // Install for both new iframe documents and an already-loaded page that remounts the app.
  const events = ({ basePath, server }: { basePath: string; server: string }) => {
    const original = window.fetch.bind(window)

    const fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const url = new URL(request.url)

      if (url.origin !== server || url.pathname !== `${basePath}/api/event`) return original(request)
      const encoder = new TextEncoder()
      let ended = false

      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode('data: {"id":"evt_private_connected","type":"server.connected","data":{}}\n\n'),
              )
              request.signal.addEventListener(
                "abort",
                () => {
                  if (ended) return
                  ended = true
                  controller.close()
                },
                { once: true },
              )
            },
            cancel() {
              ended = true
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
      )
    }

    Object.defineProperty(window, "fetch", { configurable: true, writable: true, value: fetch })
  }

  await context.addInitScript(events, { basePath, server: SERVER })
  await page.evaluate(events, { basePath, server: SERVER })

  return {
    ...workspace,
    projects,
    id,
    serverKey: base64Encode(`${SERVER}${basePath}`),
    operations,
    uploads,
    prompts,
    popups,
    navigations,
    documents,
    regularWrites,
    dispose: async () => {
      await transport.dispose()
      await worktree?.dispose()
    },
  }
}
