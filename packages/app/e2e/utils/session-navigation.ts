import { expect, type Page } from "@playwright/test"
import { expectPath, sessionHref } from "./app"

export async function openChatNavigation(page: Page) {
  const navigation = page.getByRole("navigation", { name: "Chat navigation", exact: true })
  const open = page.getByRole("button", { name: "Open sidebar", exact: true })

  await expect.poll(async () => (await navigation.isVisible()) || (await open.isVisible())).toBe(true)
  if (!(await navigation.isVisible())) await open.click()
  await expect(navigation).toBeVisible()

  return navigation
}

export function sessionNavigationRow(page: Page, session: { id: string; title: string }) {
  return page
    .getByRole("navigation", { name: "Chat navigation", exact: true })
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
  await openChatNavigation(page)
  await sessionNavigationRow(page, session).click()
  await expectPath(page, sessionHref(options.routeSessionID ?? session.id, options.server))
}
