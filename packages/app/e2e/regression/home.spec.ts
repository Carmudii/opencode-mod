import type { OpenCodeEvent } from "@opencode/client/promise"
import { expect, test, type Page } from "@playwright/test"
import {
  expectPath,
  holdRoute,
  NO_PROVIDER,
  project,
  REMOTE_SERVER,
  seed,
  SERVER,
  session,
  sessionHref,
  T0,
} from "../utils/app"
import { mockOpenCodeServer, mockServers } from "../utils/mock-server"
import { fixture, mockStressTimeline } from "../utils/session-fixture"
import { mockRemoteServer, mockWorkspace, newSessionLocation, openDraft, openSession } from "../utils/workspace"
import { APP_READY_TIMEOUT, expectAppVisible, expectSessionTitle } from "../utils/waits"
import { MockInternal } from "../utils/mock-api"
import { openChatNavigation } from "../utils/session-navigation"
import { persistedBrowserData } from "../utils/temporary"

test.use({ serviceWorkers: "block" })

const row = (page: Page, title: string) =>
  page.locator('[data-component="home-session-row"]').filter({ hasText: title })

const draftTab = (page: Page, url: string) => {
  const href = new URL(url)

  return page.locator("[data-titlebar-tab]").filter({
    has: page.locator(`[data-titlebar-tab-link][href="${href.pathname}${href.search}"]`),
  })
}

test("Home navigates drafts and history without reloading and preserves the unfinished draft", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })

  const { editor } = await openDraft(page, {
    name: "Home navigation",
    sessions: [{ id: "ses_home_history", title: "Home history" }],
  })

  const documents: string[] = []
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents.push(request.url())
  })

  await openChatNavigation(page)
  await page.getByRole("textbox", { name: /Search sessions/ }).fill("Home history")
  await page.getByRole("option", { name: /Home history/ }).click()
  await expectPath(page, sessionHref("ses_home_history"))
  await expectSessionTitle(page, "Home history")
  await page.locator('[data-slot="titlebar-v2"]').getByRole("button", { name: "New session", exact: true }).click()
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await expect(editor).toBeEditable()
  await editor.fill("keep my normal draft")
  const draft = page.url()
  await openChatNavigation(page)
  await expect(row(page, "Home history")).toBeVisible()
  await page.getByRole("button", { name: "Home", exact: true }).click()
  await expect(page).toHaveURL(draft)
  await expect(editor).toHaveText("keep my normal draft")
  expect(documents).toEqual([])
  await expect.poll(() => persistedBrowserData(page)).toContain("keep my normal draft")
  await page.reload()
  await expect(editor).toBeEditable()
  await expect(editor).toHaveText("keep my normal draft")
})

test("Home New session works before any project is opened", async ({ page }) => {
  await mockWorkspace(page, {
    name: "Fresh client",
    sessions: [],
    seed: { usedProjects: { local: [] }, tabs: [] },
  })
  await page.goto("/")
  await expect(page.locator('[data-slot="home-panel"]')).toBeVisible()
  await expect(page.locator('[data-component="home-project-row"]')).toHaveCount(0)
  await page.locator('[data-slot="titlebar-v2"]').getByRole("button", { name: "New session", exact: true }).click()
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await expect(page.locator('[data-component="composer-editor"]')).toBeEditable()
  await expect(page.locator('[data-action="prompt-project"]').getByText("Fresh client", { exact: true })).toBeVisible()
})

test("native draft tabs keep meaningful text and attachments across navigation and reload", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="

  const { editor } = await openDraft(page, {
    name: "Meaningful drafts",
    onFileWrite: () => undefined,
    fileContent: (path) => (path === "draft-diagram.png" ? { content: image, encoding: "base64" } : undefined),
  })

  const header = page.locator('[data-slot="titlebar-v2"]')
  const newChat = header.getByRole("button", { name: "New session", exact: true })
  await expect(header.getByRole("button", { name: "Drafts and recent chats", exact: true })).toHaveCount(0)
  await expect(header.getByRole("checkbox", { name: "Temporary", exact: true })).toHaveCount(0)

  await editor.fill("keep this meaningful draft")
  const meaningful = page.url()
  await newChat.click()
  await expect(page).not.toHaveURL(meaningful)
  await expect(editor).toBeEmpty()
  await draftTab(page, meaningful).locator("[data-titlebar-tab-link]").click()
  await expect(page).toHaveURL(meaningful)
  await expect(editor).toHaveText("keep this meaningful draft")
  await editor.fill("")

  await page.locator('input[type="file"]').setInputFiles({
    name: "draft-diagram.png",
    mimeType: "image/png",
    buffer: Buffer.from(image, "base64"),
  })
  const attachments = page.locator('[data-component="composer-attachments"]')
  await expect(attachments.getByRole("img", { name: "draft-diagram.png", exact: true })).toHaveJSProperty(
    "naturalWidth",
    1,
  )
  await expect(editor).toBeEmpty()
  await newChat.click()
  await expect(page).not.toHaveURL(meaningful)
  await expect(editor).toBeEmpty()
  await expect.poll(() => persistedBrowserData(page)).toContain("draft-diagram.png")
  await page.reload()
  await expect(editor).toBeEditable()
  await expect(editor).toBeEmpty()
  await draftTab(page, meaningful).locator("[data-titlebar-tab-link]").click()
  await expect(page).toHaveURL(meaningful)
  await expect(editor).toBeEmpty()
  const restored = attachments.getByRole("img", { name: "draft-diagram.png", exact: true })
  await expect(restored).toBeVisible()
  await expect(restored).toHaveJSProperty("naturalWidth", 1)
})

