import { expect, test, type Page } from "@playwright/test"
import { IosReview } from "@opencode/schema/ios-review"
import { holdRoute } from "../utils/app"
import { mockIosReview, mockViewHierarchy } from "../utils/ios-review"
import { pinchTrackpad, webkitPinch } from "../utils/ios-viewport"
import { openSession } from "../utils/workspace"

async function openLayers(page: Page, bundleId: string) {
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  await panel.getByRole("button", { name: "3D View Hierarchy", exact: true }).click()
  await panel.getByText("Accessibility bounds", { exact: true }).click()
  await panel.getByLabel("App bundle ID").fill(bundleId)
  await panel.getByRole("button", { name: "Capture app layers", exact: true }).click()
  await expect(panel.getByText("UIKit view layers", { exact: true })).toBeVisible()

  return panel
}

async function foregroundFixture(page: Page) {
  await page.setViewportSize({ width: 1700, height: 1000 })
  const sessionID = "ses_stationlayers"
  await openSession(page, { name: "StationLayers", seed: { panes: { [sessionID]: { review: true } } } })
  await mockIosReview(page, sessionID)
  const fixture = await mockViewHierarchy(page, sessionID, { foregroundApp: true })
  const panel = page.getByRole("region", { name: "Simulator workspace" })

  return { ...fixture, panel, sessionID, launcher: page.getByRole("button", { name: /^iOS Simulator/ }) }
}

