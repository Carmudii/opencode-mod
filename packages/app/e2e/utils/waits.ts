import { expect, type Locator, type Page } from "@playwright/test"
import { sessionHref } from "./app"

export const APP_READY_TIMEOUT = 30_000

export async function expectAppVisible(locator: Locator) {
  await expect(locator).toBeVisible({ timeout: APP_READY_TIMEOUT })
}

export async function expectSessionTitle(page: Page, title: string) {
  const web = page
    .locator('[data-slot="titlebar-v2"] [data-session-title]')
    .getByRole("heading", { name: title, exact: true })

  const desktop =
    (page.viewportSize()?.width ?? 1280) < 768
      ? page.locator('[data-slot="mobile-tabs-trigger"] span[dir="auto"]')
      : page.locator("[data-session-title]").getByRole("heading", { name: title, exact: true })

  await expect
    .poll(
      async () =>
        ((await page.locator(".web-titlebar-content").count()) > 0 ? web : desktop)
          .filter({ visible: true })
          .evaluateAll((elements) =>
            elements.map((element) => element.getAttribute("aria-label") ?? element.textContent),
          ),
      { timeout: APP_READY_TIMEOUT },
    )
    .toEqual([title])
}

export async function expectSessionReady(page: Page, input: { server: string; sessionID: string; title: string }) {
  await expect(page).toHaveURL(sessionHref(input.sessionID, input.server))
  await expectSessionTitle(page, input.title)
}
