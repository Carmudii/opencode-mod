import { expect, type Page } from "@playwright/test"
import { SERVER } from "./app"

export async function mockBrowserSignIn(page: Page) {
  const reconnect = SERVER + "/reconnect"
  const challenge = { status: 302, headers: { location: reconnect } }
  let expired = false

  await page.route(SERVER + "/api/info", (route) => (expired ? route.fulfill(challenge) : route.fallback()))
  await page.context().route(reconnect, (route) => {
    if (!expired || !route.request().isNavigationRequest()) return route.fallback()
    expect(route.request().headers().referer).toBeUndefined()

    return route.fulfill({
      contentType: "text/html",
      body: '<h1>Workspace sign-in</h1><a href="/reconnect">Continue to workspace</a>',
    })
  })

  const signIn = page.getByRole("button", { name: "Sign in again", exact: true })

  return {
    signIn,
    challenge,
    expired: () => expired,
    expire: () => {
      expired = true
    },
    renew: () => {
      expired = false
    },
    async open() {
      const opened = page.context().waitForEvent("page")
      await signIn.click()
      const popup = await opened
      await expect(popup.getByRole("heading", { name: "Workspace sign-in" })).toBeVisible()
      await expect(popup).toHaveURL(reconnect)
      expect(await popup.evaluate(() => window.opener === null)).toBe(true)

      return popup
    },
    async complete(popup: Page) {
      expired = false
      const closed = popup.waitForEvent("close")
      await popup.getByRole("link", { name: "Continue to workspace" }).click()
      await closed
      await expect(signIn).toHaveCount(0)
    },
  }
}
