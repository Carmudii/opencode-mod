import { expect, test, type Page } from "@playwright/test"
import { IosReview } from "@opencode/schema/ios-review"
import { mockReviewPhones } from "../utils/ios-review"
import { openSession } from "../utils/workspace"

const content = [0, 0, 0, 0, 0]
const labelPath = [...content, 1, 0]
const titlePath = [...content, 3, 1]
const titleFrames: [number, number, number, number][] = [
  [27, 78, 46, 28],
  [31, 82, 38, 20],
  [36, 87, 28, 11],
  [36, 87, 28, 11],
  [36, 87, 28, 11],
]
const deepPath = [1, 0, 0, 1, 0, 2, 0, 0]

function element(
  path: number[],
  identifier: string,
  label: string,
  [x, y, width, height]: [number, number, number, number],
  role = "",
) {
  return { path, identifier, label, role, x, y, width, height }
}

async function openHierarchy(page: Page) {
  const sessionID = "ses_hierarchyfixture"
  const prompts: string[] = []
  const { editor } = await openSession(page, {
    name: "HierarchyFixture",
    seed: { panes: { [sessionID]: { review: true } } },
    onPrompt: ({ sessionID }) => prompts.push(sessionID),
  })
  const image = await mockReviewPhones(page)
  // Full AX captures can omit roles, repeat the button title on a child, and expose each SwiftUI modifier separately.
  const elements = [
    element([0], "", "Demo", [0, 0, 100, 200]),
    element([...content, 0], "demo.badge", "Badge", [2, 12, 30, 15]),
    element([...content, 0, 0], "", "Badge", [4, 15, 22, 9]),
    element([...content, 1], "demo.sibling", "Review", [2, 30, 30, 15]),
    element(labelPath, "", "Review", [4, 33, 21, 9]),
    ...titleFrames.map((frame, i) => element([...content, 3, i], "demo.title", i === 4 ? "SwiftUI review" : "", frame)),
    element([...content, 4, 0], "demo.action", "More", [2, 118, 26, 14], "Button"),
    element([...content, 4, 1], "demo.action", "More", [40, 118, 26, 14], "Button"),
    element([...content, 4, 2], "demo.link", "More", [2, 140, 26, 14], "Link"),
    element(deepPath, "fixture.deep.element", "Nested indicator", [16, 2, 9, 4], "StaticText"),
  ]
  await page.route("**/ios-simulator/snapshot?*", (route) =>
    route.fulfill({ json: { image, width: 100, height: 200, hierarchyKind: "full", elements } }),
  )
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const hierarchy = panel.getByRole("region", { name: "View hierarchy" })
  const tree = hierarchy.getByRole("tree", { name: "View hierarchy" })
  const filter = hierarchy.getByRole("textbox", { name: "Filter by name, identifier or source file" })
  return { panel, hierarchy, tree, filter, editor, prompts, sessionID }
}

test("the focused hierarchy preserves each raw accessibility target through search, keyboard selection and a review", async ({
  page,
}) => {
  const { panel, hierarchy, tree, filter, editor, prompts, sessionID } = await openHierarchy(page)
  const viewport = panel.getByRole("region", { name: "Simulator image viewport" })
  const properties = panel.getByRole("region", { name: "Properties", exact: true })
  const row = (path: number[]) => tree.locator('[role="treeitem"][data-node-key="root/' + path.join("/") + '"]')
  const all = hierarchy.getByRole("button", { name: "Show all nodes", exact: true })
  const focused = hierarchy.getByRole("button", { name: "Show focused hierarchy", exact: true })
  const group = tree.getByRole("treeitem", { name: "SwiftUI review 5", exact: true })
  await expect(all).toBeVisible()
  await expect(row([...content, 0]).locator(".sim-node-identifier")).toHaveText("demo.badge")
  await expect(tree.getByRole("treeitem", { name: "Badge", exact: true })).toHaveCount(1)
  await expect(tree.getByRole("treeitem", { name: "Review", exact: true })).toHaveCount(1)
  await expect(tree.getByRole("treeitem", { name: "Container", exact: true })).toHaveCount(0)
  await expect(group).toHaveAttribute("aria-expanded", "false")
  await expect(group.locator(".sim-node-identifier")).toHaveText("demo.title")
  await expect(row(titlePath)).toHaveCount(0)

  const buttons = tree.getByRole("treeitem", { name: /^More Button/ })
  await expect(buttons).toHaveCount(2)
  await expect(buttons.locator(".sim-node-role")).toHaveText(["Button", "Button"])
  await expect(buttons.locator(".sim-node-path")).toHaveText(["#1 · 26 × 14 pt", "#2 · 26 × 14 pt"])
  await expect(tree.getByRole("treeitem", { name: "More Link", exact: true })).toHaveAccessibleDescription("demo.link")

  await all.click()
  await expect(focused).toBeVisible()
  await expect(tree.getByRole("treeitem", { name: "Badge", exact: true })).toHaveCount(2)
  await expect(row(labelPath)).toBeVisible()
  await expect(row(titlePath)).toBeVisible()
  await expect(row(content)).toHaveAccessibleName("Container")
  await focused.click()
  await expect(row(labelPath)).toHaveCount(0)
  await expect(row(deepPath)).toHaveCount(0)
  await tree.getByRole("treeitem", { name: "More Link", exact: true }).press("Enter")
  await filter.fill("fixture.deep.element")
  await expect(filter).toHaveValue("fixture.deep.element")
  await expect(row(deepPath)).toBeVisible()
  await expect(row(deepPath)).toHaveAccessibleName("Nested indicator StaticText")
  await expect(row(deepPath.slice(0, -1))).toBeVisible()
  await expect(row([...content, 0])).toHaveCount(0)
  await filter.fill("root/" + labelPath.join("/"))
  await expect(row(labelPath)).toBeVisible()
  await row(labelPath).press("Enter")
  await expect(row(labelPath)).toHaveAttribute("aria-selected", "true")
  await filter.fill("")
  await expect(row(labelPath)).toHaveAttribute("aria-selected", "true")
  await expect(viewport.getByRole("button", { name: "Review", exact: true, pressed: true })).toBeVisible()

  await group.focus()
  await group.press("ArrowRight")
  await expect(group).toHaveAttribute("aria-expanded", "true")
  await group.press("ArrowRight")
  const first = row([...content, 3, 0])
  await expect(first).toBeFocused()
  await first.press("ArrowDown")
  const member = row(titlePath)
  await expect(member).toBeFocused()
  await member.press("Enter")
  await expect(member).toHaveAttribute("aria-selected", "true")
  await expect(properties.getByRole("heading", { name: "demo.title", exact: true })).toBeVisible()
  const hit = viewport.getByRole("button", { name: "demo.title", exact: true, pressed: true })
  // The inner text occupies the center. The padded edge belongs to this specific modifier's original AX frame.
  await hit.click({ button: "right", position: { x: 2, y: 2 } })
  const comment = page.getByRole("dialog", { name: "Review comment", exact: true })
  const note = "Adjust only this title frame."
  await comment.getByRole("textbox", { name: "Review comment" }).fill(note)
  await comment.getByRole("button", { name: "Comment", exact: true }).click()
  const composer = page.locator('[data-component="composer"]').filter({ has: editor })
  const cards = composer.locator('[data-component="attachment-card"]')
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText(note)
  expect(prompts).toEqual([])
  const sent = page.waitForRequest("**/api/session/" + sessionID + "/prompt")
  await composer.getByRole("button", { name: "Send", exact: true }).click()
  const { metadata, text } = (await sent).postDataJSON()
  expect(metadata.comments).toHaveLength(1)
  const [draft] = IosReview.composerDrafts(metadata.comments)
  expect(draft).toMatchObject({
    note,
    identifier: "demo.title",
    udid: "a",
    accessibilityPath: { kind: "full", path: titlePath },
  })
  expect(JSON.parse(draft.properties!).ax).toMatchObject({
    path: titlePath,
    frame: { x: 31, y: 82, width: 38, height: 20 },
  })
  expect(text.split(note)).toHaveLength(2)
  await expect.poll(() => prompts).toEqual([sessionID])
  await expect(cards).toHaveCount(0)
})

