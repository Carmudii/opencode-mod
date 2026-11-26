import { expect, type Page } from "@playwright/test"
import { expectPath, sessionHref } from "./app"

export async function openChatNavigation(page: Page) {
  const navigation = page.locator('[data-slot="home-panel"]')
  const home = page.getByRole("button", { name: "Home", exact: true }).filter({ visible: true })
  const tabs = page.getByRole("button", { name: "Tabs", exact: true })
  const sidebar = page
    .locator('[data-slot="collapsed-sidebar-toggle"]')
    .getByRole("button", { name: /^Toggle sidebar/ })

  await expect
    .poll(
      async () =>
        (await navigation.isVisible()) ||
        (await home.isVisible()) ||
        (await tabs.isVisible()) ||
        (await sidebar.isVisible()),
    )
    .toBe(true)
  if (!(await navigation.isVisible())) {
    if (!(await home.isVisible())) {
      if (await tabs.isVisible()) await tabs.click()
      else await sidebar.click()
    }
    await home.click()
  }
  await expect(navigation).toBeVisible()

  return navigation
}

export function sessionNavigationRow(page: Page, session: { id: string; title: string }) {
  return page
    .locator('[data-slot="home-panel"]')
    .locator(`[data-component="home-session-row-container"][data-session-id="${session.id}"]`)
    .locator('[data-component="home-session-row"]')
    .filter({ has: page.getByText(session.title, { exact: true }) })
}

// A root history entry can restore the child route remembered by its existing session tab.
export async function selectSession(
  page: Page,
  session: { id: string; title: string },
  options: { server?: string; routeSessionID?: string } = {},
) {
  const tab = page
    .locator(`[data-titlebar-tab-link][href="${sessionHref(options.routeSessionID ?? session.id, options.server)}"]`)
    .filter({ visible: true })
  const tabs = page.getByRole("button", { name: "Tabs", exact: true })
  await expect(page.locator('[data-component="app-shell"]')).toBeVisible()
  if (await tabs.isVisible()) await tabs.click()

  const sidebar = page.locator('[data-slot="vertical-tabs-sidebar"]')
  if ((await sidebar.count()) && (await sidebar.getAttribute("data-state")) === "closed")
    await page
      .locator('[data-slot="collapsed-sidebar-toggle"]')
      .getByRole("button", { name: /^Toggle sidebar/ })
      .click()

  // Keep a mounted session warm: Home would unmount it before the tab switch.
  if (await tab.isVisible()) await tab.click()
  else {
    await openChatNavigation(page)
    await sessionNavigationRow(page, session).click()
  }
  await expectPath(page, sessionHref(options.routeSessionID ?? session.id, options.server))
}