test("closing native draft tabs preserves the active draft and stays closed after reload", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const { editor } = await openDraft(page, { name: "Delete drafts" })

  const header = page.locator('[data-slot="titlebar-v2"]')
  const newChat = header.getByRole("button", { name: "New session", exact: true })

  await editor.fill("discard this inactive draft")
  const first = page.url()
  await newChat.click()
  await expect(page).not.toHaveURL(first)
  await expect(editor).toBeEmpty()
  await editor.fill("discard this second draft")
  const second = page.url()
  await newChat.click()
  await expect(page).not.toHaveURL(second)
  await expect(editor).toBeEmpty()
  await editor.fill("keep this active draft")
  const active = page.url()
  await draftTab(page, first).getByRole("button", { name: "Close tab", exact: true }).click()
  await expect(draftTab(page, first)).toHaveCount(0)
  const removeNext = draftTab(page, second).getByRole("button", { name: "Close tab", exact: true })
  await removeNext.focus()
  await removeNext.press("Enter")
  await expect(draftTab(page, second)).toHaveCount(0)
  await expect(page).toHaveURL(active)
  await expect(editor).toHaveText("keep this active draft")
  await expect.poll(() => persistedBrowserData(page)).toContain("keep this active draft")
  await page.reload()
  await expect(editor).toBeEditable()
  await expect(editor).toHaveText("keep this active draft")
  await expect(draftTab(page, first)).toHaveCount(0)
  await expect(draftTab(page, second)).toHaveCount(0)

  await page.setViewportSize({ width: 390, height: 844 })
  await header.getByRole("button", { name: "Tabs", exact: true }).click()
  const drawer = page.locator('[data-slot="mobile-tabs-drawer"]')
  await expect(drawer).toBeVisible()
  const remove = draftTab(page, active).getByRole("button", { name: "Close tab", exact: true })
  await remove.focus()
  await remove.press("Enter")
  await expect(page).toHaveURL("/")
  await expect(page.locator('[data-slot="home-panel"]')).toBeVisible()
  await page.reload()
  await expect(page.locator('[data-slot="home-panel"]')).toBeVisible()
  await page.locator('[data-slot="home-panel"]').getByRole("button", { name: "New session", exact: true }).click()
  await expect(editor).toBeEditable()
  await expect(editor).toBeEmpty()
  const saved = await persistedBrowserData(page)
  expect(saved).not.toContain("discard this inactive draft")
  expect(saved).not.toContain("discard this second draft")
  expect(saved).not.toContain("keep this active draft")
})

test("Home New session uses the selected project after leaving another project's conversation", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const active = project({ id: "proj_sidebar_active", directory: "C:/OpenCode/Sidebar active" })
  const target = project({ id: "proj_sidebar_target", directory: "C:/OpenCode/Sidebar target" })
  await openSession(page, {
    name: "Sidebar active",
    project: active,
    projects: [active, target],
    sessions: [{ id: "ses_sidebar_active", title: "Active project conversation" }],
    seed: {
      usedProjects: { local: [active.id, target.id] },
    },
  })
  await openChatNavigation(page)

  const targetRow = page
    .locator('[data-component="home-project-row"]')
    .filter({ has: page.getByText("Sidebar target", { exact: true }) })

  await targetRow.click()
  await expect(targetRow).toHaveAttribute("data-selected", "")
  await expect(page).toHaveURL("/")

  await page.locator('[data-slot="titlebar-v2"]').getByRole("button", { name: "New session", exact: true }).click()
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await expect(page.locator('[data-component="composer-editor"]')).toBeEditable()
  await expect(page.locator('[data-action="prompt-project"]')).toContainText("Sidebar target")
  await expect(page.locator('[data-action="composer-exit-shell"]')).toHaveCount(0)
  await expect(
    page.locator('[data-component="composer"]').getByRole("button", { name: "Test", exact: true }),
  ).toBeVisible()
})

async function openHome(page: Page, input: Parameters<typeof mockStressTimeline>[1] = {}) {
  await mockStressTimeline(page, input)
  await seed(page, { usedProjects: { local: [fixture.project.id] } })
  await page.goto("/")
}