test("keyboard navigation survives a folded AX label disappearing and a whitespace-only filter", async ({ page }) => {
  const { panel, tree, filter } = await openHierarchy(page)
  const child = tree.locator('[data-node-key="root/0/0/0/0/0/0/0"]')
  const review = tree.getByRole("treeitem", { name: "Review", exact: true })
  const group = tree.getByRole("treeitem", { name: "SwiftUI review 5", exact: true })
  await expect(review).toBeVisible()
  await expect(child).toHaveCount(0)
  const image = await panel.getByRole("img", { name: "Simulator screenshot" }).boundingBox()
  if (!image) throw new Error("Missing simulator screenshot")
  // The label is smaller than its control. Select it on the image to reveal its original tree row.
  await page.mouse.click(image.x + (15 * image.width) / 100, image.y + (19 * image.height) / 200)
  await expect(child).toHaveAttribute("aria-selected", "true")
  await child.focus()
  await page.keyboard.press("ArrowDown")
  await expect(review).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(review).toHaveAttribute("aria-selected", "true")
  await expect(child).toHaveCount(0)
  // Dispatch to the page so the test never refocuses a replacement row on the user's behalf.
  await page.keyboard.press("ArrowDown")
  await expect(group).toBeFocused()

  await filter.fill("   ")
  await group.focus()
  await page.keyboard.press("ArrowRight")
  await expect(group).toHaveAttribute("aria-expanded", "true")
  await page.keyboard.press("ArrowLeft")
  await expect(group).toHaveAttribute("aria-expanded", "false")
})

for (const theme of ["light", "dark"] as const) {
  test(`the ${theme} hierarchy filter has gutters in a narrow desktop pane and the mobile drawer`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 1280, height: 850 })
    await page.emulateMedia({ colorScheme: theme })
    const { panel, hierarchy, tree, filter } = await openHierarchy(page)
    const field = hierarchy
      .locator('[data-slot="input-wrapper"]')
      .filter({ has: page.getByRole("textbox", { name: "Filter by name, identifier or source file" }) })
    async function checkGutters(view: "desktop" | "drawer") {
      await expect(tree.getByRole("treeitem", { name: "Demo", exact: true })).toBeVisible()
      await expect(field).toBeInViewport()
      const side = await hierarchy.boundingBox()
      const box = await field.boundingBox()
      if (!side || !box) throw new Error("Missing visible hierarchy search field")
      expect(box.x - side.x).toBeGreaterThanOrEqual(10)
      expect(side.x + side.width - box.x - box.width).toBeGreaterThanOrEqual(10)
      await expect(filter).toHaveAttribute("placeholder", "Filter elements")
      await hierarchy.screenshot({ path: info.outputPath(view + "-" + theme + ".png") })
    }
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", theme)
    await expect(panel.getByRole("region", { name: "Properties", exact: true })).toBeVisible()
    await checkGutters("desktop")
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole("tab", { name: "More...", exact: true }).click()
    await page
      .getByRole("dialog", { name: "More options" })
      .getByRole("button", { name: /^iOS Simulator/ })
      .click()
    await panel.getByRole("button", { name: "Hierarchy", exact: true }).click()
    await expect(panel.getByRole("region", { name: "Properties", exact: true })).toBeHidden()
    await checkGutters("drawer")
  })
}
