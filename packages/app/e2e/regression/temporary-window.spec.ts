import { expect, test } from "@playwright/test"
import { sessionHref } from "../utils/app"
import { persistedBrowserData, temporaryWorkspace } from "../utils/temporary"

const temporaryRoot = "[data-temporary-root]"

const ended = "This temporary chat has ended. Start a new chat to use Temporary again."

test("Temporary conversations retain private drafts and history without native navigation", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const fixture = await temporaryWorkspace(page)

  try {
    const regularURL = page.url()
    const normal = page.locator('#root [data-component="composer-editor"]')
    await normal.fill("persistent draft control")
    await expect(page.getByRole("button", { name: "Temporary conversations", exact: true })).toHaveCount(0)
    await page.getByText("Temporary", { exact: true }).click()
    const child = page.locator(temporaryRoot)
    const editor = child.locator('[data-component="composer-editor"][contenteditable="true"]')
    await expect(editor).toBeEditable()
    const first = `private-first-${crypto.randomUUID()}`
    const second = `private-second-${crypto.randomUUID()}`
    await editor.fill(first)
    await child.getByRole("button", { name: "New session", exact: true }).click()
    await expect(editor).toHaveText("")
    await editor.fill(second)
    const conversations = child.getByRole("button", { name: "Temporary conversations", exact: true })
    await expect(conversations).toBeInViewport()
    await conversations.click()
    const menu = page.getByRole("menu", { name: "Temporary conversations", exact: true })
    await expect(menu.getByRole("menuitem")).toHaveText([first, second])
    await expect(menu.getByText("NormalHistory", { exact: true })).toHaveCount(0)
    await menu.getByRole("menuitem", { name: first, exact: true }).press("Enter")
    await expect(editor).toHaveText(first)
    await expect(child.getByRole("checkbox", { name: "Temporary", exact: true })).toBeChecked()
    await child.getByRole("button", { name: "Send", exact: true }).click()
    await expect.poll(() => fixture.prompts.length).toBe(1)
    const sessionID = fixture.prompts[0].sessionID
    await expect(
      child.locator("[data-session-title]").getByRole("heading", { name: "TemporaryHistory", exact: true }),
    ).toBeVisible()
    await expect(child.getByRole("checkbox", { name: "Temporary", exact: true })).toHaveCount(0)
    await child.getByRole("button", { name: "New session", exact: true }).click()
    await expect(editor).toHaveText("")
    await conversations.click()
    await expect(menu.getByRole("menuitem")).toHaveCount(3)
    await menu.getByRole("menuitem", { name: second, exact: true }).click()
    await expect(editor).toHaveText(second)
    await conversations.click()
    await menu.getByRole("menuitem", { name: "TemporaryHistory", exact: true }).click()
    await expect(
      child.locator("[data-session-title]").getByRole("heading", { name: "TemporaryHistory", exact: true }),
    ).toBeVisible()
    await expect(
      child.getByRole("button", { name: "End temporary chat and discard history", exact: true }),
    ).toBeVisible()
    await expect(page).toHaveURL(regularURL)
    expect(page.context().pages()).toEqual([page])
    expect(fixture.navigations).toEqual([])
    expect(fixture.popups).toEqual([])
    const saved = await persistedBrowserData(page)

    const links = await page
      .locator("a[href]")
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("href")).join("\n"))

    for (const value of [first, second, sessionID, fixture.id, fixture.serverKey]) {
      expect(saved).not.toContain(value)
      expect(links).not.toContain(value)
    }

    await child.getByRole("button", { name: "End temporary chat and discard history", exact: true }).click()
    await expect(child).toHaveCount(0)
    await expect(normal).toHaveText("persistent draft control")
    await expect(page).toHaveURL(regularURL)
    await expect(page.getByRole("button", { name: "Temporary conversations", exact: true })).toHaveCount(0)
    expect(fixture.operations.filter((item) => item === "POST /api/temporary")).toHaveLength(1)
    await expect
      .poll(() => fixture.operations.filter((item) => item === `DELETE /api/temporary/${fixture.id}`).length)
      .toBe(1)
  } finally {
    await fixture.dispose()
  }
})