test("session menu Delete supports keyboard confirmation and preserves an unfinished draft", async ({ page }) => {
  const removed: string[] = []

  const workspace = await openDraft(page, {
    name: "Inline deletion",
    sessions: [
      { id: "ses_inline_delete", title: "Delete with keyboard" },
      { id: "ses_inline_keep", title: "Keep in history" },
    ],
    onSessionRemove: (id) => void removed.push(id),
  })

  await workspace.editor.fill("Keep this unfinished draft")

  const draft = page.url()
  await openChatNavigation(page)
  const target = row(page, "Delete with keyboard")
  const remove = page.getByRole("menuitem", { name: "Delete…", exact: true })

  await target.focus()
  await target.press("Shift+F10")
  await expect(remove).toBeEnabled()
  await remove.press("Enter")

  const dialog = page.getByRole("dialog", { name: "Delete session", exact: true })

  await expect(dialog).toContainText('Delete session "Delete with keyboard"?')
  await expect(page).toHaveURL("/")
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(target).toBeVisible()
  await expect(target).toBeFocused()
  expect(removed).toEqual([])

  await target.press("Shift+F10")
  await remove.press("Enter")
  await dialog.getByRole("button", { name: "Delete session", exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(target).toHaveCount(0)
  await expect(row(page, "Keep in history")).toBeVisible()
  await expect(page).toHaveURL("/")
  await page.getByRole("button", { name: "Home", exact: true }).click()
  await expect(workspace.editor).toHaveText("Keep this unfinished draft")
  await expect(page).toHaveURL(draft)
  expect(removed).toEqual(["ses_inline_delete"])

  await openChatNavigation(page)
  await row(page, "Keep in history").click()
  await expectPath(page, sessionHref("ses_inline_keep"))
  await expectSessionTitle(page, "Keep in history")
})

test.describe("touch session deletion", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  test("session menu Delete retains a failed active session and closes its tab only after success", async ({
    page,
  }) => {
    const attempts: string[] = []
    await openSession(page, {
      name: "Touch deletion",
      sessions: [
        { id: "ses_touch_keep", title: "Keep another session" },
        { id: "ses_touch_delete", title: "Touch delete target" },
      ],
      sessionID: "ses_touch_delete",
      onSessionRemove: (id) => {
        attempts.push(id)

        return attempts.length === 1
          ? { status: 500, body: new MockInternal({ message: "Deletion unavailable" }) }
          : undefined
      },
    })

    await openChatNavigation(page)
    const target = row(page, "Touch delete target")
    const remove = page.getByRole("menuitem", { name: "Delete…", exact: true })
    const dialog = page.getByRole("dialog", { name: "Delete session", exact: true })
    const tabs = page.locator('[data-slot="mobile-tabs-drawer"]')
    const showTabs = page.locator('[data-slot="titlebar-v2"]').getByRole("button", { name: "Tabs", exact: true })
    const deletedTab = tabs.locator(`[data-titlebar-tab-link][href="${sessionHref("ses_touch_delete")}"]`)
    const keptTab = tabs.locator(`[data-titlebar-tab-link][href="${sessionHref("ses_touch_keep")}"]`)

    await target.press("Shift+F10")
    await expect(remove).toBeInViewport()
    await expect(remove).toBeEnabled()
    await remove.tap()
    await expect(dialog).toContainText('Delete session "Touch delete target"?')
    await expect(page).toHaveURL("/")
    await dialog.getByRole("button", { name: "Delete session", exact: true }).tap()
    await expect(page.getByText("Failed to delete session", { exact: true })).toBeVisible()
    await expect(dialog).toHaveCount(0)
    await showTabs.tap()
    await expect(deletedTab).toBeVisible()
    await deletedTab.tap()
    await expect(tabs).toBeHidden()
    await expectPath(page, sessionHref("ses_touch_delete"))
    await expectSessionTitle(page, "Touch delete target")
    await openChatNavigation(page)
    await expect(row(page, "Touch delete target")).toBeVisible()
    await expect(row(page, "Keep another session")).toBeVisible()
    expect(attempts).toEqual(["ses_touch_delete"])

    await target.press("Shift+F10")
    await remove.tap()
    await dialog.getByRole("button", { name: "Delete session", exact: true }).tap()
    await expect(dialog).toHaveCount(0)
    await openChatNavigation(page)
    await expect(row(page, "Touch delete target")).toHaveCount(0)
    await expect(row(page, "Keep another session")).toBeVisible()
    await showTabs.tap()
    await expect(deletedTab).toHaveCount(0)
    await keptTab.tap()
    await expectPath(page, sessionHref("ses_touch_keep"))
    await expectSessionTitle(page, "Keep another session")
    expect(attempts).toEqual(["ses_touch_delete", "ses_touch_delete"])
  })
})

test("deleted Home sessions stay absent when their event arrives before the index refresh", async ({ page }) => {
  const kept = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/session/ses_keep")

  const workspace = await openDraft(page, {
    name: "Delete history",
    sessions: [
      { id: "ses_delete", title: "Remove this session" },
      { id: "ses_keep", title: "Keep this session" },
    ],
  })

  await workspace.editor.fill("Keep this draft during deletion")
  const draft = page.url()
  await openChatNavigation(page)
  const target = row(page, "Remove this session")
  const keptSession = workspace.sessions.find((item) => item.id === "ses_keep")

  if (!keptSession) throw new Error("The retained fixture session is missing")

  await expect(target).toBeVisible()
  await expect(row(page, "Keep this session")).toBeVisible()
  await kept
  const refresh = await holdRoute(page, /\/api\/session\?(?:[^#]*&)?parentID=null(?:&|$)/, { method: "GET" })

  try {
    await target.click({ button: "right" })
    await page.getByRole("menuitem", { name: "Delete…", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: "Delete session", exact: true })
    await expect(dialog).toContainText('Delete session "Remove this session"?')

    const removed = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" && new URL(response.url()).pathname === "/api/session/ses_delete",
    )

    await dialog.getByRole("button", { name: "Delete session", exact: true }).click()
    expect((await removed).status()).toBe(204)
    await refresh.arrived
    await expect(dialog).toHaveCount(0)
    await expect(target).toHaveCount(0)

    keptSession.title = "Still available"
    await workspace.push([
      {
        id: "evt_delete_history",
        type: "session.deleted",
        created: Date.now(),
        location: { directory: workspace.directory },
        durable: { aggregateID: "ses_delete", seq: 1, version: 2 },
        data: { sessionID: "ses_delete" },
      },
      {
        id: "evt_keep_history",
        type: "session.renamed",
        created: Date.now(),
        location: { directory: workspace.directory },
        durable: { aggregateID: "ses_keep", seq: 1, version: 1 },
        data: { sessionID: "ses_keep", title: "Still available" },
      },
    ])
    // The next visible event proves the deletion was processed while the old index is still cached.
    await expect(row(page, "Still available")).toBeVisible()
    await expect(target).toHaveCount(0)
    await page.getByRole("button", { name: "Home", exact: true }).click()
    await expect(page).toHaveURL(draft)
    await expect(workspace.editor).toBeEditable()
    await expect(workspace.editor).toHaveText("Keep this draft during deletion")
  } finally {
    refresh.release()
  }
})

test("Home keeps the session list in every interface mode", async ({ page }) => {
  const earlier = { id: "ses_home_earlier", title: "Finished earlier" }
  await mockWorkspace(page, { name: "Home", sessions: [earlier] })
  await page.goto("/")
  const search = page.getByRole("textbox", { name: /Search sessions/ })
  await expect(search).toBeVisible()
  await expect(row(page, earlier.title)).toBeVisible()

  // The Inbox mode moves session tabs into the sidebar inbox; Home stays the session list.
  for (const mode of ["Side tabs", "Inbox", "Top tabs"]) {
    await page.locator('[data-slot="home-panel"]').getByRole("button", { name: "Settings", exact: true }).click()
    const settings = page.getByTestId("settings-screen")
    const option = settings.getByRole("radio", { name: mode, exact: true })
    await settings
      .getByRole("group", { name: "Interface layout", exact: true })
      .getByText(mode, { exact: true })
      .click()
    await expect(option).toBeChecked()
    await settings.getByRole("button", { name: "Back to app", exact: true }).click()
    await expect(page).toHaveURL("/")
    await expect(search).toBeVisible()
    await expect(row(page, earlier.title)).toBeVisible()
  }
})

test("a working Home session keeps its project avatar and shows its activity ring at the end of the row", async ({
  page,
}) => {
  const working = { id: "ses_home_working", title: "Working session" }
  const idle = { id: "ses_home_idle", title: "Idle session" }
  await mockWorkspace(page, {
    name: "HomeActivity",
    sessions: [working, idle],
    sessionStatus: { [working.id]: { type: "running" } },
  })
  await page.goto("/")
  const ring = row(page, working.title).locator('[data-component="activity-ring"]')
  await expect(ring).toBeVisible()
  await expect(row(page, working.title).locator('[data-component="project-avatar-v2"]')).toBeVisible()
  await expect(row(page, idle.title).locator('[data-component="activity-ring"]')).toHaveCount(0)

  // The ring trails the title rather than standing in for the avatar.
  const title = await row(page, working.title).getByText(working.title, { exact: true }).boundingBox()
  const box = await ring.boundingBox()
  expect(box!.x).toBeGreaterThan(title!.x + title!.width)
})

test("Home lists projects and sessions when stored state hides every server", async ({ page }) => {
  await mockStressTimeline(page)
  await seed(page, { usedProjects: { local: [fixture.project.id] } })
  // A second seed merges into the server entry the first one wrote.
  await seed(page, { storage: { "opencode.global.dat:server": { hidden: { [fixture.serverKey]: true } } } })
  await page.goto("/")

  await expect(
    page.locator('[data-component="home-project-row"]').filter({ hasText: fixture.project.name }),
  ).toBeVisible()
  await expect(row(page, fixture.expected.targetTitle)).toBeVisible()
})

test("the session context menu renames, exports, and deletes a Home session", async ({ page }) => {
  await openHome(page)
  const target = row(page, fixture.expected.targetTitle)
  await expect(target).toBeVisible()

  await target.focus()
  await target.press("Shift+F10")
  await expect(page.getByRole("menuitem", { name: "Rename" })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("menuitem", { name: "Rename" })).toBeHidden()
  await expect(target).toBeFocused()

  const box = await target.boundingBox()
  await target.click({ button: "right", position: { x: 48, y: 12 } })
  await expect(page).toHaveURL("/")
  await expect(page.getByRole("menuitem")).toHaveText(["Rename", "Export…", "Delete…"])
  const menu = await page.locator('[data-component="menu-v2-content"]').boundingBox()
  expect(Math.abs((menu?.x ?? 0) - (box?.x ?? 0) - 48)).toBeLessThan(4)

  await page.getByRole("menuitem", { name: "Rename" }).click()
  const title = page.locator('[data-component="home-session-rename"]')
  await expect(title).toBeFocused()
  await expect(title).toHaveValue(fixture.expected.targetTitle)
  await title.fill("Renamed from Home")

  const renamed = page.waitForRequest(
    (request) =>
      request.method() === "PATCH" && new URL(request.url()).pathname.endsWith(`/session/${fixture.targetID}`),
  )

  await title.press("Enter")
  expect((await renamed).postDataJSON()).toEqual({ title: "Renamed from Home" })
  const renamedRow = row(page, "Renamed from Home")
  await renamedRow.click()
  await expect(page).toHaveURL(new RegExp(`/session/${fixture.targetID}$`))
  await expect(page.locator('[data-slot="titlebar-tabs"] a').filter({ hasText: "Renamed from Home" })).toBeVisible()
  await page.getByRole("button", { name: "Home" }).click()
  await expect(page).toHaveURL("/")

  await renamedRow.click({ button: "right" })
  const download = page.waitForEvent("download")
  await page.getByRole("menuitem", { name: "Export…" }).click()
  expect((await download).suggestedFilename()).toBe("renamed-from-home.json")

  await renamedRow.click({ button: "right" })
  await page.getByRole("menuitem", { name: "Delete…" }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog).toContainText('Delete session "Renamed from Home"?')
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused()

  const removed = await holdRoute(page, (url) => url.pathname.endsWith(`/session/${fixture.targetID}`), {
    method: "DELETE",
  })

  // A double click claims one delete: the dialog stays open, with both buttons disabled, until the server answers.
  await dialog.getByRole("button", { name: "Delete session" }).dblclick()
  await removed.arrived
  await expect(dialog.getByRole("button", { name: "Delete session" })).toBeDisabled()
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled()
  removed.release()
  await expect(dialog).toBeHidden()
  await expect(renamedRow).toBeHidden()
  expect(removed.requests).toHaveLength(1)
})

test("a failed session list says so and loads again on Try again, instead of showing the empty state", async ({
  page,
}) => {
  const earlier = { id: "ses_home_failed_load", title: "Listed after retry" }
  await mockWorkspace(page, { name: "HomeLoad", sessions: [earlier], seed: { tabs: [] } })
  const list = /\/api\/session\?/
  await page.route(list, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          status: 500,
          json: { message: "Index unavailable" },
          headers: { "access-control-allow-origin": "*" },
        })
      : route.fallback(),
  )
  await page.goto("/")

  const alert = page.getByRole("alert").filter({ hasText: "Couldn't load sessions" })
  await expect(alert).toBeVisible({ timeout: APP_READY_TIMEOUT })
  await expect(page.getByText("Nothing here yet")).toHaveCount(0)
  await expect(page.locator('[data-component="home-session-skeleton"]')).toHaveCount(0)

  await page.unroute(list)
  await alert.getByRole("button", { name: "Try again", exact: true }).click()
  await expect(row(page, earlier.title)).toBeVisible()
  await expect(alert).toHaveCount(0)
})

test("tabbing out of session search closes its results, and tabbing back reopens them", async ({ page }) => {
  const earlier = { id: "ses_home_search_tab", title: "Finished earlier" }
  await mockWorkspace(page, { name: "HomeSearch", sessions: [earlier] })
  await page.goto("/")
  const search = page.getByRole("textbox", { name: /Search sessions/ })
  const panel = page.locator('[data-component="home-session-search-panel"]')
  await expect(row(page, earlier.title)).toBeVisible()

  await search.click()
  await page.keyboard.type("Finished")
  await expect(panel.getByRole("option")).toHaveCount(1)
  await expect(panel.getByRole("option")).toContainText(earlier.title)

  // The clear button is part of the search; the next stop is outside it.
  await page.keyboard.press("Tab")
  await expect(search).not.toBeFocused()
  await expect(panel).toBeVisible()
  await page.keyboard.press("Tab")
  await expect(panel).toHaveCount(0)
  await expect(search).toHaveValue("Finished")

  await page.keyboard.press("Shift+Tab")
  await page.keyboard.press("Shift+Tab")
  await expect(search).toBeFocused()
  await expect(panel.getByRole("option")).toContainText(earlier.title)
})

test("Escape cancels an inline rename whose save does not answer", async ({ page }) => {
  const target = { id: "ses_home_rename_hang", title: "Rename me" }
  await mockWorkspace(page, { name: "HomeRename", sessions: [target] })
  const save = await holdRoute(page, /\/api\/session\/ses_home_rename_hang$/, { method: "PATCH" })
  await page.goto("/")
  const session = row(page, target.title)
  await expect(session).toBeVisible()

  await session.click({ button: "right" })
  await page.getByRole("menuitem", { name: "Rename" }).click()
  const title = page.locator('[data-component="home-session-rename"]')
  await expect(title).toBeFocused()
  await title.fill("Never saved")
  await title.press("Enter")
  await save.arrived

  // The input keeps focus while the save is pending, so Escape reaches it.
  await expect(title).toBeFocused()
  await expect(title).toHaveAttribute("aria-busy", "true")
  await page.keyboard.press("Escape")
  await expect(title).toHaveCount(0)
  await expect(session).toBeFocused()
  await expect(session).toContainText(target.title)
  save.release()
})

test("the Home shortcut focuses session search, and the Home button leaves focus alone", async ({ page }) => {
  await mockStressTimeline(page)
  await seed(page, {
    tabs: [fixture.sourceID],
  })
  await page.goto(sessionHref(fixture.sourceID))
  const editor = page.locator('[data-component="composer-editor"]')
  await expect(editor).toBeEditable({ timeout: APP_READY_TIMEOUT })
  await editor.click()

  const modifier = await page.evaluate(() => (/Mac|iPhone|iPad|iPod/.test(navigator.platform) ? "Meta" : "Control"))

  await page.keyboard.press(`${modifier}+b`)
  const search = page.getByRole("textbox", { name: /Search sessions/ })
  await expect(search).toBeFocused()
  await page.keyboard.type("jump")
  await expect(page.getByRole("option")).toHaveCount(1)
  await expect(page.getByRole("option")).toContainText(fixture.expected.targetTitle)

  await page.keyboard.press(`${modifier}+b`)
  await expectPath(page, sessionHref(fixture.sourceID))

  await page.getByRole("button", { name: "Home", exact: true }).click()
  await expect(search).toHaveValue("")
  await expect(search).not.toBeFocused()
})

const entry = (name: string, active: number, id = `proj_${name}`) =>
  project({
    id,
    directory: `C:/OpenCode/${name}`,
    name,
    time: { created: T0, updated: T0, active: T0 + active },
  })

async function homeProjects(page: Page, projects: unknown[]) {
  const directory = "C:/OpenCode/home"

  const server = await mockOpenCodeServer(page, {
    directory,
    project: project({ id: "proj_home", directory }),
    projects: () => projects,
    provider: NO_PROVIDER,
    sessions: [],
    pageMessages: () => ({ items: [] }),
  })

  return { server, rows: page.locator('[data-component="home-project-row"] [data-slot="home-row-label"]') }
}

test("Home lists the used server projects by recent activity, hides them, and lists them again once used", async ({
  page,
}) => {
  // `recent` was first resolved under another ID, so one directory has two projects.
  const listed = [entry("unused", 4), entry("recent", 3), entry("older", 2), entry("oldest", 1)]
  listed.push(entry("recent", 0, "proj_recent_before_git"))
  const view = await homeProjects(page, listed)
  await seed(page, { usedProjects: { local: ["proj_recent_before_git", "proj_older", "proj_oldest"] } })
  await page.goto("/")
  await expect(view.rows).toHaveText(["recent", "older", "oldest"])

  // Activity moves a project up and an archived project leaves; a project this client never used stays out.
  const active = { ...listed[3]!, time: { ...listed[3]!.time, active: T0 + 5 } }
  const archived = { ...listed[2]!, time: { ...listed[2]!.time, archived: T0 + 6 } }
  const fresh = entry("fresh", 7)
  listed.splice(0, listed.length, fresh, active, listed[0]!, listed[1]!, listed[4]!)
  await view.server.push(
    [active, archived, fresh].map(
      (data, index): OpenCodeEvent => ({
        id: `evt_home_project_${index}`,
        created: T0 + index,
        type: "project.updated",
        data,
      }),
    ),
  )
  await expect(view.rows).toHaveText(["oldest", "recent"])

  const recent = page.locator('[data-component="home-project-row"]').filter({ hasText: "recent" })
  await recent.locator("..").getByRole("button", { name: "More options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Close", exact: true }).click()
  await expect(view.rows).toHaveText(["oldest"])

  // Closing a project moves it out of the added list, but it remains discoverable in the server inventory.
  await page
    .locator('[data-component="home-project-row"]')
    .filter({ hasText: "oldest" })
    .locator("..")
    .getByRole("button", { name: "New session", exact: true })
    .click()
  await newSessionLocation(page).click()
  const options = page.getByRole("dialog").getByRole("option")
  await expect(options.locator(".command-palette-title")).toHaveText(["oldest", "Other projects", "Add project"])
  await options.filter({ hasText: "Other projects" }).click()
  await expect(options.locator(".command-palette-title")).toHaveText(["fresh", "unused", "recent"])
  await options.filter({ hasText: "C:/OpenCode/recent" }).click()
  await expect(newSessionLocation(page)).toContainText("recent")
  await page.getByRole("button", { name: "Home", exact: true }).click()
  await expect(view.rows).toHaveText(["oldest", "recent"])
})

test("Home migrates the directories an older build listed to the server's current projects", async ({ page }) => {
  const view = await homeProjects(page, [
    entry("api", 3),
    entry("web", 2),
    entry("api", 1, "proj_api_before_remote"),
    entry("docs", 0),
  ])

  await seed(page, {
    legacyProjects: {
      local: [
        { worktree: "C:/OpenCode/api", expanded: true },
        { worktree: "C:/OpenCode/web/packages/app" },
        { worktree: "C:/OpenCode/gone" },
      ],
    },
  })
  await page.goto("/")
  await expect(view.rows).toHaveText(["api", "web"])
  await expect
    .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("opencode.global.dat:server") ?? "{}")))
    .toMatchObject({ usedProjectIDs: { local: ["proj_api", "proj_web"] }, projects: {} })
})

