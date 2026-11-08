import type { PersistentPtyInfo, ShellInfo } from "@opencode/client/promise"
import { expect, type Page, type WebSocketRoute } from "@playwright/test"
import { sessionHref } from "./app"
import { mockWorkspace, type WorkspaceInput } from "./workspace"
import { expectSessionTitle } from "./waits"
import { Schema } from "effect"
import { MockShellNotFound } from "./mock-api"
import type { MockPersistentPtyMessage } from "./persistent-pty"

/** Isolated process fixtures while the shared server's persistent-terminal support is integrated. */
export async function openActivity(
  page: Page,
  input: WorkspaceInput & { terminals?: PersistentPtyInfo[]; shellInfos?: ShellInfo[] },
) {
  const requests: { method: string; path: string }[] = []
  const sockets: { url: URL; frames: Uint8Array[]; socket: WebSocketRoute; closed: boolean }[] = []
  const workspace = await mockWorkspace(page, input)

  page.on("request", (request) => {
    const url = new URL(request.url())

    if (url.pathname.startsWith("/api/")) requests.push({ method: request.method(), path: url.pathname })
  })
  await page.route(/\/api\/experimental\/session\/[^/]+\/terminal(?:\?.*)?$/, (route) => {
    const id = new URL(route.request().url()).pathname.split("/")[4]

    return route.fulfill({ json: { data: (input.terminals ?? []).filter((terminal) => terminal.sessionID === id) } })
  })
  await page.route(/\/api\/experimental\/persistent-pty\/[^/]+\/(?:snapshot|connect-token)(?:\?.*)?$/, (route) => {
    const path = new URL(route.request().url()).pathname
    const info = input.terminals?.find((terminal) => terminal.id === path.split("/")[4])

    if (!info) return route.fulfill({ status: 404, json: { message: "Terminal not found" } })

    if (path.endsWith("connect-token"))
      return route.fulfill({ json: { data: { ticket: "fixture-ticket", expires_in: 60 } } })

    return route.fulfill({
      json: {
        data: {
          info,
          checkpoint: Buffer.from("fixture terminal\r\n").toString("base64"),
          text: "fixture terminal",
          cursor: { x: 0, y: 1 },
        },
      },
    })
  })
  await page.route(/\/api\/shell\/[^/?]+(?:\?.*)?$/, (route) => {
    if (route.request().method() !== "GET") return route.fallback()

    const id = new URL(route.request().url()).pathname.split("/")[3]
    const info = input.shellInfos?.find((shell) => shell.id === id)

    return info
      ? route.fulfill({ json: { location: { directory: workspace.directory }, data: info } })
      : route.fulfill({
          status: 404,
          json: Schema.encodeSync(MockShellNotFound)(new MockShellNotFound({ id, message: "Shell not found" })),
        })
  })
  await page.routeWebSocket(/\/api\/experimental\/persistent-pty\/[^/]+\/connect(?:\?.*)?$/, (socket) => {
    const url = new URL(socket.url())
    const info = input.terminals?.find((terminal) => terminal.id === url.pathname.split("/")[4])

    if (!info) return void socket.close({ code: 4404 })

    const attachmentID = url.searchParams.get("attachment_id")

    if (!attachmentID) throw new Error("The terminal must identify its attachment")
    const cursor = Number(url.searchParams.get("cursor") ?? "0")
    const send = (message: MockPersistentPtyMessage) => socket.send(JSON.stringify(message))
    const frames: Uint8Array[] = []
    const entry = { url, frames, socket, closed: false }

    sockets.push(entry)
    socket.onMessage((message) => {
      const frame = new Uint8Array(Buffer.isBuffer(message) ? message : Buffer.from(message))

      entry.frames.push(frame)

      if (frame[0] === 0) send({ type: "controller_changed", attachmentID, generation: 1 })
    })
    socket.onClose(() => {
      entry.closed = true
    })
    send({
      type: "attached",
      attachmentID,
      role: "observer",
      inputProtocol: 1,
      info,
      generation: 0,
      replay: { requestedOffset: cursor, availableOffset: cursor, endOffset: info.output.tail, truncated: false },
    })
    send({ type: "replay_complete", endOffset: info.output.tail })
  })
  const session = workspace.sessions[0]

  await page.goto(sessionHref(session.id))
  await expectSessionTitle(page, session.title)
  // A pending descendant request replaces the composer; the side-panel tabs remain available.
  const toggle = page.getByRole("button", { name: "Toggle review", exact: true })

  await expect(toggle).toBeVisible()

  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click()
  const tab = page.getByRole("tab", { name: "Activity", exact: true })

  await expect(tab).toBeVisible()
  expect(requests.filter((request) => request.path.endsWith("/terminal"))).toEqual([])
  await tab.click()
  const panel = page.getByRole("region", { name: "Activity", exact: true })

  await expect(panel.getByRole("button", { name: new RegExp(`^${session.title} Agent`) })).toBeVisible()

  return { ...workspace, panel, requests, sockets }
}