test("Temporary toggles within the current document without loading another app", async ({ page }) => {
  const fixture = await temporaryWorkspace(page)

  try {
    await page.getByText("Temporary", { exact: true }).filter({ visible: true }).click()
    await expect(page.getByRole("checkbox", { name: "Temporary", exact: true })).toBeChecked()
    await expect(page.locator('iframe[title="Temporary chat"]')).toHaveCount(0)
    await expect(page.locator('[data-component="composer-editor"][contenteditable="true"]:visible')).toBeEditable()
    expect(fixture.navigations).toEqual([])
    await page.getByText("Temporary", { exact: true }).filter({ visible: true }).click()
    await expect(page.getByRole("checkbox", { name: "Temporary", exact: true })).not.toBeChecked()
    expect(fixture.navigations).toEqual([])
    await page.getByText("Temporary", { exact: true }).click()
    const next = page.locator(temporaryRoot)
    await expect(next.locator('[data-component="composer-editor"]')).toBeEditable()
    await expect(next.locator('[data-component="composer-editor"]')).toHaveText("")
    await next.getByText("Temporary", { exact: true }).click()
    await expect(page.locator(temporaryRoot)).toHaveCount(0)
    expect(fixture.navigations).toEqual([])
  } finally {
    await fixture.dispose()
  }
})

test("Temporary can be unchecked while creation is pending and revokes the late lease", async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  const fixture = await temporaryWorkspace(page, { beforeCreate: () => gate.promise })

  try {
    await page.locator('[data-component="composer-editor"]').fill("keep this draft")
    await page.getByText("Temporary", { exact: true }).click()
    await expect(page.getByRole("checkbox", { name: "Temporary", exact: true })).toBeChecked()
    await expect.poll(() => fixture.operations.includes("POST /api/temporary")).toBe(true)
    await page.locator(temporaryRoot).getByText("Temporary", { exact: true }).click()
    await expect(page.locator(temporaryRoot)).toHaveCount(0)
    await expect(page.locator('[data-component="composer-editor"]')).toHaveText("keep this draft")
    await expect(page.getByRole("checkbox", { name: "Temporary", exact: true })).not.toBeChecked()
    gate.resolve()
    await expect
      .poll(() => fixture.operations.filter((item) => item === `DELETE /api/temporary/${fixture.id}`).length)
      .toBe(1)
    await expect(page.locator(temporaryRoot)).toHaveCount(0)
    expect(fixture.navigations).toEqual([])
  } finally {
    gate.resolve()
    await fixture.dispose()
  }
})

test("unchecking Temporary restores the draft before remote cleanup completes", async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  const fixture = await temporaryWorkspace(page, { beforeClose: () => gate.promise })

  try {
    await page.locator('[data-component="composer-editor"]').fill("keep this draft")
    await page.getByText("Temporary", { exact: true }).click()
    const child = page.locator(temporaryRoot)
    await expect(child.locator('[data-component="composer-editor"]')).toBeEditable()
    await child.getByText("Temporary", { exact: true }).click()
    await expect.poll(() => fixture.operations.includes(`DELETE /api/temporary/${fixture.id}`)).toBe(true)
    await expect(page.locator(temporaryRoot)).toHaveCount(0)
    await expect(page.locator('[data-component="composer-editor"]')).toHaveText("keep this draft")
    await expect(page.getByRole("checkbox", { name: "Temporary", exact: true })).not.toBeChecked()
    expect(fixture.navigations).toEqual([])
  } finally {
    gate.resolve()
    await fixture.dispose()
  }
})