test("selecting a Home project lists its worktrees once, however often the project updates", async ({ page }) => {
  const listed = [entry("alpha", 2), entry("beta", 1)]
  const view = await homeProjects(page, listed)
  await seed(page, { usedProjects: { local: ["proj_alpha", "proj_beta"] } })
  const lists: string[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())

    if (request.method() === "GET" && url.pathname === "/api/worktree") lists.push(url.searchParams.get("projectID")!)
  })
  await page.goto("/")
  await expect(view.rows).toHaveText(["alpha", "beta"])
  const alpha = page.locator('[data-component="home-project-row"]').filter({ hasText: "alpha" })

  const refreshed = page.waitForRequest(
    (request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/worktree/refresh",
  )

  await alpha.click()
  await expect(alpha).toHaveAttribute("data-selected", "")
  await refreshed

  // Each update replaces the selected project's object in the store.
  const renamed: OpenCodeEvent = {
    id: "evt_home_worktrees",
    created: T0,
    type: "project.updated",
    data: { ...listed[0]!, name: "alpha renamed" },
  }

  await view.server.push([renamed])
  await expect(view.rows).toHaveText(["alpha renamed", "beta"])

  const beta = page.waitForRequest((request) => new URL(request.url()).searchParams.get("projectID") === "proj_beta")
  await page.locator('[data-component="home-project-row"]').filter({ hasText: "beta" }).click()
  await beta
  expect(lists).toEqual(["proj_alpha", "proj_beta"])
})

