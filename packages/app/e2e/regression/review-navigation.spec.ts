import { expect, test } from "@playwright/test"
import { openFileLauncher, reviewTabs } from "../utils/side-panel"
import { expectSessionTitle } from "../utils/waits"
import { fileDiff, fileNode, openSession } from "../utils/workspace"

for (const view of ["Tree", "List"] as const) {
  test(`the Review arrows focus the visible file in the ${view} sidebar`, async ({ page }) => {
    const files = Array.from(
      { length: 143 },
      (_, index) => `src/Quotes/Quote${String(index + 1).padStart(3, "0")}.swift`,
    )

    await openSession(page, {
      name: "ReviewNav",
      vcsDiff: files.map((path) => fileDiff(path)),
      seed: {
        panes: { ses_reviewnav: { review: true } },
        storage: {
          ...reviewTabs("C:/OpenCode/ReviewNav", "ses_reviewnav"),
          "opencode.global.dat:review-panel-v2": { sidebarOpened: true },
        },
      },
    })

    const panel = page.locator("#review-panel")
    const file = panel.locator('[data-slot="session-review-v2-file-name"]')
    const previous = panel.getByRole("button", { name: "Previous file", exact: true })
    const next = panel.getByRole("button", { name: "Next file", exact: true })

    const row = (name: string) =>
      view === "Tree"
        ? panel.getByRole("treeitem", { name, exact: true })
        : panel.getByTitle(`src/Quotes/${name}`, { exact: true })

    if (view === "List") await panel.getByRole("button", { name: "List view", exact: true }).click()
    await expect(row("Quote001.swift")).toBeVisible()
    await previous.click()
    await expect(file).toHaveText("Quote143.swift")
    await expect(row("Quote143.swift")).toBeInViewport()
    await expect(row("Quote143.swift")).toBeFocused()

    await next.click()
    await expect(file).toHaveText("Quote001.swift")
    await expect(row("Quote001.swift")).toBeInViewport()
    await expect(row("Quote001.swift")).toBeFocused()

    if (view === "Tree") {
      const folder = panel.getByRole("treeitem", { name: "Quotes", exact: true })
      await folder.click()
      await expect(folder).toHaveAttribute("aria-expanded", "false")
      await next.click()
      await expect(folder).toHaveAttribute("aria-expanded", "true")
      await expect(row("Quote002.swift")).toBeFocused()
    }
  })
}

test("navigating filtered Review files moves the highlight with keyboard focus", async ({ page }) => {
  await openSession(page, {
    name: "ReviewNavFilter",
    sessions: [
      { id: "ses_reviewnavfilter", title: "Filtered review" },
      { id: "ses_otherreview", title: "Other review" },
    ],
    vcsDiff: ["Alpha.swift", "Beta.swift", "Readme.md"].map((path) => fileDiff(path)),
    seed: {
      panes: { ses_reviewnavfilter: { review: true }, ses_otherreview: { review: true } },
      tabs: ["ses_reviewnavfilter", "ses_otherreview"],
      storage: {
        ...reviewTabs("C:/OpenCode/ReviewNavFilter", "ses_reviewnavfilter", "ses_otherreview"),
        "opencode.global.dat:review-panel-v2": { sidebarOpened: true },
      },
    },
  })
  const panel = page.locator("#review-panel")
  const filter = panel.getByRole("searchbox", { name: "Filter files" })
  const beta = panel.locator('button[data-path="Beta.swift"]')
  await filter.fill(".swift")
  await expect(filter).toBeFocused()
  await panel.getByRole("button", { name: "Next file", exact: true }).click()
  await expect(panel.locator('[data-slot="session-review-v2-file-name"]')).toHaveText("Beta.swift")
  await expect(beta).toBeFocused()
  await expect(beta).toHaveAttribute("data-highlighted", "")
  await expect(filter).toHaveValue(".swift")

  const alpha = panel.locator('button[data-path="Alpha.swift"]')
  await page.keyboard.press("ArrowLeft")
  await expect(panel.locator('[data-slot="session-review-v2-file-name"]')).toHaveText("Alpha.swift")
  await expect(alpha).toBeFocused()
  await expect(alpha).toHaveAttribute("data-highlighted", "")
  await page.keyboard.press("Enter")
  await expect(panel.locator('[data-slot="session-review-v2-file-name"]')).toHaveText("Alpha.swift")

  await panel.getByRole("button", { name: "Next file", exact: true }).click()
  await expect(beta).toBeFocused()
  await page.locator("[data-titlebar-tab-slot]", { hasText: "Other review" }).click()
  await expectSessionTitle(page, "Other review")
  await page.locator("[data-titlebar-tab-slot]", { hasText: "Filtered review" }).click()
  await expectSessionTitle(page, "Filtered review")
  await expect(panel.locator('[data-slot="session-review-v2-file-name"]')).toHaveText("Beta.swift")
  await expect(beta).toHaveAttribute("data-highlighted", "")
})

test("Review expands nested changed folders and reopens just the parents of a navigated file", async ({ page }) => {
  const root = "C:/OpenCode/ReviewFolders"
  const listings: string[] = []
  const folder = (path: string) => ({ ...fileDiff(path, { status: "added" }), patch: "", additions: 0, deletions: 0 })
  await openSession(page, {
    name: "ReviewFolders",
    fileList: (path) => {
      listings.push(path)

      if (path === "") return [fileNode(root, "Added", "directory"), fileNode(root, "Other", "directory")]

      if (path === "Added") return [fileNode(root, "Added/Nested", "directory")]

      if (path === "Added/Nested")
        return [fileNode(root, "Added/Nested/Price.swift"), fileNode(root, "Added/Nested/Unchanged.swift")]

      return []
    },
    vcsDiff: ({ folder: path }) => {
      if (path === "Added") return [folder("Added/Nested/")]

      if (path === "Added/Nested") return [fileDiff("Added/Nested/Price.swift", { status: "added" })]

      return [folder("Added/"), fileDiff("Middle/Chart.swift"), fileDiff("Other/End.swift")]
    },
    seed: {
      panes: { ses_reviewfolders: { review: true } },
      storage: {
        ...reviewTabs(root, "ses_reviewfolders"),
        "opencode.global.dat:review-panel-v2": { sidebarOpened: true },
      },
    },
  })
  const panel = page.locator("#review-panel")
  const row = (name: string) => panel.getByRole("treeitem", { name, exact: true })
  await expect(row("Price.swift")).toBeVisible()
  await expect(row("Added")).toHaveAttribute("aria-expanded", "true")
  await expect(row("Nested")).toHaveAttribute("aria-expanded", "true")

  await row("Chart.swift").click()
  await row("Nested").click()
  await row("Added").click()
  await row("Other").click()
  await expect(row("Added")).toHaveAttribute("aria-expanded", "false")
  await panel.getByRole("button", { name: "Previous file", exact: true }).click()
  await expect(row("Price.swift")).toBeFocused()
  await expect(row("Other")).toHaveAttribute("aria-expanded", "false")
  expect(listings).toEqual([])

  await openFileLauncher(panel)
  await expect(row("Unchanged.swift")).toBeVisible()
  expect(listings).toEqual(["", "Added", "Added/Nested"])
})