test("temporary toggle restores the regular draft and history in the same tab", async ({ page }) => {
  const fixture = await temporaryWorkspace(page)

  try {
    const regularURL = page.url()
    const normal = page.locator('#root [data-component="composer-editor"][contenteditable="true"]')
    const toggle = page.getByRole("checkbox", { name: "Temporary", exact: true })
    await expect(toggle).toBeVisible()
    await expect(toggle).not.toBeChecked()
    await normal.fill("persistent draft control")
    // The visible label toggles a memory-only scope in the current document.
    await page.getByText("Temporary", { exact: true }).click()

    const child = page.locator(temporaryRoot)
    const editor = child.locator('[data-component="composer-editor"][contenteditable="true"]')
    const privateToggle = child.getByRole("checkbox", { name: "Temporary", exact: true })
    await expect(privateToggle).toBeChecked()
    await expect(editor).toBeEditable()
    await expect(editor).toHaveText("")
    const modifier = await page.evaluate(() => (/Mac/.test(navigator.platform) ? "Meta" : "Control"))
    await page.keyboard.press(`${modifier}+Shift+P`)
    const palette = child.getByRole("dialog")
    await expect(palette.getByRole("textbox")).toBeFocused()
    await palette.getByRole("textbox").click()
    await page.keyboard.press("Escape")
    await expect(page.getByRole("dialog")).toHaveCount(0)
    await expect(child.locator(`a[href="${sessionHref("ses_normalhistory")}"]`)).toHaveCount(0)
    await expect.poll(() => normal.evaluate((element) => element.closest("[inert]") !== null)).toBe(true)
    await expect(page).toHaveURL(regularURL)
    expect(page.context().pages()).toEqual([page])
    const canary = `private-draft-${crypto.randomUUID()}`
    await editor.fill(canary)
    await expect(editor).toHaveText(canary)
    const during = await persistedBrowserData(page)
    expect(during).not.toContain(canary)
    expect(during).not.toContain(fixture.id)
    expect(during).not.toContain(fixture.serverKey)

    const links = await child
      .locator("a[href]")
      .evaluateAll((elements) => elements.map((element) => element.getAttribute("href")).join("\n"))

    expect(links).not.toContain(fixture.serverKey)
    await expect(child.locator('[data-slot="titlebar-v2"] [data-slot="web-route-title"]')).toHaveText("New chat")
    await expect(child.locator('[data-slot="titlebar-tabs"]').filter({ visible: true })).toHaveCount(0)

    await child.getByText("Temporary", { exact: true }).click()
    await expect(page.locator(temporaryRoot)).toHaveCount(0)
    await expect(toggle).not.toBeChecked()
    await expect(toggle).toBeFocused()
    await expect(normal).toBeEditable()
    await expect(normal).toHaveText("persistent draft control")
    await expect(
      page
        .getByRole("navigation", { name: "Chat navigation", exact: true })
        .locator('[data-component="home-session-row-container"][data-session-id="ses_normalhistory"]'),
    ).toBeVisible()
    await expect(page).toHaveURL(regularURL)
    expect(page.context().pages()).toEqual([page])
    expect(fixture.popups).toHaveLength(0)
    await expect
      .poll(() => fixture.operations.filter((value) => value === `DELETE /api/temporary/${fixture.id}`).length)
      .toBe(1)
    const saved = await persistedBrowserData(page)
    expect(saved).not.toContain(canary)
    expect(saved).not.toContain(fixture.id)
    expect(saved).not.toContain(fixture.serverKey)
    expect(saved).toContain("ses_normalhistory")
    expect(fixture.navigations.join("\n")).not.toContain(fixture.id)
    expect(fixture.navigations.join("\n")).not.toContain(fixture.serverKey)
    expect(fixture.operations.filter((value) => value === "POST /api/temporary")).toHaveLength(1)
  } finally {
    await fixture.dispose()
  }
})

test("reloading discards Temporary and returns to the persistent draft", async ({ page }) => {
  const fixture = await temporaryWorkspace(page)

  try {
    const regularURL = page.url()
    await page.locator('#root [data-component="composer-editor"]').fill("persistent draft control")
    await page.getByText("Temporary", { exact: true }).click()
    const child = page.locator(temporaryRoot)
    const editor = child.locator('[data-component="composer-editor"][contenteditable="true"]')
    await expect(editor).toBeEditable()
    const canary = `private-draft-${crypto.randomUUID()}`
    await editor.fill(canary)
    await expect(editor).toHaveText(canary)
    await page.reload()
    await expect(page.locator(temporaryRoot)).toHaveCount(0)
    await expect(page.locator('[data-component="composer-editor"]')).toHaveText("persistent draft control")
    await expect(page.getByRole("checkbox", { name: "Temporary", exact: true })).not.toBeChecked()
    await expect(page).toHaveURL(regularURL)
    await expect.poll(() => fixture.operations.includes(`DELETE /api/temporary/${fixture.id}`)).toBe(true)
    const saved = await persistedBrowserData(page)

    for (const value of [canary, fixture.id, fixture.serverKey]) expect(saved).not.toContain(value)
    expect(fixture.operations.filter((value) => value === "POST /api/temporary")).toHaveLength(1)
  } finally {
    await fixture.dispose()
  }
})

test("direct temporary links never open regular sessions", async ({ page }) => {
  await page.goto("/?temporary=1")
  await expect(page.getByText(ended, { exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "Open regular OpenCode", exact: true })).toBeVisible()
  await expect(page.locator('[data-component="composer-editor"]')).toHaveCount(0)
  await expect(page.getByRole("checkbox", { name: "Temporary", exact: true })).toHaveCount(0)
})