test("2D Inspect shows the foreground UIKit hierarchy on the captured screenshot", async ({ page }) => {
  const { panel, launcher, images, scene, sessionID, udid, bundleId, frontId } = await foregroundFixture(page)
  const layers = await holdRoute(page, "**/ios-simulator/view-scene", { method: "POST" })
  const screenshot = panel.getByRole("img", { name: "Simulator screenshot", exact: true })
  const hierarchy = panel.getByRole("region", { name: "View hierarchy", exact: true })

  try {
    await launcher.click()
    await expect(screenshot).toHaveAttribute("src", images.screen)
    await expect(screenshot).toHaveJSProperty("naturalWidth", scene.screen.width)
    await expect(hierarchy.getByRole("treeitem", { name: "Photos Button", exact: true })).toBeVisible()
    await expect
      .poll(() => layers.requests.map((request) => request.postDataJSON()))
      .toEqual([{ sessionID, udid, bundleId, includeTextures: false }])
  } finally {
    layers.release()
  }

  await expect(hierarchy.getByText("UIKit view hierarchy", { exact: true })).toBeVisible()
  await expect(hierarchy.getByRole("treeitem", { name: "Balance UIView", exact: true })).toBeVisible()
  await expect(panel.getByRole("button", { name: "3D View Hierarchy", exact: true })).toHaveAttribute(
    "aria-pressed",
    "false",
  )
  await expect(screenshot).toHaveAttribute("src", images.screen)
  await panel.getByRole("button", { name: "Review", exact: true }).click()
  await expect(hierarchy.getByRole("treeitem", { name: "Review UIButton", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  )
  const properties = panel.getByRole("region", { name: "Properties", exact: true })

  const identity = properties
    .getByRole("heading", { name: "View identity", exact: true })
    .locator("xpath=ancestor::section[1]")

  await expect(properties.getByRole("heading", { name: "Review", exact: true })).toBeVisible()
  await expect(identity.getByText(frontId, { exact: true })).toBeVisible()
  await properties.getByRole("button", { name: "Add review comment", exact: true }).click()
  const popup = page.getByRole("dialog", { name: "Review comment", exact: true })
  await expect(popup.getByRole("img", { name: /Review/ })).toHaveAttribute("src", images.front)
  const editor = popup.getByRole("textbox", { name: "Review comment", exact: true })
  await editor.fill("Keep the visible title.")
  const sent = page.waitForRequest("**/api/session/" + sessionID + "/prompt")
  await editor.press("ControlOrMeta+Enter")
  const { files, metadata } = (await sent).postDataJSON()
  expect(files).toEqual([expect.objectContaining({ uri: images.front, name: metadata.comments[0].imageName })])
  expect(layers.requests).toHaveLength(1)
})

test("UIKit review retains the measured target facts when editing a saved note", async ({ page }) => {
  const { launcher, panel, images } = await foregroundFixture(page)
  await launcher.click()
  await expect(panel.getByText("UIKit view hierarchy", { exact: true })).toBeVisible()
  await panel.getByRole("button", { name: "Review", exact: true }).click()
  await panel.getByRole("button", { name: "Add review comment", exact: true }).click()
  const note = "Check the Review button"
  for (const mode of ["Review comment", "Edit review comment"]) {
    const dialog = page.getByRole("dialog", { name: mode, exact: true })
    const preview =
      mode === "Review comment"
        ? dialog.getByRole("figure")
        : dialog.getByRole("region", { name: "Comment target", exact: true })
    await expect(preview.getByRole("img")).toHaveAttribute("src", images.front)
    for (const [label, value] of Object.entries({
      Size: "100 × 52 pt",
      Position: "X 30 pt · Y 102 pt",
      Screen: "160 × 256 pt",
      Source: "UIKit SDK",
      Class: "UIButton",
      Identifier: "demo.tile",
      "Hierarchy path": "root / 0 / 0 / 0",
    })) {
      await expect(preview.getByRole("term").filter({ hasText: label }).locator("+ dd")).toHaveText(value)
    }
    await expect(preview.getByText("Coverage", { exact: true })).toHaveCount(0)
    if (mode === "Review comment") {
      await dialog.getByRole("textbox").fill(note)
      await dialog.getByRole("button", { name: "Comment", exact: true }).click()
      await page.locator('[data-component="composer"]').getByText(note, { exact: true }).click()
    } else {
      await expect(dialog.getByRole("textbox")).toHaveValue(note)
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
    }
  }
})

test("opening 3D from a measured UIKit tree captures textures for that app", async ({ page }) => {
  const { panel, launcher, captures, sessionID, udid, bundleId } = await foregroundFixture(page)
  await launcher.click()
  await expect(panel.getByText("UIKit view hierarchy", { exact: true })).toBeVisible()
  await panel.getByRole("button", { name: "3D View Hierarchy", exact: true }).click()
  await expect(panel.locator('.sim-vd-plane[data-texture="true"]')).toHaveCount(3)
  expect(captures).toEqual([
    { sessionID, udid, bundleId, includeTextures: false },
    { sessionID, udid, bundleId },
  ])
})

test("3D trackpad pinch keeps a layer under the cursor and preserves ordinary wheel navigation", async ({ page }) => {
  const { panel, launcher, images } = await foregroundFixture(page)
  await launcher.click()
  await expect(panel.getByText("UIKit view hierarchy", { exact: true })).toBeVisible()
  await panel.getByRole("button", { name: "3D View Hierarchy", exact: true }).click()

  const stage = panel.getByRole("region", { name: "3D view hierarchy", exact: true })
  const layer = stage.locator(`img[src="${images.front}"]`)
  await expect(layer).toBeVisible()

  const bounds = () =>
    layer.evaluate((image) => {
      const { x, y, width } = image.getBoundingClientRect()

      return { x, y, width }
    })

  const before = await bounds()
  const anchor = { x: Math.round(before.x + before.width / 5), y: Math.round(before.y + 12) }

  async function expectScaleAtCursor(factor: number) {
    await expect.poll(async () => (await bounds()).width / before.width).toBeCloseTo(factor, 1)
    const after = await bounds()
    const scale = after.width / before.width
    expect(after.x + (anchor.x - before.x) * scale).toBeCloseTo(anchor.x, 0)
    expect(after.y + (anchor.y - before.y) * scale).toBeCloseTo(anchor.y, 0)
  }

  expect(await webkitPinch(page, anchor, [1.2, 1.5])).toEqual([true, true, true, true])
  await expectScaleAtCursor(1.5)
  expect(await pinchTrackpad(page, anchor, 1 / 1.5)).toBe(true)
  await expectScaleAtCursor(1)
  expect(await page.evaluate(() => window.visualViewport?.scale)).toBe(1)

  await page.mouse.move(anchor.x, anchor.y)
  await page.mouse.wheel(0, -100)
  await expectScaleAtCursor(Math.exp(0.2))
  const zoomed = await bounds()
  await page.mouse.wheel(36, 4)
  await expect.poll(async () => (await bounds()).x - zoomed.x).toBeCloseTo(-36, 0)
  expect((await bounds()).y - zoomed.y).toBeCloseTo(-4, 0)
})

test("2D Inspect keeps the accessibility screenshot and selection when foreground UIKit is unavailable", async ({
  page,
}) => {
  const { panel, launcher, images, connection, captures, bundleId, udid, sessionID } = await foregroundFixture(page)
  connection.available = false
  const unavailable = page.waitForResponse("**/ios-simulator/view-scene")
  await launcher.click()
  expect((await unavailable).status()).toBe(503)

  const hierarchy = panel.getByRole("region", { name: "View hierarchy", exact: true })
  await expect(hierarchy.getByText("Accessibility hierarchy", { exact: true })).toBeVisible()
  await expect(panel.getByRole("img", { name: "Simulator screenshot", exact: true })).toHaveAttribute(
    "src",
    images.screen,
  )
  await expect(hierarchy.getByRole("treeitem", { name: "Balance UIView", exact: true })).toHaveCount(0)
  await panel.getByRole("button", { name: "Photos", exact: true }).click()
  await expect(hierarchy.getByRole("treeitem", { name: "Photos Button", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  )
  const properties = panel.getByRole("region", { name: "Properties", exact: true })
  await expect(properties.getByRole("heading", { name: "Photos", exact: true })).toBeVisible()
  await expect(properties.getByRole("heading", { name: "Accessibility", exact: true })).toBeVisible()
  expect(captures).toEqual([{ sessionID, udid, bundleId, includeTextures: false }])
})

test("a native parent without a screen quad remains selectable above its projected child", async ({ page }, info) => {
  await page.setViewportSize({ width: 1700, height: 1000 })
  const sessionID = "ses_stationlayers"
  const prompts: string[] = []

  const { editor } = await openSession(page, {
    name: "StationLayers",
    seed: { panes: { [sessionID]: { review: true } } },
    onPrompt: (request) => prompts.push(request.sessionID),
  })

  await mockIosReview(page, sessionID)
  const { scene, bundleId, udid, images } = await mockViewHierarchy(page, sessionID)
  const [window, stack, button] = scene.nodes

  const parent = {
    ...stack,
    className: "UIStackView",
    identifier: "station.hidden.stack",
    label: "Platform stack",
    bounds: { x: 7, y: -3, width: 110, height: 42 },
    quad: undefined,
    hidden: true,
    effectivelyHidden: true,
    texture: { kind: "unavailable", reason: "View is hidden" },
  }

  const child = { ...button, identifier: "station.board", label: "Board train", effectivelyHidden: true }
  await page.route("**/ios-simulator/view-scene", (route) => {
    expect(route.request().postDataJSON()).toEqual({ sessionID, udid, bundleId })

    return route.fulfill({ json: { ...scene, nodes: [window, parent, child] } })
  })
  const lookups: Record<string, string>[] = []
  await page.route("**/ios-simulator/source-map?*", (route) => {
    lookups.push(Object.fromEntries(new URL(route.request().url()).searchParams))

    return route.fulfill({ json: { matches: [] } })
  })

  const panel = await openLayers(page, bundleId)

  const tree = panel.getByRole("tree", { name: "View hierarchy", exact: true })
  const row = tree.getByRole("treeitem", { name: /Platform stack UIStackView/ })
  const boarding = tree.getByRole("treeitem", { name: /Board train UIButton/ })
  const stage = panel.getByRole("region", { name: "3D view hierarchy", exact: true })
  const boardingImage = stage.locator(`img[src="${images.front}"]`)
  await expect(row).toBeVisible()
  await expect
    .poll(() =>
      tree
        .getByRole("treeitem")
        .evaluateAll((nodes) =>
          nodes.map((node) => [node.getAttribute("data-node-key"), node.getAttribute("aria-level")]),
        ),
    )
    .toEqual([
      ["root/0", "1"],
      ["root/0/0", "2"],
      ["root/0/0/0", "3"],
    ])
  await expect(boardingImage).toHaveCount(0)
  const filter = panel.getByRole("textbox", { name: "Filter by name, identifier or source file" })
  await filter.fill("station.hidden.stack")
  await expect(row).toBeVisible()
  await expect(boarding).toHaveCount(0)
  await filter.clear()
  await expect(boarding).toBeVisible()
  await row.click()
  await expect(row).toBeFocused()
  await expect(row).toHaveAttribute("aria-selected", "true")
  const properties = panel.getByRole("region", { name: "Properties", exact: true })

  const section = (name: string) =>
    properties.getByRole("heading", { name, exact: true }).locator("xpath=ancestor::section[1]")

  await expect(section("View identity")).toContainText("UIStackView")
  await expect
    .poll(() => lookups.find((query) => query.nativeInstanceId === parent.instanceId))
    .toMatchObject({
      sessionID,
      udid,
      bundleId,
      identifier: "",
      nativePath: "0/0",
      buildId: scene.buildId,
      runtimeSessionId: scene.runtimeSessionId,
    })
  await expect(section("Local bounds").getByRole("definition")).toHaveText(["7 pt", "-3 pt", "110 pt", "42 pt"])
  await expect(section("Screen frame").getByRole("definition")).toHaveText(["Screen frame unavailable"])

  await panel.getByRole("checkbox", { name: "Show hidden views" }).check()
  await expect(boardingImage).toBeVisible()
  await panel.getByRole("button", { name: "Focus subtree", exact: true }).click()
  await expect(stage.locator("[data-index]")).toHaveCount(1)
  await expect(boardingImage).toBeVisible()
  await expect(row).toHaveAttribute("aria-selected", "true")
  await expect(section("View identity")).toContainText("UIStackView")
  await panel.screenshot({ path: info.outputPath("native-unprojected-parent.png") })

  await properties.getByRole("button", { name: "Add review comment", exact: true }).click()
  const comment = page.getByRole("dialog", { name: "Review comment", exact: true })
  await expect(comment.getByRole("img")).toHaveCount(0)
  const note = "Check the stack's local content offset."
  await comment.getByRole("textbox", { name: "Review comment", exact: true }).fill(note)
  await comment.getByRole("button", { name: "Comment", exact: true }).click()
  const composer = page.locator('[data-component="composer"]').filter({ has: editor })
  await expect(composer.getByText(note, { exact: true })).toBeVisible()
  expect(prompts).toEqual([])
  const sent = page.waitForRequest("**/api/session/" + sessionID + "/prompt")
  await composer.getByRole("button", { name: "Send", exact: true }).click()
  const { text, metadata, files } = (await sent).postDataJSON()
  expect(files ?? []).toEqual([])
  expect(metadata.comments).toHaveLength(1)
  const [draft] = IosReview.composerDrafts(metadata.comments)
  expect(draft).toMatchObject({
    note,
    viewHierarchy: {
      kind: "sdk",
      instanceId: parent.instanceId,
      parentInstanceId: window.instanceId,
      className: "UIStackView",
      path: [0, 0],
      localBounds: parent.bounds,
      hidden: true,
      bundleId,
      buildId: scene.buildId,
      runtimeSessionId: scene.runtimeSessionId,
    },
  })
  expect(draft.viewHierarchy).not.toHaveProperty("frame")
  expect(draft.viewHierarchy).not.toHaveProperty("quad")
  expect(text).toContain("UIKit runtime path 0/0")
  expect(text).toContain("Screen frame unavailable")
  expect(text.split(note)).toHaveLength(2)
  await expect.poll(() => prompts).toEqual([sessionID])
})

test("search puts the matching native view beyond the first hundred ancestors in reach", async ({ page }, info) => {
  const sessionID = "ses_concourse"
  await openSession(page, { name: "Concourse", seed: { panes: { [sessionID]: { review: true } } } })
  await mockIosReview(page, sessionID)
  const { scene, bundleId } = await mockViewHierarchy(page, sessionID)
  const [window, container] = scene.nodes
  const nodes = [window]
  const identifier = "station.arrival.indicator"

  for (let depth = 1; depth <= 108; depth++) {
    const parent = nodes[depth - 1]
    const leaf = depth === 108
    nodes.push({
      ...container,
      instanceId: "stack-" + depth,
      parentId: parent.instanceId,
      path: [...parent.path, 0],
      className: leaf ? "UILabel" : "UIView",
      identifier: leaf ? identifier : "station.cradle." + depth,
      label: leaf ? "Arrival indicator" : "Cradle " + depth,
      bounds: leaf ? { x: 3, y: 4, width: 77, height: 19 } : container.bounds,
      texture: { kind: "unavailable", reason: "Wireframe fixture" },
    })
  }

  await page.route("**/ios-simulator/view-scene", (route) => route.fulfill({ json: { ...scene, nodes } }))
  await page.route("**/ios-simulator/source-map?*", (route) => route.fulfill({ json: { matches: [] } }))
  const panel = await openLayers(page, bundleId)
  const tree = panel.getByRole("tree", { name: "View hierarchy", exact: true })
  await expect(tree.getByRole("treeitem", { name: "Cards UIWindow", exact: true })).toBeVisible()
  const filter = panel.getByRole("textbox", { name: "Filter by name, identifier or source file" })
  await filter.fill(identifier)
  const result = tree.getByRole("treeitem", { name: "Arrival indicator UILabel", exact: true })
  await expect(result).toHaveAttribute("data-node-key", "root/" + nodes[108].path.join("/"))
  await expect(result).toBeInViewport()
  await expect(filter).toBeFocused()
  await expect(filter).toBeInViewport()
  await panel.screenshot({ path: info.outputPath("deep-search-result.png") })
  await result.click()
  await expect(result).toHaveAttribute("aria-selected", "true")
  const properties = panel.getByRole("region", { name: "Properties", exact: true })
  await expect(properties.getByRole("heading", { name: "Arrival indicator", exact: true })).toBeVisible()
  const identity = properties.getByRole("heading", { name: "View identity" }).locator("xpath=ancestor::section[1]")
  await expect(identity).toContainText("UILabel")
  await expect(identity).toContainText("stack-108")
  const bounds = properties.getByRole("heading", { name: "Local bounds" }).locator("xpath=ancestor::section[1]")
  await expect(bounds.getByRole("definition")).toHaveText(["3 pt", "4 pt", "77 pt", "19 pt"])
})
