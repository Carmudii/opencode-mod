import { expect, test } from "@playwright/test"

const ended = "This temporary chat has ended. Start a new chat to use Temporary again."

test("direct temporary links never open regular sessions", async ({ page }) => {
  await page.goto("/?temporary=1")
  await expect(page.getByText(ended, { exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "Open regular OpenCode", exact: true })).toBeVisible()
  await expect(page.locator('[data-component="composer-editor"]')).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Temporary", exact: true })).toHaveCount(0)
})