test("Home keeps a restored remote selection while the desktop server list loads", async ({ page }) => {
  const local = session({ id: "ses_home_local", directory: "/repo", title: "Local session" })
  const remote = session({ id: "ses_home_remote", directory: "/remote/project", title: "Remote session" })
  const selection = { server: REMOTE_SERVER, directory: "/remote/project" }

  await mockServers(page, {
    [SERVER]: {
      directory: "/repo",
      project: project({ id: "proj_local", directory: "/repo" }),
      provider: NO_PROVIDER,
      sessions: [local],
      pageMessages: () => ({ items: [] }),
    },
    [REMOTE_SERVER]: {
      directory: selection.directory,
      project: project({ id: "proj_remote", directory: selection.directory, name: "remote-project" }),
      provider: NO_PROVIDER,
      sessions: [remote],
      pageMessages: () => ({ items: [] }),
    },
  })
  await seed(page, {
    servers: [{ url: REMOTE_SERVER, name: "Remote" }],
    usedProjects: { [REMOTE_SERVER]: ["proj_remote"] },
    storage: { "opencode.global.dat:layout": { home: { selection } } },
  })
  // Desktop storage is asynchronous; the stored servers load after the layout here.
  await page.goto(
    `/e2e/utils/settings-wsl.html?${new URLSearchParams({ server: SERVER, mode: "stopped", storage: "async", hold: "^server$", path: "/" })}`,
  )

  // Until then Home shows this computer's sessions, not filtered by the remote server's directory.
  await expect(row(page, local.title)).toBeVisible()
  await page.getByRole("button", { name: "Load held storage", exact: true }).click()

  await expect(row(page, remote.title)).toBeVisible()
  await expect(
    page.locator('[data-component="home-project-row"]').filter({ hasText: "remote-project" }),
  ).toHaveAttribute("data-selected", "")
  await expect(row(page, local.title)).toHaveCount(0)
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem("opencode.global.dat:layout") ?? "{}").home.selection),
  ).toEqual(selection)
})

