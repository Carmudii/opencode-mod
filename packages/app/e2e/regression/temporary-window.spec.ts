import { expect, test } from "@playwright/test"
import { holdRoute, provider, sessionHref } from "../utils/app"
import { persistedBrowserData, temporaryWorkspace } from "../utils/temporary"

const temporaryRoot = "[data-temporary-root]"

const ended = "This temporary chat has ended. Start a new chat to use Temporary again."

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
  { width: 320, height: 400 },
]) {
  test(`Temporary retains the web layout and selected project (${viewport.width}x${viewport.height})`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport)
    const notes = Array.from({ length: 18 }, (_, index) => `Review note ${index + 1}`)
    const fixture = await temporaryWorkspace(page, {
      projects: [
        { name: "ReviewNotes", sessions: notes },
        { name: "ReleasePlans", sessions: ["Release checklist"] },
      ],
    })

    try {
      const navigation = page.getByRole("navigation", { name: "Chat navigation", exact: true })
      const mobile = viewport.width < 1280
      if (mobile) await page.getByRole("button", { name: "Open sidebar", exact: true }).click()
      await expect(navigation).toBeVisible()
      const projects = navigation.locator('[data-component="home-project-row"]')
      await expect(projects.locator('[data-slot="home-row-label"]')).toHaveText([
        "NormalHistory",
        "ReviewNotes",
        "ReleasePlans",
      ])
      await expect(navigation.locator('[data-component="home-session-row-container"]')).toHaveCount(20)
      await projects.filter({ hasText: "ReviewNotes" }).click()
      await expect(projects.filter({ hasText: "ReviewNotes" })).toHaveAttribute("aria-current", "page")
      const history = navigation.locator('[data-component="home-session-row-container"]')
      await expect(history).toHaveCount(notes.length)
      const sessions = await history.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-session-id")))
      const scroll = navigation.locator(".home-sessions-compact > .overflow-y-auto")
      await history.nth(notes.length - 1).scrollIntoViewIfNeeded()
      await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
      const scrollTop = await scroll.evaluate((element) => element.scrollTop)
      if (mobile) {
        await navigation.getByRole("button", { name: "Close sidebar", exact: true }).click()
        await expect(page.getByRole("dialog", { name: "Chat navigation", exact: true })).toBeHidden()
      }
      const project = page.locator('[data-action="prompt-project"]')
      await expect(project.getByText("NormalHistory", { exact: true })).toBeVisible()
      const header = await page.locator('[data-slot="titlebar-v2"]').boundingBox()
      expect(header).not.toBeNull()
      await page.locator('#root [data-component="composer"]').hover()
      const composer = await page.locator('#root [data-component="composer"]').boundingBox()
      expect(composer).not.toBeNull()
      const search = navigation.getByRole("textbox", { name: /Search sessions/ })
      if (!mobile) {
        await search.fill("Review note")
        await expect(navigation.getByRole("option")).toHaveCount(notes.length)
        await search.press("ArrowDown")
      }
      const selectedResult = mobile ? undefined : await search.getAttribute("aria-activedescendant")
      // Keyboard activation preserves the sidebar's query; an outside pointer click intentionally clears it.
      await page.getByRole("button", { name: "Temporary", exact: true }).press("Enter")
      const child = page.locator(temporaryRoot)
      await expect(child.locator('[data-component="composer-editor"]')).toBeEditable()
      await expect(page.locator('#root [data-component="composer-editor"]')).toBeHidden()
      if (mobile) await page.getByRole("button", { name: "Open sidebar", exact: true }).click()
      await expect(navigation).toBeVisible()
      await expect(projects.locator('[data-slot="home-row-label"]')).toHaveText([
        "NormalHistory",
        "ReviewNotes",
        "ReleasePlans",
      ])
      await expect(projects.filter({ hasText: "ReviewNotes" })).toHaveAttribute("aria-current", "page")
      await expect
        .poll(() => history.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-session-id"))))
        .toEqual(sessions)
      await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(scrollTop)
      if (!mobile) {
        await expect(search).toHaveValue("Review note")
        // Upstream closes search on blur; refocusing must restore the same highlighted result.
        await search.focus()
        await expect(search).toHaveAttribute("aria-activedescendant", selectedResult!)
      }
      if (mobile) {
        await navigation.getByRole("button", { name: "Close sidebar", exact: true }).click()
        await expect(page.getByRole("dialog", { name: "Chat navigation", exact: true })).toBeHidden()
      }
      await expect(
        child.locator('[data-action="prompt-project"]').getByText("NormalHistory", { exact: true }),
      ).toBeVisible()
      await expect.poll(() => child.locator('[data-slot="titlebar-v2"]').boundingBox()).toEqual(header)
      const heading = child.getByRole("heading", { name: "Temporary chat", exact: true })
      await expect(heading).toBeVisible()
      await expect
        .poll(
          () =>
            heading.evaluate((element) => {
              const scroll = element.closest<HTMLElement>('[data-component="new-session"]')!
              const area = scroll.getBoundingClientRect()
              const bounds = element.getBoundingClientRect()
              const top = area.top + scroll.clientTop
              const left = area.left + scroll.clientLeft

              return Math.min(
                bounds.top - top,
                top + scroll.clientHeight - bounds.bottom,
                bounds.left - left,
                left + scroll.clientWidth - bounds.right,
              )
            }),
          { message: "Temporary heading must fit inside the new-session scroll area" },
        )
        .toBeGreaterThanOrEqual(0)
      await expect(
        child.getByText("This chat won't appear in your conversation history", { exact: true }),
      ).toBeVisible()
      expect(await child.locator('[data-component="composer"]').boundingBox()).toEqual(composer)
      expect(
        await child.locator(".web-new-session-content").evaluate((element) => getComputedStyle(element).opacity),
      ).toBe("1")
      await child.getByRole("button", { name: "Temporary", exact: true }).press("Enter")
      await expect(child).toHaveCount(0)
      if (mobile) await page.getByRole("button", { name: "Open sidebar", exact: true }).click()
      await expect(navigation).toBeVisible()
      await expect(projects.locator('[data-slot="home-row-label"]')).toHaveText([
        "NormalHistory",
        "ReviewNotes",
        "ReleasePlans",
      ])
      await expect(projects.filter({ hasText: "ReviewNotes" })).toHaveAttribute("aria-current", "page")
      await expect
        .poll(() => history.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-session-id"))))
        .toEqual(sessions)
      await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(scrollTop)
      if (!mobile) {
        await expect(search).toHaveValue("Review note")
        // Upstream closes search on blur; refocusing must restore the same highlighted result.
        await search.focus()
        await expect(search).toHaveAttribute("aria-activedescendant", selectedResult!)
      }
      if (mobile) {
        await navigation.getByRole("button", { name: "Close sidebar", exact: true }).click()
        await expect(page.getByRole("dialog", { name: "Chat navigation", exact: true })).toBeHidden()
      }
      await expect(project.getByText("NormalHistory", { exact: true })).toBeVisible()
      expect(
        await page.locator("#root .web-new-session-content").evaluate((element) => getComputedStyle(element).opacity),
      ).toBe("1")
      expect(fixture.navigations).toEqual([])
      expect(fixture.documents).toEqual([])
      expect(fixture.regularWrites).toEqual([])
    } finally {
      await fixture.dispose()
    }
  })
}