test("temporary file uploads and active chats stay private until explicitly discarded", async ({ page }) => {
  const fixture = await temporaryWorkspace(page)

  try {
    const regularURL = page.url()
    await page.getByText("Temporary", { exact: true }).click()
    const child = page.locator(temporaryRoot)
    const editor = child.locator('[data-component="composer-editor"][contenteditable="true"]')
    await expect(child.getByRole("checkbox", { name: "Temporary", exact: true })).toBeChecked()
    await expect(editor).toBeEditable()

    const upload = page.waitForRequest(
      (request) =>
        request.method() === "POST" && new URL(request.url()).pathname.endsWith("/api/experimental/fs/write"),
    )

    const canary = `private-upload-${crypto.randomUUID()}`
    await child.locator('input[type="file"]').setInputFiles({
      name: "temporary.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(canary),
    })
    expect(new URL((await upload).url()).pathname).toBe(`/temporary/${fixture.id}/api/experimental/fs/write`)
    await expect.poll(() => fixture.uploads).toEqual([canary])
    await expect(child.locator('[data-component="composer-attachments"]')).toContainText("temporary.txt")

    const prompt = `private-message-${crypto.randomUUID()}`
    await editor.fill(prompt)
    await child.getByRole("button", { name: "Send", exact: true }).click()
    await expect
      .poll(() => fixture.prompts)
      .toEqual([
        {
          sessionID: expect.any(String),
          body: expect.objectContaining({
            text: expect.stringContaining(prompt),
            metadata: expect.objectContaining({ displayText: prompt }),
          }),
        },
      ])
    const sessionID = fixture.prompts[0].sessionID
    await expect(
      child.locator("[data-session-title]").getByRole("heading", { name: "TemporaryHistory", exact: true }),
    ).toBeVisible()
    await expect(child.getByRole("checkbox", { name: "Temporary", exact: true })).toHaveCount(0)
    await expect(child.getByText("Temporary", { exact: true })).toBeVisible()
    const end = child.getByRole("button", { name: "End temporary chat and discard history", exact: true })
    await expect(end).toBeVisible()
    await expect(page).toHaveURL(regularURL)
    expect(await child.evaluate(() => location.href)).toBe(regularURL)
    const during = await persistedBrowserData(page)

    const links = await child
      .locator("a[href]")
      .evaluateAll((elements) => elements.map((element) => element.getAttribute("href")).join("\n"))

    for (const value of [canary, prompt, sessionID, fixture.id, fixture.serverKey]) {
      expect(links).not.toContain(value)
      expect(during).not.toContain(value)
      expect(fixture.navigations.join("\n")).not.toContain(value)
    }

    await end.click()
    await expect(page.locator(temporaryRoot)).toHaveCount(0)
    const toggle = page.getByRole("checkbox", { name: "Temporary", exact: true })
    await expect(toggle).not.toBeChecked()
    await expect(toggle).toBeFocused()
    await expect(page).toHaveURL(regularURL)
    await expect(page.getByRole("heading", { name: "TemporaryHistory", exact: true })).toHaveCount(0)
    await expect(
      page
        .getByRole("navigation", { name: "Chat navigation", exact: true })
        .locator('[data-component="home-session-row-container"][data-session-id="ses_normalhistory"]'),
    ).toBeVisible()
    const saved = await persistedBrowserData(page)

    for (const value of [canary, prompt, sessionID, fixture.id, fixture.serverKey]) expect(saved).not.toContain(value)
    await expect
      .poll(() => fixture.operations.filter((value) => value === `DELETE /api/temporary/${fixture.id}`).length)
      .toBe(1)
    expect(page.context().pages()).toEqual([page])
    expect(fixture.popups).toHaveLength(0)
  } finally {
    await fixture.dispose()
  }
})

test("Temporary controls require a new draft and existing chats have no conversion command", async ({ page }) => {
  const fixture = await temporaryWorkspace(page, { existing: true })

  try {
    await expect(page.getByRole("heading", { name: "NormalHistory", exact: true })).toBeVisible()
    await expect(page.getByRole("checkbox", { name: "Temporary", exact: true })).toHaveCount(0)
    await expect(page.getByRole("button", { name: "New temporary window", exact: true })).toHaveCount(0)
    await expect(page.getByText("Temporary", { exact: true })).toHaveCount(0)
    const mac = await page.evaluate(() => /(Mac|iPod|iPhone|iPad)/.test(navigator.platform))
    await page.keyboard.press(mac ? "Meta+Shift+P" : "Control+Shift+P")
    const dialog = page.getByRole("dialog")
    const search = dialog.getByRole("textbox")
    await expect(search).toBeFocused()
    await expect(dialog.getByRole("option")).not.toHaveCount(0)
    await search.fill("temporary")
    await expect(dialog.getByText("No results found", { exact: true })).toBeVisible()
    await expect(dialog.getByRole("option")).toHaveCount(0)
    await search.press("Escape")
    await expect(dialog).toHaveCount(0)

    await page
      .getByRole("navigation", { name: "Chat navigation", exact: true })
      .getByRole("button", { name: "New chat", exact: true })
      .click()
    await expect(page).toHaveURL(/\/new-session\?draftId=/)
    await expect(page.getByRole("button", { name: "New temporary window", exact: true })).toHaveCount(0)
    await expect(page.getByRole("checkbox", { name: "Temporary", exact: true })).not.toBeChecked()
    await expect(page.locator('[data-component="composer-editor"]')).toBeEditable()
    expect(fixture.operations).toEqual([])
  } finally {
    await fixture.dispose()
  }
})
