import type { Page } from "@playwright/test"
import { SERVER } from "./app"
import type { DesktopAppInput } from "./desktop-app.fixture"

/** Install before the first goto/openSession. App URLs, links, reloads, mocks and seeding keep their normal contracts. */
export async function installDesktopApp(page: Page, input: Partial<DesktopAppInput> = {}) {
  const options = JSON.stringify({
    server: input.server ?? SERVER,
    os: input.os ?? "linux",
  } satisfies DesktopAppInput).replaceAll("<", "\\u003c")

  // Match app documents only, so static assets do not round-trip through the Playwright worker.
  await page.route(
    /^https?:\/\/[^/]+\/(?:$|\?|server\/|new-session(?:\?|$)|settings(?:[/?]|$)|connect(?:[/?]|$))/,
    async (route) => {
      const request = route.request()

      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return route.fallback()
      const response = await route.fetch({ url: new URL("/e2e/utils/desktop-app.html", request.url()).href })
      const html = await response.text()

      if (!response.ok() || !html.includes('"__DESKTOP_APP_INPUT__"'))
        throw new Error("Desktop app fixture is unavailable; build with VITE_OPENCODE_TEST_FIXTURES=1")
      await route.fulfill({ response, body: html.replace('"__DESKTOP_APP_INPUT__"', options) })
    },
  )
}
