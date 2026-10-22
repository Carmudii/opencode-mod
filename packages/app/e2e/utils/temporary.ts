import type { FrameLocator, Page, Route } from "@playwright/test"
import { base64Encode } from "@opencode/util/encode"
import { project, provider, SERVER } from "./app"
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
  input: { existing?: boolean; beforeCreate?: () => Promise<void>; beforeClose?: () => Promise<void> } = {},
) {
  const open = input.existing ? openSession : openDraft

  const workspace = await open(page, {
    name: "NormalHistory",
    sessions: [{ id: "ses_normalhistory", title: "NormalHistory" }],
  })

  const id = "d8f35191-6f9c-41c1-b559-432629b94456"
  const basePath = `/temporary/${id}`
  const operations: string[] = []
  const uploads: string[] = []
  const prompts: { sessionID: string; body: unknown }[] = []
  const popups: Page[] = []
  const navigations: string[] = []

  page.on("popup", (popup) => popups.push(popup))
  page.on("framenavigated", (frame) => navigations.push(frame.url()))

  const transport = createMockServerHandler({
    directory: workspace.directory,
    project: project({ id: workspace.projectID, directory: workspace.directory, name: "NormalHistory" }),
    sessions: [],
    createdSessionTitle: "TemporaryHistory",
    provider: provider(),
    pageMessages: () => ({ items: [] }),
    onFileWrite: (input) => uploads.push(input.body),
    onPrompt: (input) => prompts.push(input),
  })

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
    url.pathname = url.pathname.slice(basePath.length)
    const body = request.postDataBuffer()

    const response = await transport.handler(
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
    id,
    serverKey: base64Encode(`${SERVER}${basePath}`),
    operations,
    uploads,
    prompts,
    popups,
    navigations,
    dispose: transport.dispose,
  }
}
