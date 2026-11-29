import { expect, test } from "@playwright/test"
import { reviewTabs } from "../utils/side-panel"
import { openSession } from "../utils/workspace"

test("Files Changed hands current Swift additions to the simulator and refuses stale or old lines", async ({
  page,
}) => {
  const file = "App/View.swift"
  const current = "let current = 2\n"
  let contents = "let stale = 3\n"

  await openSession(page, {
    name: "ReviewSwift",
    seed: {
      panes: { ses_reviewswift: { review: true } },
      storage: reviewTabs("C:/OpenCode/ReviewSwift", "ses_reviewswift"),
    },
    vcsDiff: [
      {
        file,
        additions: 1,
        deletions: 1,
        status: "modified",
        patch: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-let old = 1\n+${current}`,
      },
    ],
    fileContent: () => contents,
  })
  await page.route("**/ios-simulator/devices", (route) => route.fulfill({ json: { devices: [] } }))
  const panel = page.locator("#review-panel")
  const action = panel.getByRole("button", { name: "Find simulator components for selection" })
  const code = (side: string) => panel.locator(`diffs-container [data-line][data-line-type="change-${side}"]`)

  await panel.getByRole("button", { name: "Unified diff" }).click()
  await code("addition").dblclick({ position: { x: 12, y: 8 } })
  await expect(action).toBeVisible()
  await code("deletion").dblclick({ position: { x: 12, y: 8 } })
  await expect(action).toHaveCount(0)

  const mixed = await panel.locator("diffs-container").evaluate((host) => {
    const root = host.shadowRoot
    const old = root?.querySelector('[data-line][data-line-type="change-deletion"]')
    const added = root?.querySelector('[data-line][data-line-type="change-addition"]')

    if (!old || !added) throw new Error("Missing unified diff rows")
    const range = document.createRange()
    range.setStart(old, 0)
    range.setEnd(added, added.childNodes.length)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    return selection?.toString()
  })

  expect(mixed).toContain("let old = 1")
  expect(mixed).toContain("let current = 2")
  await expect(action).toHaveCount(0)
  await code("addition").dblclick({ position: { x: 12, y: 8 } })
  await expect(action).toBeVisible()
  await action.click()
  await expect(page.getByText(/Workspace file changed\. Refresh the diff/)).toBeVisible()
  contents = current
  await action.click()
  await expect(page.getByRole("region", { name: "Simulator source targets" })).toContainText("App/View.swift · 1–1")
})
