import { expectSimulatorError } from "../utils/ios-toast"
import { expect, test, type Page } from "@playwright/test"
import { holdRoute } from "../utils/app"
import { mockIosReview, mockViewHierarchy } from "../utils/ios-review"
import { openSession } from "../utils/workspace"

async function openScene(page: Page) {
  const sessionID = "ses_scenelifecycle"
  await openSession(page, { name: "SceneLifecycle", seed: { panes: { [sessionID]: { review: true } } } })
  await mockIosReview(page, sessionID)
  const fixture = await mockViewHierarchy(page, sessionID)
  const side = page.locator("#review-panel")
  const add = side.getByRole("button", { name: "Add tab", exact: true })
  const launcher = side.getByRole("button", { name: /^iOS Simulator/ })
  await side.getByRole("button", { name: /^Review/ }).click()
  await add.click()
  await launcher.click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  await panel.getByRole("button", { name: "3D View Hierarchy", exact: true }).click()
  await panel.getByText("Accessibility bounds", { exact: true }).click()
  const capture = panel.getByRole("button", { name: "Capture app layers", exact: true })
  const bundle = panel.locator(".sim-layer-source").getByLabel("App bundle ID")
  await bundle.fill(fixture.bundleId)
  await capture.click()
  const stage = panel.getByRole("region", { name: "3D view hierarchy", exact: true })
  await expect(stage.locator('[data-texture="true"]')).toHaveCount(3)

  return { ...fixture, panel, stage, capture, bundle, add, launcher, side, sessionID }
}

test("a project relaunch replaces the manual layer bundle on the same simulator", async ({ page }) => {
  const { panel, stage, scene, bundle, udid, sessionID } = await openScene(page)
  const next = "com.example.relaunched"
  const requested: string[] = []
  await page.route("**/ios-simulator/view-scene", (route) => {
    const body = route.request().postDataJSON()
    expect(body).toMatchObject({ sessionID, udid })
    requested.push(body.bundleId)

    return route.fulfill({
      json: {
        ...scene,
        bundleId: body.bundleId,
        nodes: body.bundleId === next ? scene.nodes.slice(0, 1) : scene.nodes,
      },
    })
  })
  await page.route("**/ios-project/run", (route) => {
    const { command } = route.request().postDataJSON()

    if (command.action === "discover")
      return route.fulfill({
        json: {
          log: "",
          projects: ["Demo.xcodeproj"],
          devices: [{ udid, name: "Phone", runtime: "iOS-18-6", state: "Booted" }],
        },
      })

    if (command.action === "schemes") return route.fulfill({ json: { log: "", schemes: ["Demo"] } })
    expect(command).toMatchObject({ action: "relaunch", udid, scheme: "Demo" })

    return route.fulfill({ json: { log: "Launched", bundleId: next } })
  })
  await panel.getByRole("button", { name: "Tools", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Tools" })
  await dialog.getByText("Project and build", { exact: true }).click()
  const project = dialog.getByRole("region", { name: "Xcode project" })
  await project.getByRole("button", { name: "Discover projects and simulators" }).click()
  await project.getByLabel("Xcode project", { exact: true }).selectOption("Demo.xcodeproj")
  await project.getByLabel("Project simulator").selectOption(udid)
  await project.getByRole("button", { name: "relaunch", exact: true }).click()
  await expect.poll(() => requested.at(-1)).toBe(next)
  await page.keyboard.press("Escape")
  await expect(stage.locator('[data-texture="true"]')).toHaveCount(1)
  await expect(bundle).toHaveValue(next)
})

test("an expired native inspection requests full 2D geometry only after app layers fail", async ({ page }) => {
  await page.clock.install()
  const { panel, connection, side, add, launcher } = await openScene(page)
  const tab = side.getByRole("tab", { name: "iOS Simulator", exact: true })
  await tab.locator("..").getByRole("button", { name: "Close tab", exact: true }).click()
  await expect(side.getByRole("tab", { name: "Review", exact: true })).toHaveAttribute("aria-selected", "true")
  await page.clock.fastForward(6_000)
  const native = await holdRoute(page, "**/ios-simulator/view-scene")
  const fallback = await holdRoute(page, "**/ios-simulator/snapshot?*")

  try {
    await add.click()
    await launcher.click()
    await native.arrived
    await expect(panel.getByRole("button", { name: "3D View Hierarchy" })).toHaveAttribute("aria-pressed", "true")
    expect(fallback.requests).toHaveLength(0)
    connection.available = false
    native.release()
    const request = await fallback.arrived
    expect(new URL(request.url()).searchParams.get("detail")).toBe("full")
    fallback.release()
    await expectSimulatorError(panel, "App layers unavailable")
    await expect(panel.getByRole("treeitem", { name: /Photos/ })).toBeVisible()
    expect(fallback.requests).toHaveLength(1)
  } finally {
    native.release()
    fallback.release()
  }
})

test("reopening after a failed native recapture retries before restoring textured layers", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") })
  await page.clock.pauseAt(new Date("2026-01-01T12:00:00Z"))
  const { panel, stage, capture, side, add, launcher, images, connection } = await openScene(page)
  connection.available = false
  await capture.click()
  await expectSimulatorError(panel, "App layers unavailable")
  await expect(stage.locator(".sim-vd-reference")).toHaveAttribute("src", images.screen)
  const tab = side.getByRole("tab", { name: "iOS Simulator", exact: true })
  await tab.locator("..").getByRole("button", { name: "Close tab", exact: true }).click()
  await expect(tab).toHaveCount(0)
  const release = Promise.withResolvers<void>()
  let retry = false
  connection.available = true
  await page.route("**/ios-simulator/view-scene", async (route) => {
    retry = true
    await release.promise
    await route.fallback()
  })

  try {
    await add.click()
    await launcher.click()
    await expect.poll(() => retry).toBe(true)
    await expect(stage.locator(".sim-vd-reference")).toHaveAttribute("src", images.screen)
    await expect(stage.locator('[data-texture="true"]')).toHaveCount(0)
  } finally {
    release.resolve()
  }

  await expect(stage.locator('[data-texture="true"]')).toHaveCount(3)
})

test("a replacement capture clears focused subtree indices", async ({ page }) => {
  const { panel, stage, capture, scene } = await openScene(page)
  const tree = panel.getByRole("tree", { name: "View hierarchy" })
  await tree.getByRole("treeitem", { name: /^Review UIButton/ }).click()
  await panel.getByRole("button", { name: "Focus subtree", exact: true }).click()
  await expect(stage.locator(".sim-vd-plane")).toHaveCount(1)
  await page.route("**/ios-simulator/view-scene", (route) =>
    route.fulfill({
      json: { ...scene, runtimeSessionId: "68f4d992-03d1-4d9a-bc3d-7e04d495d151", nodes: scene.nodes.slice(0, 2) },
    }),
  )
  await capture.click()
  await expect(stage.locator(".sim-vd-plane")).toHaveCount(2)
  await expect(panel.getByRole("button", { name: "Show entire hierarchy", exact: true })).toHaveCount(0)
  await expect(stage).not.toHaveAttribute("data-selected-index", /\d+/)
})