test("Home shows loaded sessions before the location request resolves", async ({ page }) => {
  const location = await holdRoute(page, (url) => url.pathname === "/api/location")
  await openHome(page)
  await expectAppVisible(row(page, fixture.expected.sourceTitle))
  location.release()
})

test("Home and the directory picker load without newer browser APIs", async ({ page }) => {
  await page.addInitScript(() => {
    // Safari 16.6 has none of these APIs. Remove them before the web entry runs.
    // SAFETY: `Partial` only makes the static method optional so `delete` type-checks; the target is the real global.
    delete (Map as Partial<typeof Map>).groupBy
    // SAFETY: as above, for the real global `Promise`.
    delete (Promise as Partial<typeof Promise>).withResolvers
    // SAFETY: as above, for the real global `Promise`.
    delete (Promise as Partial<typeof Promise>).try
  })
  await openHome(page, { fileList: () => [] })
  const target = row(page, fixture.expected.targetTitle)
  await expect(target).toBeVisible()

  await page.getByRole("button", { name: "Add project", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("button", { name: "Select folder", exact: true })).toBeEnabled()
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(target).toBeVisible()
})

test("adding a project to a signed-out server re-pairs it, then continues at the paired address", async ({ page }) => {
  // The saved address rejects the new token, so saving moves the server to the link's address.
  const paired = "http://127.0.0.1:4098"
  await mockRemoteServer(page, { name: "Remote", password: "old-password" })
  await mockOpenCodeServer(page, {
    server: paired,
    directory: "/remote/paired",
    project: project({ id: "proj_paired", directory: "/remote/paired" }),
    provider: NO_PROVIDER,
    sessions: [],
    pageMessages: () => ({ items: [] }),
    fileList: () => [],
    password: "session-token",
    pairing: { code: "one-time-code", token: "session-token" },
  })
  await openHome(page, { fileList: () => [] })
  const remote = page.locator("[data-home-row]").filter({ hasText: "Remote" })
  await expect(page.getByRole("button", { name: "Authenticate", exact: true })).toBeVisible()

  await remote.getByRole("button", { name: "Add project", exact: true }).click()
  const editor = page.getByRole("dialog", { name: "Edit server" })
  await editor.getByLabel("Pairing link", { exact: true }).fill(`${paired}/auth/connect/one-time-code`)
  await editor.getByRole("button", { name: "Save", exact: true }).click()

  // The folder picker reads the paired address; the removed one would reject the request.
  const picker = page.getByRole("dialog").filter({ has: page.getByRole("button", { name: "Select folder" }) })
  await expect(picker.getByRole("button", { name: "Select folder", exact: true })).toBeEnabled()
  await expect(picker.getByText("Unable to read this folder")).toHaveCount(0)
})

test("a server whose saved password changes works with the new password", async ({ page }) => {
  const accepted = { password: "old-password" }
  await mockOpenCodeServer(page, {
    server: REMOTE_SERVER,
    directory: "/remote/project",
    project: project({ id: "proj_remote", directory: "/remote/project" }),
    provider: NO_PROVIDER,
    sessions: [],
    pageMessages: () => ({ items: [] }),
    fileList: () => [],
    password: () => accepted.password,
  })
  // Saved with the password the server accepts until the test changes it.
  await seed(page, {
    storage: {
      "opencode.global.dat:server": {
        list: [{ type: "http", displayName: "Remote", http: { url: REMOTE_SERVER, password: "old-password" } }],
      },
    },
  })
  await openHome(page, { fileList: () => [] })
  const remote = page.locator("[data-home-row]").filter({ hasText: "Remote" })
  const picker = page.getByRole("dialog").filter({ has: page.getByRole("button", { name: "Select folder" }) })

  // Use the server once, so its controller exists with the old password.
  await remote.getByRole("button", { name: "Add project", exact: true }).click()
  await expect(picker.getByRole("button", { name: "Select folder", exact: true })).toBeEnabled()
  await picker.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(picker).toHaveCount(0)

  await remote.getByRole("button", { name: "More options", exact: true }).click()
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click()
  const editor = page.getByRole("dialog", { name: "Edit server" })
  await editor.getByPlaceholder("password").fill("new-password")
  // The server now rejects the old password, as after `opencode service set password`.
  accepted.password = "new-password"
  await editor.getByRole("button", { name: "Save", exact: true }).click()
  await expect(editor).toHaveCount(0)

  // The picker reads the folder through the server's controller, which must use the saved password now.
  await remote.getByRole("button", { name: "Add project", exact: true }).click()
  await expect(picker.getByRole("button", { name: "Select folder", exact: true })).toBeEnabled()
  await expect(picker.getByText("Unable to read this folder")).toHaveCount(0)
})

const recovery = "C:/OpenCode/Worktrees/project-menu-recovery"

const worktree =
  "C:/OpenCode/Worktrees/project-42/long-folder-name-for-checking-wrapped-worktree-paths/another-long-folder-name"

for (const state of [
  { name: "local", directory: fixture.directory },
  { name: "worktree", directory: worktree, worktree: "another-long-folder-name" },
  { name: "unopened worktree", directory: recovery, worktree: "project-menu-recovery", recovery: "unopened" },
]) {
  test(`the session location card opens settings and Home for a ${state.name} project`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const workspace = state.directory !== fixture.directory
    const messages = Promise.withResolvers<void>()
    await mockStressTimeline(page, {
      directory: state.directory,
      // An image icon keeps the avatar initial out of the menu item text.
      project: {
        ...fixture.project,
        sandboxes: workspace ? [state.directory] : [],
        icon: {
          url: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>')}`,
        },
      },
      sessions: fixture.sessions.map((item) => ({ ...item, directory: state.directory })),
      beforeMessagesResponse: (input) =>
        state.recovery && input.sessionID === fixture.targetID ? messages.promise : Promise.resolve(),
    })

    // An unopened project has no stored tabs.
    if (state.recovery !== "unopened") await seed(page, { tabs: [fixture.sourceID, fixture.targetID] })
    const name = fixture.project.name
    await page.goto(sessionHref(fixture.targetID))

    const header = page.locator("[data-session-title]")
    const trigger = header.locator('[data-slot="session-location-trigger"]')
    const menu = page.locator('[data-slot="session-location-card"]')
    const projectItem = menu.getByRole("menuitem", { name, exact: true })
    const settings = page.getByTestId("settings-screen")
    await expect(header.getByRole("heading")).toHaveText(fixture.expected.targetTitle)

    for (const loaded of state.recovery ? [false, true] : [true]) {
      if (state.recovery && loaded) {
        messages.resolve()
        await expect(header.getByRole("button", { name: "Session details", exact: true })).toBeVisible()
      }

      await expect(trigger.locator('[data-slot="session-location-project"]')).toHaveText(name)
      await expect(trigger.locator('[data-slot="session-location-worktree"]')).toHaveText(
        state.worktree ? [state.worktree] : [],
      )
      await trigger.click()
      await expect(menu.locator('[data-slot="session-location-path"]')).toHaveText(state.directory)
      await page.keyboard.press("Escape")
      await expect(menu).toBeHidden()
      await expect(trigger).toBeFocused()
      await trigger.press("ArrowDown")
      await expect(projectItem).toBeFocused()
      await menu.getByRole("menuitem", { name: "Edit project", exact: true }).press("Enter")
      await expect(settings.getByRole("textbox", { name: "Project name", exact: true })).toHaveValue(name)
      await settings.getByRole("button", { name: "Back to projects", exact: true }).click()
      await settings.getByRole("button", { name: "Back to app", exact: true }).click()
      await expect(settings).toBeHidden()
    }

    await trigger.click()
    await projectItem.click()
    await expect(page).toHaveURL(new URL("/", page.url()).href)
    const project = page.locator('[data-component="home-project-row"]').filter({ hasText: name })
    await expect(project).toHaveAttribute("data-selected", "")
    await expect(
      page.locator(`[data-component="home-session-row-container"][data-session-id="${fixture.targetID}"]`),
    ).toBeVisible()
  })
}