for (const worktree of [undefined, { directory: "C:/OpenCode/selected-worktree", branch: "feature/kept-branch" }]) {
  test(`Temporary keeps the chosen model, reasoning and workspace without changing the regular draft (${worktree ? "existing" : "new"} worktree)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const fixture = await temporaryWorkspace(page, {
      provider: provider({ id: "thinking-model", name: "Thinking Model", variants: { high: {} } }),
      seed: { settings: { workspaces: { defaultDestination: "new" } } },
      worktree,
    })

    const gate = worktree
      ? await holdRoute(
          page,
          new RegExp(`/temporary/${fixture.id}/api/vcs\\?.*${encodeURIComponent(worktree.directory)}(?:&|$)`),
        )
      : undefined
    const workspace = worktree ? "selected-worktree" : "New worktree"

    try {
      const normal = page.locator("#root")
      const editor = normal.locator('[data-component="composer-editor"]')
      const variant = normal.getByRole("button", { name: "Choose model variant", exact: true })
      await editor.hover()
      await variant.click()
      await page.getByRole("menuitemradio", { name: "high", exact: true }).click()
      await expect(variant).toHaveText("high")
      await expect(normal.getByText("New worktree", { exact: true })).toBeVisible()
      if (worktree) {
        await normal.getByRole("button", { name: "New worktree", exact: true }).click()
        await page
          .getByRole("dialog")
          .getByRole("option", { name: `${workspace} ${worktree.directory}`, exact: true })
          .click()
        await expect(normal.getByText(worktree.branch, { exact: true })).toBeVisible()
      }
      await editor.fill("keep the ordinary draft")
      await normal.getByRole("button", { name: "Temporary", exact: true }).click()
      const child = page.locator(temporaryRoot)
      if (gate) {
        await gate.arrived
        await expect(normal.locator('[data-action="composer-model"]')).toHaveText("Thinking Model")
        await expect(page.getByRole("status")).toHaveText("Opening…")
        await expect(editor).toBeVisible()
        await expect(child.locator('[data-component="composer-editor"]')).toBeHidden()
        gate.release()
      }
      await expect(child.locator('[data-component="composer-editor"]')).toBeEditable()
      await expect(child.getByRole("button", { name: "Thinking Model", exact: true })).toBeVisible()
      const privateVariant = child.getByRole("button", { name: "Choose model variant", exact: true })
      await expect(privateVariant).toHaveText("high")
      await expect(child.getByText(workspace, { exact: true })).toBeVisible()
      if (worktree) await expect(child.getByText(worktree.branch, { exact: true })).toBeVisible()
      await privateVariant.click()
      await page
        .getByRole("menu", { name: "Choose model variant", exact: true })
        .getByRole("menuitemradio", { name: "default", exact: true })
        .click()
      await child.getByRole("button", { name: "Temporary", exact: true }).click()
      await expect(child).toHaveCount(0)
      await expect(editor).toHaveText("keep the ordinary draft")
      await expect(variant).toHaveText("high")
      await expect(normal.getByText(workspace, { exact: true })).toBeVisible()
      if (worktree) await expect(normal.getByText(worktree.branch, { exact: true })).toBeVisible()
      expect(fixture.prompts).toEqual([])
      expect(fixture.navigations).toEqual([])
    } finally {
      gate?.release()
      await fixture.dispose()
    }
  })
}

test("Temporary preserves an inherited model variant in a new draft", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const fixture = await temporaryWorkspace(page, {
    provider: provider({ id: "thinking-model", name: "Thinking Model", variants: { high: {} } }),
  })

  try {
    const normal = page.locator("#root")
    const variant = normal.getByRole("button", { name: "Choose model variant", exact: true })
    await normal.locator('[data-component="composer-editor"]').hover()
    await variant.click()
    await page.getByRole("menuitemradio", { name: "high", exact: true }).click()
    await normal.getByRole("button", { name: "New chat", exact: true }).click()
    await expect(variant).toHaveText("high")
    const navigations = [...fixture.navigations]
    await normal.getByRole("button", { name: "Temporary", exact: true }).click()
    const child = page.locator(temporaryRoot)
    await expect(child.locator('[data-component="composer-editor"]')).toBeEditable()
    await expect(child.getByRole("button", { name: "Choose model variant", exact: true })).toHaveText("high")
    await child.getByRole("button", { name: "Temporary", exact: true }).click()
    await expect(child).toHaveCount(0)
    await expect(variant).toHaveText("high")
    expect(fixture.navigations).toEqual(navigations)
  } finally {
    await fixture.dispose()
  }
})

test("Temporary retains a collapsed sidebar, mobile focus and ordinary dialog and Settings access", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const fixture = await temporaryWorkspace(page)

  try {
    const normal = page.locator("#root")
    const regularURL = page.url()
    const ordinaryEditor = normal.locator('[data-component="composer-editor"]')
    await ordinaryEditor.fill("ordinary draft behind the sidebar")
    await normal.getByRole("button", { name: "Close sidebar", exact: true }).click()
    await expect(normal.getByRole("button", { name: "Open sidebar", exact: true })).toHaveAttribute(
      "aria-expanded",
      "false",
    )
    await normal.getByRole("button", { name: "Temporary", exact: true }).click()
    const child = page.locator(temporaryRoot)
    const editor = child.locator('[data-component="composer-editor"]')
    await expect(editor).toBeEditable()
    const desktopTrigger = normal.getByRole("button", { name: "Open sidebar", exact: true })
    await expect(desktopTrigger).toHaveAttribute("aria-expanded", "false")
    await desktopTrigger.click()
    await expect(normal.getByRole("button", { name: "Close sidebar", exact: true })).toBeVisible()
    await editor.fill("private draft before the project picker")
    const navigation = page.getByRole("navigation", { name: "Chat navigation", exact: true })
    const projectRevoked = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        new URL(response.url()).pathname === `/api/temporary/${fixture.id}` &&
        response.status() === 204,
    )
    await navigation.getByRole("button", { name: "Add project", exact: true }).click()
    const picker = page.getByRole("dialog", { name: "Open project", exact: true })
    await expect(child).toHaveCount(0)
    await expect(picker.getByRole("combobox")).toBeEditable()
    await expect(picker.getByRole("combobox")).toBeFocused()
    await projectRevoked
    await expect(page).toHaveURL(regularURL)
    await page.keyboard.press("Escape")
    await expect(picker).toBeHidden()
    await expect(ordinaryEditor).toHaveText("ordinary draft behind the sidebar")
    await normal.getByRole("button", { name: "Close sidebar", exact: true }).click()
    await expect(desktopTrigger).toHaveAttribute("aria-expanded", "false")
    await normal.getByRole("button", { name: "Temporary", exact: true }).click()
    await expect(editor).toBeEditable()
    await expect(editor).toBeEmpty()
    await editor.fill("private responsive draft")
    await page.setViewportSize({ width: 390, height: 844 })
    const trigger = child.getByRole("button", { name: "Open sidebar", exact: true })
    await expect(trigger).toBeInViewport()
    await expect(trigger).toHaveAttribute("aria-controls", "chat-navigation")
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await trigger.click()
    const drawer = page.getByRole("dialog", { name: "Chat navigation", exact: true })
    await expect(drawer).toBeVisible()
    await expect(drawer.getByRole("button", { name: "Close sidebar", exact: true })).toBeFocused()
    await expect(
      navigation.locator('[data-component="home-session-row-container"][data-session-id="ses_normalhistory"]'),
    ).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(drawer).toBeHidden()
    await expect(trigger).toBeFocused()
    await expect(editor).toHaveText("private responsive draft")
    await trigger.click()
    await expect(drawer.getByRole("button", { name: "Close sidebar", exact: true })).toBeFocused()
    // Resizing an open mobile drawer must release its ownership of the private content column.
    await page.setViewportSize({ width: 1440, height: 900 })
    await expect(drawer).toBeHidden()
    const newSession = child
      .locator('[data-slot="titlebar-v2"]')
      .getByRole("button", { name: "New session", exact: true })
    await expect(newSession).toBeVisible()
    await expect(newSession).toBeEnabled()
    await newSession.click()
    await expect(editor).toBeEditable()
    await expect(editor).toBeEmpty()
    await editor.fill("private responsive draft")
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(trigger).toBeInViewport()
    if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click()
    await expect(drawer.getByRole("button", { name: "Close sidebar", exact: true })).toBeFocused()
    const settingsRevoked = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        new URL(response.url()).pathname === `/api/temporary/${fixture.id}` &&
        response.status() === 204,
    )
    await drawer.getByRole("button", { name: "Settings", exact: true }).click()
    await expect(child).toHaveCount(0)
    const settings = page.getByTestId("settings-screen")
    await expect(settings).toBeFocused()
    await expect(page).toHaveURL(/\/settings$/)
    await settingsRevoked
    await settings.getByRole("button", { name: "Back to app", exact: true }).click()
    await expect(ordinaryEditor).toBeEditable()
    await expect(ordinaryEditor).toHaveText("ordinary draft behind the sidebar")
    await expect(page).toHaveURL(regularURL)
    await page.setViewportSize({ width: 1440, height: 900 })
    await expect(desktopTrigger).toHaveAttribute("aria-expanded", "false")
    expect(fixture.documents).toEqual([])
    expect(fixture.regularWrites).toEqual([])
    expect(fixture.operations.filter((value) => value === `DELETE /api/temporary/${fixture.id}`)).toHaveLength(2)
    const saved = await persistedBrowserData(page)
    for (const value of [
      "private draft before the project picker",
      "private responsive draft",
      fixture.id,
      fixture.serverKey,
    ])
      expect(saved).not.toContain(value)
  } finally {
    await fixture.dispose()
  }
})

test("Temporary conversations retain private drafts and history without native navigation", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const fixture = await temporaryWorkspace(page)

  try {
    const regularURL = page.url()
    const normal = page.locator('#root [data-component="composer-editor"]')
    await normal.fill("persistent draft control")
    await expect(page.getByRole("button", { name: "Temporary conversations", exact: true })).toHaveCount(0)
    await page.getByRole("button", { name: "Temporary", exact: true }).click()
    const child = page.locator(temporaryRoot)
    const editor = child.locator('[data-component="composer-editor"][contenteditable="true"]')
    await expect(editor).toBeEditable()
    const header = child.locator('[data-slot="titlebar-v2"]')
    const newSession = header.getByRole("button", { name: "New session", exact: true })
    const conversations = header.getByRole("button", { name: "Temporary conversations", exact: true })
    await expect(newSession).toBeInViewport()
    await expect(conversations).toBeInViewport()
    const first = `private-first-${crypto.randomUUID()}`
    const second = `private-second-${crypto.randomUUID()}`
    await editor.fill(first)
    await newSession.click()
    await expect(editor).toHaveText("")
    await editor.fill(second)
    await expect(conversations).toBeInViewport()
    await conversations.click()
    const menu = page.getByRole("menu", { name: "Temporary conversations", exact: true })
    await expect(menu.getByRole("menuitem")).toHaveText([first, second])
    await expect(menu.getByText("NormalHistory", { exact: true })).toHaveCount(0)
    await menu.getByRole("menuitem", { name: first, exact: true }).press("Enter")
    await expect(editor).toHaveText(first)
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(newSession).toBeInViewport()
    await expect(conversations).toBeInViewport()
    await expect(child.getByRole("button", { name: "Temporary", exact: true })).toHaveAttribute("aria-pressed", "true")
    await child.getByRole("button", { name: "Send", exact: true }).click()
    await expect.poll(() => fixture.prompts.length).toBe(1)
    const sessionID = fixture.prompts[0].sessionID
    await expect(
      child.locator("[data-session-title]").getByRole("heading", { name: "TemporaryHistory", exact: true }),
    ).toBeVisible()
    await expect(child.getByRole("button", { name: "Temporary", exact: true })).toHaveCount(0)
    await newSession.click()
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
    expect(fixture.documents).toEqual([])
    expect(fixture.regularWrites).toEqual([])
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

test("Temporary toggles without navigating the document", async ({ page }) => {
  const fixture = await temporaryWorkspace(page)

  try {
    await page.getByRole("button", { name: "Temporary", exact: true }).filter({ visible: true }).click()
    await expect(page.getByRole("button", { name: "Temporary", exact: true })).toHaveAttribute("aria-pressed", "true")
    await expect(page.locator('iframe[title="Temporary chat"]')).toHaveCount(0)
    await expect(page.locator(temporaryRoot).locator('[data-component="composer-editor"]')).toBeVisible()
    await expect(page.locator(temporaryRoot).locator('[data-component="composer-editor"]')).toBeEditable()
    expect(fixture.navigations).toEqual([])
    await page.getByRole("button", { name: "Temporary", exact: true }).filter({ visible: true }).click()
    await expect(page.getByRole("button", { name: "Temporary", exact: true })).toHaveAttribute("aria-pressed", "false")
    expect(fixture.navigations).toEqual([])
    await page.getByRole("button", { name: "Temporary", exact: true }).click()
    const next = page.locator(temporaryRoot)
    await expect(next.locator('[data-component="composer-editor"]')).toBeVisible()
    await expect(next.locator('[data-component="composer-editor"]')).toBeEditable()
    await expect(next.locator('[data-component="composer-editor"]')).toHaveText("")
    await next.getByRole("button", { name: "Temporary", exact: true }).click()
    await expect(page.locator(temporaryRoot)).toHaveCount(0)
    expect(fixture.navigations).toEqual([])
  } finally {
    await fixture.dispose()
  }
})

for (const resource of ["model", "provider", "config", "agent", "location", "project", "vcs"]) {
  test(`Temporary keeps the current view until private ${resource} data is ready`, async ({ page }) => {
    if (resource === "model") await page.setViewportSize({ width: 1440, height: 900 })
    const fixture = await temporaryWorkspace(page)
    const gate = await holdRoute(page, new RegExp(`/temporary/${fixture.id}/api/${resource}(?:\\?|$)`))

    try {
      const normal = page.locator("#root")
      await normal.locator('[data-component="composer-editor"]').fill("keep this visible while loading")
      await normal.getByRole("button", { name: "Temporary", exact: true }).click()
      await gate.arrived
      await expect(normal.locator('[data-component="composer-editor"]')).toBeVisible()
      const search = page
        .getByRole("navigation", { name: "Chat navigation", exact: true })
        .getByRole("textbox", { name: /Search sessions/ })
      if (resource === "model") {
        await search.fill("NormalHistory")
        await expect(search).toBeFocused()
        await expect(page.getByRole("option", { name: /NormalHistory/ })).toBeVisible()
      }
      gate.release()
      const child = page.locator(temporaryRoot)
      await expect(child.locator('[data-component="composer-editor"]')).toBeEditable()
      await expect(normal.locator('[data-component="composer-editor"]')).toBeHidden()
      if (resource === "model") {
        await expect(search).toBeFocused()
        await expect(search).toHaveValue("NormalHistory")
        await expect(page.getByRole("option", { name: /NormalHistory/ })).toBeVisible()
      }
      await child.getByRole("button", { name: "Temporary", exact: true }).click()
      await expect(normal.locator('[data-component="composer-editor"]')).toHaveText("keep this visible while loading")
      expect(fixture.navigations).toEqual([])
    } finally {
      gate.release()
      await fixture.dispose()
    }
  })
}

for (const resource of ["config", "agent"]) {
  test(`Temporary restores the ordinary draft when startup ${resource} fails`, async ({ page }) => {
    const fixture = await temporaryWorkspace(page, { failRequest: `/api/${resource}` })

    const gate = await holdRoute(page, new RegExp(`/temporary/${fixture.id}/api/${resource}(?:\\?|$)`))
    try {
      const normal = page.locator("#root")
      const editor = normal.locator('[data-component="composer-editor"]')
      await editor.fill("keep the draft after failed startup")
      const failure = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === `/temporary/${fixture.id}/api/${resource}` && response.status() === 503,
      )
      await normal.getByRole("button", { name: "Temporary", exact: true }).click()
      await gate.arrived
      await expect(editor).toBeVisible()
      await expect(editor).toHaveText("keep the draft after failed startup")
      await expect(page.getByRole("status")).toHaveText("Opening…")
      gate.release()
      await failure
      await expect(page.locator(temporaryRoot)).toHaveCount(0)
      await expect(editor).toBeEditable()
      await expect(editor).toHaveText("keep the draft after failed startup")
      await expect(normal.getByRole("button", { name: "Temporary", exact: true })).toHaveAttribute(
        "aria-pressed",
        "false",
      )
      await expect(page.getByText("Could not start a temporary chat", { exact: true })).toBeVisible()
      await expect.poll(() => fixture.operations.includes(`DELETE /api/temporary/${fixture.id}`)).toBe(true)
      expect(fixture.navigations).toEqual([])
    } finally {
      gate.release()
      await fixture.dispose()
    }
  })
}

test("Temporary can be unchecked while creation is pending and revokes the late lease", async ({ page }) => {
  const gate = Promise.withResolvers<void>()
  const fixture = await temporaryWorkspace(page, { beforeCreate: () => gate.promise })

  try {
    await page.locator('[data-component="composer-editor"]').fill("keep this draft")
    await page.getByRole("button", { name: "Temporary", exact: true }).click()
    await expect(page.getByRole("button", { name: "Temporary", exact: true })).toHaveAttribute("aria-pressed", "true")
    await expect.poll(() => fixture.operations.includes("POST /api/temporary")).toBe(true)
    await expect(page.locator('#root [data-component="composer-editor"]')).toBeVisible()
    await expect(page.locator('#root [data-component="composer-editor"]')).toHaveText("keep this draft")
    await page.locator(temporaryRoot).getByRole("button", { name: "Temporary", exact: true }).click()
    await expect(page.locator(temporaryRoot)).toHaveCount(0)
    await expect(page.locator('[data-component="composer-editor"]')).toHaveText("keep this draft")
    await expect(page.getByRole("button", { name: "Temporary", exact: true })).toHaveAttribute("aria-pressed", "false")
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
    await page.getByRole("button", { name: "Temporary", exact: true }).click()
    const child = page.locator(temporaryRoot)
    await expect(child.locator('[data-component="composer-editor"]')).toBeEditable()
    await child.getByRole("button", { name: "Temporary", exact: true }).click()
    await expect.poll(() => fixture.operations.includes(`DELETE /api/temporary/${fixture.id}`)).toBe(true)
    await expect(page.locator(temporaryRoot)).toHaveCount(0)
    await expect(page.locator('[data-component="composer-editor"]')).toHaveText("keep this draft")
    await expect(page.getByRole("button", { name: "Temporary", exact: true })).toHaveAttribute("aria-pressed", "false")
    expect(fixture.navigations).toEqual([])
  } finally {
    gate.resolve()
    await fixture.dispose()
  }
})

test("temporary toggle restores the regular draft and history in the same tab", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const fixture = await temporaryWorkspace(page, {
    projects: [
      { name: "ReviewNotes", sessions: ["Review notes"] },
      { name: "ReleasePlans", sessions: ["Release checklist"] },
    ],
  })

  try {
    const regularURL = page.url()
    const navigation = page.getByRole("navigation", { name: "Chat navigation", exact: true })
    const history = navigation.locator('[data-component="home-session-row-container"]')
    await expect(history).toHaveCount(3)
    const sessions = await history.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-session-id")))
    const normal = page.locator('#root [data-component="composer-editor"][contenteditable="true"]')
    const toggle = page.getByRole("button", { name: "Temporary", exact: true })
    await expect(toggle).toBeVisible()
    await expect(toggle).toHaveAttribute("aria-pressed", "false")
    await normal.fill("persistent draft control")
    // The pressed icon toggles a memory-only scope in the current document.
    await page.getByRole("button", { name: "Temporary", exact: true }).click()

    const child = page.locator(temporaryRoot)
    const editor = child.locator('[data-component="composer-editor"][contenteditable="true"]')
    const privateToggle = child.getByRole("button", { name: "Temporary", exact: true })
    await expect(privateToggle).toHaveAttribute("aria-pressed", "true")
    await expect(editor).toBeEditable()
    await expect(editor).toHaveText("")
    await expect(normal).toBeHidden()
    await expect(navigation).toBeVisible()
    await expect
      .poll(() => history.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-session-id"))))
      .toEqual(sessions)
    const modifier = await page.evaluate(() => (/Mac/.test(navigator.platform) ? "Meta" : "Control"))
    await page.keyboard.press(`${modifier}+Shift+P`)
    const palette = child.getByRole("dialog")
    await expect(palette.getByRole("combobox", { name: "Search files, commands, and sessions" })).toBeFocused()
    await palette.getByRole("combobox", { name: "Search files, commands, and sessions" }).click()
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

    await child.getByRole("button", { name: "Temporary", exact: true }).click()
    await expect(page.locator(temporaryRoot)).toHaveCount(0)
    await expect(toggle).toHaveAttribute("aria-pressed", "false")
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
    expect(fixture.navigations).toEqual([])

    // Opening ordinary history must leave an active private conversation, not import it into the normal store.
    await toggle.click()
    await expect(editor).toBeEditable()
    const prompt = `private-message-${crypto.randomUUID()}`
    await editor.fill(prompt)
    await child.getByRole("button", { name: "Send", exact: true }).click()
    await expect.poll(() => fixture.prompts.length).toBe(1)
    const privateSessionID = fixture.prompts[0].sessionID
    await expect(
      child.locator("[data-session-title]").getByRole("heading", { name: "TemporaryHistory", exact: true }),
    ).toBeVisible()
    await expect
      .poll(() => history.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-session-id"))))
      .toEqual(sessions)
    await expect(navigation.getByText("TemporaryHistory", { exact: true })).toHaveCount(0)
    const privateSaved = await persistedBrowserData(page)
    for (const value of [prompt, privateSessionID, fixture.id, fixture.serverKey])
      expect(privateSaved).not.toContain(value)

    const revoked = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        new URL(response.url()).pathname === `/api/temporary/${fixture.id}` &&
        response.status() === 204,
    )
    const ordinary = history.locator('[data-component="home-session-row"]').filter({ hasText: "Release checklist" })
    await ordinary.click()
    await expect(child).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`${sessionHref("ses_releaseplans_1")}$`))
    await expect(
      page.locator("#root [data-session-title]").getByRole("heading", { name: "Release checklist", exact: true }),
    ).toBeVisible()
    await expect(normal).toBeEditable()
    await expect(ordinary).toHaveAttribute("aria-current", "page")
    await expect(toggle).toHaveCount(0)
    await revoked
    await expect
      .poll(() => history.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-session-id"))))
      .toEqual(sessions)
    const after = await persistedBrowserData(page)
    for (const value of [canary, prompt, privateSessionID, fixture.id, fixture.serverKey])
      expect(after).not.toContain(value)
    expect(fixture.sessions.map((session) => session.id).sort()).toEqual([...sessions].sort())
    expect(fixture.regularWrites).toEqual([])
    expect(fixture.documents).toEqual([])
    expect(fixture.popups).toEqual([])
    expect(fixture.operations.filter((value) => value === "POST /api/temporary")).toHaveLength(2)
    expect(fixture.operations.filter((value) => value === `DELETE /api/temporary/${fixture.id}`)).toHaveLength(2)
  } finally {
    await fixture.dispose()
  }
})

test("reloading discards Temporary and returns to the persistent draft", async ({ page }) => {
  const fixture = await temporaryWorkspace(page)

  try {
    const regularURL = page.url()
    await page.locator('#root [data-component="composer-editor"]').fill("persistent draft control")
    await page.getByRole("button", { name: "Temporary", exact: true }).click()
    const child = page.locator(temporaryRoot)
    const editor = child.locator('[data-component="composer-editor"][contenteditable="true"]')
    await expect(editor).toBeEditable()
    const canary = `private-draft-${crypto.randomUUID()}`
    await editor.fill(canary)
    await expect(editor).toHaveText(canary)
    await page.reload()
    await expect(page.locator(temporaryRoot)).toHaveCount(0)
    await expect(page.locator('[data-component="composer-editor"]')).toHaveText("persistent draft control")
    await expect(page.getByRole("button", { name: "Temporary", exact: true })).toHaveAttribute("aria-pressed", "false")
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
  await expect(page.getByRole("button", { name: "Temporary", exact: true })).toHaveCount(0)
})

test("temporary file uploads and active chats stay private until explicitly discarded", async ({ page }) => {
  const fixture = await temporaryWorkspace(page)

  try {
    const regularURL = page.url()
    await page.getByRole("button", { name: "Temporary", exact: true }).click()
    const child = page.locator(temporaryRoot)
    const editor = child.locator('[data-component="composer-editor"][contenteditable="true"]')
    await expect(child.getByRole("button", { name: "Temporary", exact: true })).toHaveAttribute("aria-pressed", "true")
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
    await expect(child.getByRole("button", { name: "Temporary", exact: true })).toHaveCount(0)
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
    const toggle = page.getByRole("button", { name: "Temporary", exact: true })
    await expect(toggle).toHaveAttribute("aria-pressed", "false")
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
    await expect(page.getByRole("button", { name: "Temporary", exact: true })).toHaveCount(0)
    await expect(page.getByRole("button", { name: "New temporary window", exact: true })).toHaveCount(0)
    await expect(page.getByText("Temporary", { exact: true })).toHaveCount(0)
    const mac = await page.evaluate(() => /(Mac|iPod|iPhone|iPad)/.test(navigator.platform))
    await page.keyboard.press(mac ? "Meta+Shift+P" : "Control+Shift+P")
    const dialog = page.getByRole("dialog")
    const search = dialog.getByRole("combobox", { name: "Search files, commands, and sessions" })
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
    await expect(page.getByRole("button", { name: "Temporary", exact: true })).toHaveAttribute("aria-pressed", "false")
    await expect(page.locator('[data-component="composer-editor"]')).toBeEditable()
    expect(fixture.operations).toEqual([])
  } finally {
    await fixture.dispose()
  }
})
