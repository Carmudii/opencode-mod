import { expectSimulatorError } from "../utils/ios-toast"
import { expect, test, type Page } from "@playwright/test"
import { holdRoute, REMOTE_SERVER, seed, SERVER, session, sessionHref, tabKey } from "../utils/app"
import { mockIosReview, mockReviewPhones, mockViewHierarchy, openInteractScreen } from "../utils/ios-review"
import { pinchTrackpad, webkitPinch } from "../utils/ios-viewport"
import { mockRemoteServer, openSession } from "../utils/workspace"

test.use({ hasTouch: true })

for (const scheme of ["dark", "light"] as const) {
  test(`simulator viewport adapts in ${scheme} mode`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme })
    await openSession(page, { name: "Canvas", seed: { panes: { ses_canvas: { review: true } } } })
    await page.route("**/ios-simulator/devices", (route) =>
      route.fulfill({ json: { devices: [{ udid: "phone", name: "iPhone 16" }] } }),
    )
    const captures: (string | null)[] = []
    await page.route("**/ios-simulator/snapshot?*", (route) => {
      captures.push(new URL(route.request().url()).searchParams.get("detail"))

      return route.fulfill({
        json: {
          image:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAYkAAANUAQMAAAB8LEMmAAAABlBMVEVBT17I0+AFsWRTAAAATUlEQVR42u3LsQkAAAgDsP7/tF7g4CIIyZ4EAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA4EStKYqiKMrjAgAAAAAAwKwBzjvPhWlKa5EAAAAASUVORK5CYII=",
          width: 393,
          height: 852,
          hierarchyKind: "full",
          runtime: "iOS 18.6",
          elements: [
            { identifier: "screen", label: "Home", role: "Window", path: [], x: 0, y: 0, width: 393, height: 852 },
            {
              identifier: "parent",
              label: "Search area",
              role: "Group",
              path: [1],
              x: 110,
              y: 665,
              width: 170,
              height: 90,
            },
            {
              identifier: "target",
              label: "Search",
              role: "Button",
              path: [1, 0, 2],
              x: 140,
              y: 690,
              width: 110,
              height: 35,
            },
            ...Array.from({ length: 130 }, (_, index) => ({
              identifier: "row-" + index,
              label: "Result " + (index + 1),
              role: "StaticText",
              path: [index + 2],
              x: 4,
              y: (index - 1) * 6 - 2,
              width: 90,
              height: 5,
            })),
          ],
        },
      })
    })

    const liveImage = await page.evaluate(() => {
      const canvas = document.createElement("canvas")
      canvas.width = 393
      canvas.height = 852

      return canvas.toDataURL("image/jpeg")
    })

    await page.route("**/ios-simulator/frame?*", (route) =>
      route.fulfill({
        json: {
          image: liveImage,
          pixelWidth: 393,
          pixelHeight: 852,
          logicalWidth: 393,
          logicalHeight: 852,
          capturedAt: new Date().toISOString(),
        },
      }),
    )
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    const panel = page.getByRole("region", { name: "Simulator workspace" })
    const viewport = panel.getByRole("region", { name: "Simulator image viewport" })
    const hierarchy = panel.getByRole("region", { name: "View hierarchy" })
    const properties = panel.getByRole("region", { name: "Properties", exact: true })
    const target = viewport.getByRole("button", { name: "Search", exact: true })
    await expect(target).toBeVisible()
    await expect(viewport.getByRole("button", { name: "Result 1", exact: true })).toHaveCount(0)
    await expect(viewport.getByRole("button", { name: "Result 2", exact: true })).toBeInViewport()
    await hierarchy.getByRole("treeitem", { name: "Result 1 StaticText", exact: true }).click()
    await expect(properties.getByRole("heading", { name: "Result 1", exact: true })).toBeVisible()
    await expect(viewport.getByRole("button", { name: "Home", exact: true })).toHaveAttribute("tabindex", "0")
    await target.hover()
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", scheme)
    await expect(target).toHaveCSS("position", "absolute")
    const parent = panel.locator(".sim-parent-outline")
    await expect(panel.getByText("Button · Search", { exact: true })).toHaveCount(0)
    await expect(
      panel.getByRole("group", { name: "Image zoom and pan" }).getByRole("button", { name: "Reset image zoom" }),
    ).toHaveText("100%")
    await expect(parent).toHaveCSS("pointer-events", "none")
    const group = panel.getByRole("button", { name: "Search area", exact: true })
    expect(await parent.boundingBox()).toEqual(await group.boundingBox())
    await panel.getByRole("button", { name: "Inspect", exact: true }).hover()
    await target.focus()
    await expect(target).toBeFocused()
    await expect(parent).toBeVisible()
    await target.click()
    await expect(properties.getByRole("heading", { name: "Search", exact: true })).toBeVisible()

    const bounds = properties
      .getByRole("heading", { name: "Bounds", exact: true })
      .locator("xpath=ancestor::section[1]")

    await expect(bounds.getByRole("definition")).toHaveText(["140 pt", "690 pt", "110 pt", "35 pt"])
    await expect(panel.getByText("UDID", { exact: true })).toBeHidden()
    await expect(hierarchy).toBeInViewport()
    await expect(properties).toBeInViewport()
    const left = await hierarchy.boundingBox()
    const middle = await viewport.boundingBox()
    const right = await properties.boundingBox()
    if (!left || !middle || !right) throw new Error("Missing inspector column")
    expect(left.x + left.width).toBeLessThanOrEqual(middle.x + 1)
    expect(middle.x + middle.width).toBeLessThanOrEqual(right.x + 1)
    await expect.poll(() => panel.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
    const searchRow = hierarchy.getByRole("treeitem", { name: /Search Button/ })
    await expect(searchRow).toHaveAttribute("aria-selected", "true")
    const lastRow = hierarchy.getByRole("treeitem", { name: "Result 130 StaticText", exact: true })
    await searchRow.press("End")
    await expect(lastRow).toBeFocused()
    await expect(lastRow).toBeInViewport()
    await expect(lastRow).toHaveAttribute("data-node-key", "root/131")
    await expect(hierarchy.getByRole("button", { name: "Show more elements" })).toHaveCount(0)
    expect(await viewport.boundingBox()).toEqual(middle)
    await lastRow.press("Home")
    const home = hierarchy.getByRole("treeitem", { name: "Home Window", exact: true })
    await expect(home).toBeFocused()
    await home.hover()
    await page.mouse.wheel(0, 20_000)
    await expect(lastRow).toBeInViewport()
    await lastRow.press("Enter")
    await expect(viewport.getByRole("button", { name: "Result 130", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    await target.click()
    await expect(searchRow).toBeInViewport()
    expect(captures).toEqual(["full"])
    await panel.screenshot({ path: info.outputPath("wide.png") })
    await target.click({ button: "right" })
    const popup = page.getByRole("dialog", { name: "Review comment" })
    await expect(popup.getByRole("textbox", { name: "Review comment", exact: true })).toBeFocused()
    await page.keyboard.press("Escape")
    await expect(popup).toBeHidden()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.getByRole("tablist", { name: "Session view" })).toBeVisible()
    await page.getByRole("tab", { name: "More...", exact: true }).click()
    await page
      .getByRole("dialog", { name: "More options" })
      .getByRole("button", { name: /^iOS Simulator/ })
      .click()

    await expect(panel).toBeVisible()
    await expect.poll(() => panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)

    const treeButton = panel.getByRole("button", { name: "Hierarchy", exact: true })
    const detailsButton = panel.getByRole("button", { name: "Properties", exact: true })
    await treeButton.tap()
    await expect(hierarchy).toBeVisible()
    await expect(properties).toBeHidden()
    await treeButton.tap()
    await expect(target).toHaveAttribute("aria-pressed", "true")
    await target.tap()
    await expect(target).toHaveAttribute("aria-pressed", "false")
    await target.tap()
    await expect(target).toHaveAttribute("aria-pressed", "true")
    await detailsButton.tap()
    await expect(properties).toBeVisible()
    await expect(hierarchy).toBeHidden()
    await expect(panel.getByRole("heading", { name: "Search", exact: true })).toBeVisible()
    await detailsButton.tap()
    const device = panel.getByRole("button", { name: /^Simulator device/ })
    const tabs = page.getByRole("tablist", { name: "Session view" })
    await expect
      .poll(
        async () => (await device.boundingBox())!.y - (await tabs.evaluate((el) => el.getBoundingClientRect().bottom)),
      )
      .toBeGreaterThanOrEqual(0)
    await device.focus()
    await device.press("Enter")
    await expect(page.getByRole("option", { name: "iPhone 16" })).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(device).toBeFocused()
    await target.focus()
    await expect(target).toBeFocused()
    await expect(panel.getByText("x 140, y 690 · 110 × 35 pt", { exact: true })).toHaveCount(0)
    await expect.poll(() => panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath("inspect-narrow.png") })

    const inspection = panel.getByRole("img", { name: "Simulator screenshot" })
    const reset = panel.getByRole("button", { name: "Reset image zoom" })
    await expect(reset).toHaveText("100%")
    const before = await inspection.boundingBox()
    const area = await viewport.boundingBox()

    if (!before || !area) throw new Error("Missing fitted inspection")
    const point = { x: Math.round(before.x + before.width * 0.62), y: Math.round(before.y + before.height * 0.4) }
    const u = (point.x - before.x) / before.width
    const v = (point.y - before.y) / before.height

    const anchorDrift = async () => {
      const after = await inspection.boundingBox()

      if (!after) throw new Error("Missing pinched inspection")

      return Math.max(Math.abs(after.x + u * after.width - point.x), Math.abs(after.y + v * after.height - point.y))
    }

    const steps = [1.1, 1.4, 1.9, 2.4, 3]
    expect(await webkitPinch(page, point, steps)).toEqual(Array(steps.length + 2).fill(true))
    await expect(reset).toHaveText("300%")
    expect(before.width * 3).toBeGreaterThan(area.width)
    expect(before.height * 3).toBeGreaterThan(area.height)
    await expect.poll(anchorDrift).toBeLessThanOrEqual(2)
    expect(await pinchTrackpad(page, point, 1.15)).toBe(true)
    await expect(reset).not.toHaveText("300%")
    await expect.poll(anchorDrift).toBeLessThanOrEqual(2)
    const pan = panel.getByRole("button", { name: "Pan", exact: true })
    await pan.click()
    await expect(pan).toHaveAttribute("aria-pressed", "true")

    const inFlight = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const frames: (string | null)[] = []
    let holdNextFrame = false
    await page.route("**/ios-simulator/frame?*", async (route) => {
      frames.push(new URL(route.request().url()).searchParams.get("mode"))
      if (holdNextFrame) {
        inFlight.resolve()
        await release.promise
      }

      await route.fulfill({
        json: {
          image: liveImage,
          pixelWidth: 393,
          pixelHeight: 852,
          logicalWidth: 393,
          logicalHeight: 852,
          capturedAt: "2026-11-29T00:00:00Z",
        },
      })
    })
    await page.route("**/ios-simulator/capabilities?*", (route) =>
      route.fulfill({ json: { capabilities: { frame: true } } }),
    )
    await page.route("**/ios-simulator/action", (route) => route.fulfill({ json: { ok: true } }))
    await panel.getByRole("button", { name: "Interact", exact: true }).tap()
    await expect(panel.getByRole("img", { name: "Simulator screenshot" })).toHaveAttribute("src", liveImage)
    await expect(panel.getByRole("region", { name: "Control simulator screen" })).toHaveAttribute(
      "aria-disabled",
      "false",
    )
    const sent = page.waitForRequest("**/ios-simulator/action")
    await panel.getByRole("region", { name: "Control simulator screen" }).tap()
    const body = (await sent).postDataJSON()
    expect(body.udid).toBe("phone")
    expect(body.action.type).toBe("tap")
    expect(Math.abs(body.action.x - 393 / 2)).toBeLessThan(2)
    expect(Math.abs(body.action.y - 852 / 2)).toBeLessThan(2)
    await expect(reset).toHaveText("100%")
    const zoom = panel.getByRole("button", { name: "Zoom in" })
    await expect(pan).toHaveAttribute("aria-pressed", "false")
    await zoom.click()
    await zoom.click()
    await zoom.click()
    await panel.getByRole("button", { name: "Pan", exact: true }).click()

    const panBounds = await viewport.boundingBox()

    if (!panBounds) throw new Error("Missing pan viewport")
    const startX = panBounds.x + panBounds.width / 2
    const startY = panBounds.y + panBounds.height / 2
    await page.mouse.move(startX, startY)
    await page.mouse.down()
    await page.mouse.move(startX - 60, startY - 90)
    await page.mouse.up()
    const scroll = await viewport.evaluate((el) => [el.scrollLeft, el.scrollTop])
    expect(scroll[0]).toBeGreaterThan(0)
    expect(scroll[1]).toBeGreaterThan(0)
    await panel.getByRole("button", { name: "Pan", exact: true }).click()
    const image = panel.getByRole("img", { name: "Simulator screenshot" })
    const rect = await image.boundingBox()
    const clip = await viewport.boundingBox()

    if (!rect || !clip) throw new Error("Missing zoomed simulator bounds")
    const x = clip.x + clip.width * 0.37
    const y = clip.y + clip.height * 0.62
    const hit = page.waitForRequest("**/ios-simulator/action")
    await page.touchscreen.tap(x, y)
    const result = (await hit).postDataJSON()
    expect(Math.abs(result.action.x - ((x - rect.x) * 393) / rect.width)).toBeLessThan(2)
    expect(Math.abs(result.action.y - ((y - rect.y) * 852) / rect.height)).toBeLessThan(2)
    await panel.getByRole("button", { name: "Reset image zoom" }).click()
    await expect(viewport).toHaveJSProperty("scrollLeft", 0)
    await expect(viewport).toHaveJSProperty("scrollTop", 0)
    holdNextFrame = true
    await inFlight.promise
    const framesAtSwitch = frames.length
    await panel.getByRole("button", { name: "Inspect", exact: true }).tap()
    release.resolve()
    await expect(panel.getByRole("img", { name: "Simulator screenshot" })).toHaveAttribute("src", /^data:image\/png/)
    await expect(reset).toHaveText("100%")
    const framesAtCapture = frames.length
    await panel.getByRole("button", { name: "Tools", exact: true }).click()
    const tools = page.getByRole("dialog", { name: "Tools" })
    await expect(tools.getByText("Project and build", { exact: true })).toBeVisible()
    await expect(tools.getByText("System controls", { exact: true })).toBeVisible()
    await tools.getByRole("button", { name: "Select region", exact: true }).click()
    const region = panel.getByRole("button", { name: "Select screen region" })
    await region.focus()
    await region.press("Enter")
    await region.press("Shift+ArrowRight")
    await region.press("Shift+ArrowDown")
    await region.press("Enter")
    await expect(popup.getByLabel("Review comment")).toBeEditable()
    await expect(popup.getByRole("textbox", { name: "Review comment" })).toBeInViewport()
    await page.screenshot({ path: info.outputPath("narrow.png") })
    await popup.getByLabel("Review comment", { exact: true }).fill("Check the selected region")
    await popup.getByRole("button", { name: "Comment", exact: true }).tap()
    await expect(popup).toBeHidden()
    await tabs.getByRole("tab", { name: "Session", exact: true }).tap()
    const card = page
      .locator('[data-component="composer-attachments"] [data-component="attachment-card"]')
      .filter({ hasText: "Check the selected region" })
    await expect(card).toContainText("Screen region · 10 × 10 pt")
    expect(frames.slice(framesAtSwitch)).not.toContain("calibrated")
    expect(frames).toHaveLength(framesAtCapture)
  })
}

test("tapping the simulator on mobile leaves host text entry to the explicit field", async ({ page }) => {
  const phone = await openInteractScreen(page)

  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole("tab", { name: "More...", exact: true }).tap()
    await page
      .getByRole("dialog", { name: "More options" })
      .getByRole("button", { name: /^iOS Simulator/ })
      .tap()
    await expect(phone.screen).toHaveAttribute("aria-disabled", "false")
    await phone.play()
    await phone.screen.tap()
    await expect.poll(() => phone.pointers.map((packet) => packet.phase)).toEqual(["down", "up"])
    await expect(phone.screen).toBeFocused()

    const requestsKeyboard = await phone.screen.evaluate(
      (el) => el instanceof HTMLElement && el.isContentEditable && el.inputMode !== "none",
    )

    expect(requestsKeyboard).toBe(false)

    const field = phone.panel.getByRole("textbox", { name: "Text for simulator" })
    await field.tap()
    await expect(field).toBeFocused()
    await expect(field).toBeEditable()
    await expect(field).not.toHaveAttribute("inputmode", "none")
    await page.keyboard.insertText("Route 8")
    await expect(field).toHaveValue("Route 8")
    expect(phone.actions).toEqual([])
    await phone.panel.getByRole("button", { name: "Send", exact: true }).tap()
    await expect.poll(() => phone.actions).toEqual([{ type: "inputText", text: "Route 8" }])
    expect(phone.prompts).toEqual([])
  } finally {
    phone.close()
  }
})

test("Interact paints JPEG independently of a pending or failed inspection", async ({ page }) => {
  await openSession(page, { name: "Frame", seed: { panes: { ses_frame: { review: true } } } })
  const started = Promise.withResolvers<void>()
  const reject = Promise.withResolvers<void>()
  const jpeg = await page.evaluate(() => document.createElement("canvas").toDataURL("image/jpeg"))
  let measured = false
  let rotated = false
  let hold = false
  const pendingFrame = Promise.withResolvers<void>()
  const releaseFrame = Promise.withResolvers<void>()
  let actions = 0
  await page.route("**/ios-simulator/action", (route) => {
    actions++

    return route.fulfill({ json: { ok: true } })
  })
  await page.route("**/ios-simulator/devices", (route) =>
    route.fulfill({
      json: {
        devices: [
          { udid: "frame", name: "Phone" },
          { udid: "other", name: "Other phone" },
        ],
      },
    }),
  )
  await page.route("**/ios-simulator/capabilities?*", (route) =>
    route.fulfill({ json: { capabilities: { frame: true } } }),
  )
  await page.route("**/ios-simulator/frame?*", async (route) => {
    const original = new URL(route.request().url()).searchParams.get("udid") === "frame"

    if (hold && original) {
      pendingFrame.resolve()
      await releaseFrame.promise
    }

    await route.fulfill({
      json: {
        image: jpeg,
        pixelWidth: 300,
        pixelHeight: 150,
        capturedAt: new Date().toISOString(),
        ...(original && measured && { logicalWidth: rotated ? 50 : 100, logicalHeight: rotated ? 100 : 50 }),
      },
    })
  })
  await page.route("**/ios-simulator/snapshot?*", async (route) => {
    started.resolve()
    await reject.promise
    await route.fulfill({ status: 503, json: { message: "AX unavailable" } })
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const shot = panel.getByRole("img", { name: "Simulator screenshot" })
  await started.promise
  await expect(shot).toHaveAttribute("src", jpeg)
  await panel.getByRole("button", { name: "Interact", exact: true }).click()
  await expect(shot).toHaveAttribute("src", jpeg)
  const surface = panel.getByRole("region", { name: "Control simulator screen" })
  await expect(surface).toHaveAttribute("aria-disabled", "true")
  measured = true
  await expect(surface).toHaveAttribute("aria-disabled", "false")
  rotated = true
  await expect(surface).toHaveAttribute("aria-disabled", "true")
  await panel.getByRole("button", { name: "Inspect", exact: true }).click()
  await started.promise
  await panel.getByRole("button", { name: "Interact", exact: true }).click()
  await expect(shot).toHaveAttribute("src", jpeg)
  reject.resolve()
  await panel.getByRole("button", { name: "Inspect", exact: true }).click()
  const warning = await expectSimulatorError(panel, "AX unavailable")
  await panel.getByRole("button", { name: "Interact", exact: true }).click()
  await expect(warning).toHaveCount(0)
  await expect(shot).toHaveAttribute("src", jpeg)
  hold = true
  rotated = false
  await pendingFrame.promise
  await panel.getByRole("button", { name: /^Simulator device/ }).click()
  await page.getByRole("option", { name: "Other phone" }).click()
  await expect(shot).toHaveAttribute("src", jpeg)
  releaseFrame.resolve()
  await expect(surface).toHaveAttribute("aria-disabled", "true")
  const bounds = await surface.boundingBox()

  if (!bounds) throw new Error("Missing gesture surface")
  await page.touchscreen.tap(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
  expect(actions).toBe(0)
})

test("Rotate device refreshes geometry before the next landscape tap", async ({ page }) => {
  await openSession(page, { name: "Rotate", seed: { panes: { ses_rotate: { review: true } } } })

  const frames = await page.evaluate(() =>
    [false, true].map((landscape) => {
      const canvas = document.createElement("canvas")
      canvas.width = landscape ? 400 : 200
      canvas.height = landscape ? 200 : 400

      return {
        image: canvas.toDataURL("image/jpeg"),
        pixelWidth: canvas.width,
        pixelHeight: canvas.height,
        logicalWidth: canvas.width / 2,
        logicalHeight: canvas.height / 2,
        capturedAt: new Date().toISOString(),
      }
    }),
  )

  await page.route("**/ios-simulator/snapshot?*", (route) =>
    route.fulfill({ json: { ...frames[0], width: 100, height: 200, elements: [] } }),
  )
  const release = Promise.withResolvers<void>()
  let rotated = false
  await page.route("**/ios-simulator/devices", (route) =>
    route.fulfill({ json: { devices: [{ udid: "rotate", name: "Phone" }] } }),
  )
  await page.route("**/ios-simulator/capabilities?*", (route) =>
    route.fulfill({ json: { capabilities: { orientation: true, frame: true } } }),
  )
  await page.route("**/ios-simulator/frame?*", async (route) => {
    const landscape = rotated

    if (landscape) await release.promise
    await route.fulfill({ json: frames[landscape ? 1 : 0] })
  })
  await page.route("**/ios-simulator/system", (route) => {
    expect(route.request().postDataJSON()).toEqual({
      udid: "rotate",
      command: { action: "orientation", value: "landscapeRight" },
    })
    rotated = true

    return route.fulfill({ json: {} })
  })
  await page.route("**/ios-simulator/action", (route) => route.fulfill({ json: { ok: true } }))
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  await page.getByRole("button", { name: "Interact", exact: true }).click()
  const surface = page.getByRole("region", { name: "Control simulator screen" })
  await expect(surface).toHaveAttribute("aria-disabled", "false")
  await page.getByRole("button", { name: "Tools", exact: true }).click()
  await page.getByText("System controls", { exact: true }).click()
  const action = page.getByLabel("System action")
  await expect(action.getByRole("option", { name: "Rotate device" })).toBeEnabled({ timeout: 2000 })
  await action.selectOption({ label: "Rotate device" })
  await page.getByLabel("Setting").selectOption("landscapeRight")
  await page.getByRole("button", { name: "Run command" }).click()
  await expect(surface).toHaveCount(0)
  release.resolve()
  await expect(surface).toHaveAttribute("aria-disabled", "false")
  const sent = page.waitForRequest("**/ios-simulator/action")
  await surface.tap()
  const result = (await sent).postDataJSON()
  expect(result.action.type).toBe("tap")
  expect(Math.abs(result.action.x - 100)).toBeLessThan(2)
  expect(Math.abs(result.action.y - 50)).toBeLessThan(2)
})

test("an explicit accessibility fallback keeps its selection while loading full and the next phone starts in full", async ({
  page,
}) => {
  await openSession(page, { name: "Hierarchy", seed: { panes: { ses_hierarchy: { review: true } } } })
  const release = Promise.withResolvers<void>()
  const requests: string[] = []
  const fallbackOptions: (string | null)[] = []
  const [image, liveImage] = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    return [canvas.toDataURL("image/png"), canvas.toDataURL("image/jpeg")]
  })
  await page.route("**/ios-simulator/devices", (route) =>
    route.fulfill({
      json: {
        devices: [
          { udid: "a", name: "First phone" },
          { udid: "b", name: "Second phone" },
        ],
      },
    }),
  )
  await page.route("**/ios-simulator/frame?*", (route) =>
    route.fulfill({
      json: { image: liveImage, pixelWidth: 300, pixelHeight: 150, capturedAt: new Date().toISOString() },
    }),
  )
  await page.route("**/ios-simulator/snapshot?*", async (route) => {
    const query = new URL(route.request().url()).searchParams
    const udid = query.get("udid")
    const detail = query.get("detail")
    requests.push(udid + "/" + detail)
    fallbackOptions.push(query.get("allowFullFallback"))

    if (requests.length === 1 && detail === "full") {
      return route.fulfill({ status: 503, json: { message: "Detailed inspection temporarily unavailable" } })
    }
    const elements = [
      { identifier: "save", label: "Save " + udid, role: "Button", path: [0], x: 0, y: 0, width: 50, height: 20 },
    ]
    if (detail === "full") {
      await release.promise
      elements.push({
        identifier: "container",
        label: "Layout container",
        role: "Group",
        path: [1],
        x: 50,
        y: 0,
        width: 80,
        height: 30,
      })
    }
    await route.fulfill({
      json: { image, width: 300, height: 150, elements, hierarchyKind: detail === "full" ? "full" : "accessibility" },
    })
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const tree = page.getByRole("region", { name: "View hierarchy" })
  const viewport = page.getByRole("region", { name: "Simulator image viewport" })
  const basic = page.getByRole("button", { name: "Use accessibility snapshot", exact: true })
  await expect(basic).toBeEnabled()
  await expect(tree.getByRole("treeitem")).toHaveCount(0)
  expect(requests).toEqual(["a/full"])
  await basic.click()
  const quickRow = tree.getByRole("treeitem", { name: /Save a/ })
  await quickRow.click()
  await expect(quickRow).toHaveAttribute("aria-selected", "true")
  expect(requests).toEqual(["a/full", "a/quick"])
  await tree.getByRole("button", { name: "Load full hierarchy" }).click()
  await expect.poll(() => requests).toEqual(["a/full", "a/quick", "a/full"])
  await expect(viewport.getByRole("img", { name: "Simulator screenshot" })).toHaveAttribute("src", image)
  await expect(quickRow).toBeVisible()
  await expect(quickRow).toHaveAttribute("aria-selected", "true")
  await expect(tree.getByRole("treeitem", { name: /Layout container/ })).toHaveCount(0)
  release.resolve()
  await expect(tree.getByRole("treeitem", { name: /Layout container/ })).toBeVisible()
  await expect(quickRow).toHaveAttribute("aria-selected", "true")
  await page.getByRole("button", { name: /^Simulator device/ }).click()
  await page.getByRole("option", { name: "Second phone" }).click()
  await expect(tree.getByRole("treeitem", { name: /Save b/ })).toBeVisible()
  await expect(tree.getByRole("treeitem", { name: /Layout container/ })).toBeVisible()
  await expect(tree.getByRole("treeitem", { selected: true })).toHaveCount(0)
  await page.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect.poll(() => requests).toEqual(["a/full", "a/quick", "a/full", "b/full", "b/full"])
  expect(fallbackOptions).toEqual([null, "false", null, null, null])
})

async function openBesideReview(page: Page) {
  const side = page.locator("#review-panel")
  const add = side.getByRole("button", { name: "Add tab", exact: true })
  const launcher = side.getByRole("button", { name: /^iOS Simulator/ })
  const tab = side.getByRole("tab", { name: "iOS Simulator", exact: true })
  const review = side.getByRole("tab", { name: "Review", exact: true })
  await side.getByRole("button", { name: /^Review/ }).click()
  await expect(review).toHaveAttribute("aria-selected", "true")
  await add.click()
  await launcher.click()

  return { add, launcher, tab, review }
}

const simulatorReads = /\/ios-simulator\/(?:devices|snapshot|frame)(?:\?|$)/

async function pauseCaptureClock(page: Page) {
  // Control capture age across tab switches, independent of test-worker speed.
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") })
  await page.clock.pauseAt(new Date("2026-01-01T12:00:00Z"))
}

function screenImages(page: Page, mime: "image/png" | "image/jpeg") {
  return page.evaluate((type) => {
    const canvas = document.createElement("canvas")
    canvas.width = 100
    canvas.height = 200
    const context = canvas.getContext("2d")!

    return ["navy", "coral", "teal"].map((color) => {
      context.fillStyle = color
      context.fillRect(0, 0, canvas.width, canvas.height)

      return canvas.toDataURL(type)
    })
  }, mime)
}

function badgeCapture(image: string, label: string) {
  return {
    image,
    width: 100,
    height: 200,
    elements: [{ identifier: "Badge", label, role: "Button", path: [0], x: 10, y: 10, width: 34, height: 48 }],
  }
}

test("returning to the simulator restores the selected inspection and revalidates a stale capture", async ({
  page,
}) => {
  await pauseCaptureClock(page)
  await openSession(page, { name: "Resume", seed: { panes: { ses_resume: { review: true } } } })
  await mockIosReview(page, "ses_resume")
  const png = await mockReviewPhones(page)
  const { add, launcher, tab, review } = await openBesideReview(page)
  const sidebar = page.getByRole("button", { name: "Toggle review", exact: true })
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const tree = panel.getByRole("region", { name: "View hierarchy" })
  const shot = panel.getByRole("img", { name: "Simulator screenshot" })
  const badge = tree.getByRole("treeitem", { name: /^Badge Button$/ })

  const selected = async () => {
    await expect(shot).toHaveAttribute("src", png)
    await expect(shot).toBeVisible()
    await expect(badge).toHaveAttribute("aria-selected", "true")
    await expect(panel.getByRole("heading", { name: "Badge", exact: true })).toBeVisible()
  }

  await badge.click()
  await selected()
  const [updated, manual] = await screenImages(page, "image/png")
  let next = badgeCapture(updated, "Updated badge")
  await page.route("**/ios-simulator/snapshot?*", (route) => route.fulfill({ json: next }))
  const held = await holdRoute(page, simulatorReads)

  const captures = () =>
    held.requests
      .map((request) => {
        const url = new URL(request.url())
        const name = url.pathname.split("/").pop()

        return name === "snapshot" ? name + "/" + url.searchParams.get("detail") : name
      })
      .filter((name) => name !== "frame")

  try {
    await review.click()
    await expect(review).toHaveAttribute("aria-selected", "true")
    await tab.click()
    await selected()
    await sidebar.click()
    await expect(sidebar).toHaveAttribute("aria-expanded", "false")
    await sidebar.click()
    await selected()
    await tab.locator("..").getByRole("button", { name: "Close tab", exact: true }).click()
    await expect(review).toHaveAttribute("aria-selected", "true")
    await add.click()
    await launcher.click()
    await selected()
    expect(captures()).toEqual([])

    await review.click()
    await expect(review).toHaveAttribute("aria-selected", "true")
    await page.clock.fastForward(6_000)
    await tab.click()
    await held.arrived
    await selected()
  } finally {
    held.release()
  }

  await expect(tree.getByRole("treeitem", { name: /Updated badge/ })).toHaveAttribute("aria-selected", "true")
  await expect(shot).toHaveAttribute("src", updated)
  expect(captures().sort()).toEqual(["devices", "snapshot/full"])
  next = badgeCapture(manual, "Manually refreshed badge")
  await panel.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect(tree.getByRole("treeitem", { name: /Manually refreshed badge/ })).toBeVisible()
  await expect(shot).toHaveAttribute("src", manual)
  expect(captures().sort()).toEqual(["devices", "devices", "snapshot/full", "snapshot/full"])
})

test("closing Interact stops its live requests and cached pixels cannot authorize a tap on return", async ({
  page,
}) => {
  await page.clock.install()
  await openSession(page, { name: "LiveResume", seed: { panes: { ses_liveresume: { review: true } } } })
  await mockReviewPhones(page)
  const [before, after] = await screenImages(page, "image/jpeg")
  let image = before
  await page.route("**/ios-simulator/frame?*", (route) =>
    route.fulfill({
      json: {
        image,
        pixelWidth: 100,
        pixelHeight: 200,
        logicalWidth: 100,
        logicalHeight: 200,
        capturedAt: new Date().toISOString(),
      },
    }),
  )
  const actions: unknown[] = []
  await page.route("**/ios-simulator/action", (route) => {
    actions.push(route.request().postDataJSON())

    return route.fulfill({ json: { ok: true } })
  })
  const { add, launcher, tab, review } = await openBesideReview(page)
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const surface = panel.getByRole("region", { name: "Control simulator screen" })
  const shot = panel.getByRole("img", { name: "Simulator screenshot" })
  await panel.getByRole("button", { name: "Interact", exact: true }).click()
  await expect(surface).toHaveAttribute("aria-disabled", "false")
  await expect(shot).toHaveAttribute("src", before)
  const pending = await holdRoute(page, "**/ios-simulator/frame?*")
  const frame = await pending.arrived
  const aborted = page.waitForEvent("requestfailed", { predicate: (request) => request === frame })
  await tab.locator("..").getByRole("button", { name: "Close tab", exact: true }).click()
  await expect(review).toHaveAttribute("aria-selected", "true")
  pending.release()
  await aborted
  // Advance past several idle frame intervals while the real Review tab owns the panel.
  await page.clock.fastForward(3_000)
  expect(pending.requests).toHaveLength(1)
  const resumed = await holdRoute(page, "**/ios-simulator/frame?*")
  image = after

  try {
    await add.click()
    await launcher.click()
    await resumed.arrived
    await expect(shot).toHaveAttribute("src", before)
    await expect(surface).toHaveAttribute("aria-disabled", "true")
    const box = await shot.boundingBox()

    if (!box) throw new Error("Missing cached simulator image")
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
  } finally {
    resumed.release()
  }

  await expect(shot).toHaveAttribute("src", after)
  await expect(surface).toHaveAttribute("aria-disabled", "false")
  expect(actions).toEqual([])
  await surface.tap()
  await expect.poll(() => actions).toEqual([{ udid: "a", action: { type: "tap", x: 50, y: 100 } }])
})

test("an inspection from another session, device, or server never appears while its own capture is pending", async ({
  page,
}) => {
  const directory = "C:/OpenCode/Independent inspections"
  await mockRemoteServer(page, {
    directory,
    sessions: [session({ id: "ses_first", directory, title: "Remote inspection", projectID: "proj_remote" })],
  })
  await seed(page, {
    storage: { "opencode.window.browser.dat:tabs.panes": { [tabKey("ses_first", REMOTE_SERVER)]: { review: true } } },
  })
  await openSession(page, {
    name: "Independent inspections",
    directory,
    sessions: [
      { id: "ses_first", title: "First inspection" },
      { id: "ses_second", title: "Second inspection" },
    ],
    seed: {
      panes: { ses_first: { review: true }, ses_second: { review: true } },
      tabs: ["ses_first", "ses_second", { session: "ses_first", server: REMOTE_SERVER }],
    },
  })
  const first = await mockReviewPhones(page)
  const launcher = page.getByRole("button", { name: /^iOS Simulator/ })
  await launcher.click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const shot = panel.getByRole("img", { name: "Simulator screenshot" })
  const tree = panel.getByRole("region", { name: "View hierarchy" })
  const picker = panel.getByRole("button", { name: /^Simulator device/ })
  await expect(shot).toHaveAttribute("src", first)
  await expect(tree.getByRole("treeitem", { name: /^Badge Button$/ })).toBeVisible()
  const [second, other, remote] = await screenImages(page, "image/png")
  await page.route("**/ios-simulator/snapshot?*", (route) => {
    const url = new URL(route.request().url())

    if (url.origin === REMOTE_SERVER) return route.fulfill({ json: badgeCapture(remote, "Remote capture") })
    const a = url.searchParams.get("udid") === "a"

    return route.fulfill({ json: badgeCapture(a ? second : other, a ? "Second session" : "Other device") })
  })

  async function coldCapture(origin: string, udid: "a" | "b", open: () => Promise<void>) {
    const held = await holdRoute(page, /\/ios-simulator\/(?:snapshot|frame)\?/)

    try {
      await open()
      const url = new URL((await held.arrived).url())
      expect(url.origin).toBe(origin)
      expect(url.searchParams.get("udid")).toBe(udid)
      await expect(picker).toContainText(udid === "a" ? "Phone A" : "Phone B")
      await expect(shot).toHaveCount(0)
      await expect(tree.getByRole("treeitem")).toHaveCount(0)
    } finally {
      held.release()
    }
  }

  await coldCapture(SERVER, "a", async () => {
    await page.locator(`[data-titlebar-tab-link][href="${sessionHref("ses_second")}"]`).click()
    await launcher.click()
  })
  await expect(shot).toHaveAttribute("src", second)
  await expect(tree.getByRole("treeitem", { name: /Second session/ })).toBeVisible()
  await coldCapture(SERVER, "b", async () => {
    await picker.click()
    await page.getByRole("option", { name: "Phone B", exact: true }).click()
  })
  await expect(shot).toHaveAttribute("src", other)
  await expect(tree.getByRole("treeitem", { name: /Other device/ })).toBeVisible()
  // Match the directory, session ID and UDID from the first capture on a different OpenCode server.
  await coldCapture(REMOTE_SERVER, "a", async () => {
    await page.locator(`[data-titlebar-tab-link][href="${sessionHref("ses_first", REMOTE_SERVER)}"]`).click()
    await launcher.click()
  })
  await expect(shot).toHaveAttribute("src", remote)
  await expect(tree.getByRole("treeitem", { name: /Remote capture/ })).toBeVisible()
})

for (const scenario of ["default device replaced", "manual discovery failed"] as const) {
  test(`reopening the simulator after ${scenario} reads the correct device without restoring its predecessor's selection`, async ({
    page,
  }) => {
    await pauseCaptureClock(page)
    await openSession(page, { name: "Discovery", seed: { panes: { ses_discovery: { review: true } } } })
    await mockIosReview(page, "ses_discovery")
    const first = await mockReviewPhones(page)
    const [second] = await screenImages(page, "image/png")
    const failed = scenario === "manual discovery failed"
    let discoveries = 0
    await page.route("**/ios-simulator/devices", (route) => {
      discoveries++

      if (discoveries === 2 && failed) {
        return route.fulfill({ status: 503, json: { message: "Discovery temporarily unavailable" } })
      }

      const device = discoveries === 1 ? { udid: "a", name: "Phone A" } : { udid: "b", name: "Phone B" }

      return route.fulfill({ json: { devices: [device] } })
    })
    await page.route("**/ios-simulator/snapshot?*", (route) => {
      const a = new URL(route.request().url()).searchParams.get("udid") === "a"

      // Two different screens deliberately share the same AX identifier and raw tree path.
      return route.fulfill({ json: badgeCapture(a ? first : second, a ? "Badge A" : "Badge B") })
    })
    const { add, launcher, tab, review } = await openBesideReview(page)
    const panel = page.getByRole("region", { name: "Simulator workspace" })
    const tree = panel.getByRole("region", { name: "View hierarchy" })
    const a = tree.getByRole("treeitem", { name: /Badge A/ })
    const b = tree.getByRole("treeitem", { name: /Badge B/ })
    await a.click()
    await expect(a).toHaveAttribute("aria-selected", "true")
    await panel.getByRole("button", { name: "Refresh", exact: true }).click()

    if (failed) await expectSimulatorError(panel, "Discovery temporarily unavailable")
    else await expect(b).toHaveAttribute("aria-selected", "false")
    expect(discoveries).toBe(2)

    await tab.locator("..").getByRole("button", { name: "Close tab", exact: true }).click()
    await expect(review).toHaveAttribute("aria-selected", "true")
    const retry = await holdRoute(page, "**/ios-simulator/devices")

    try {
      await add.click()
      await launcher.click()

      if (failed) await expect.poll(() => retry.requests.length).toBe(1)
      else await expect(b).toHaveAttribute("aria-selected", "false")
    } finally {
      retry.release()
    }

    await expect(panel.getByRole("button", { name: /^Simulator device/ })).toContainText("Phone B")
    await expect(panel.getByRole("img", { name: "Simulator screenshot" })).toHaveAttribute("src", second)
    await expect(b).toHaveAttribute("aria-selected", "false")
    await expect(panel.getByRole("heading", { name: "Badge B", exact: true })).toHaveCount(0)
    expect(discoveries).toBe(failed ? 3 : 2)
  })
}

test("dragging a zoomed inspection pans without selecting and a tap still inspects", async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 850 })
  await openSession(page, { name: "Pan", seed: { panes: { ses_pan: { review: true } } } })
  await mockIosReview(page, "ses_pan")
  await mockViewHierarchy(page, "ses_pan")
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const viewport = panel.getByRole("region", { name: "Simulator image viewport" })
  const selected = viewport.getByRole("button", { name: "Review", exact: true })
  const photos = viewport.getByRole("button", { name: "Photos", exact: true })
  await selected.click()
  const zoomIn = panel.getByRole("button", { name: "Zoom in", exact: true })

  for (let i = 0; i < 6; i++) await zoomIn.click()
  const reset = panel.getByRole("button", { name: "Reset image zoom" })
  await expect(reset).toHaveText("400%")
  await photos.hover()
  const rect = await photos.boundingBox()

  if (!rect) throw new Error("Missing Photos target")
  const x = rect.x + rect.width / 2
  const y = rect.y + rect.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x - 32, y - 34, { steps: 4 })
  await page.mouse.up()
  await expect(viewport).toHaveJSProperty("scrollLeft", 32)
  await expect(viewport).toHaveJSProperty("scrollTop", 34)
  await expect(selected).toHaveAttribute("aria-pressed", "true")
  await photos.tap()
  await expect(photos).toHaveAttribute("aria-pressed", "true")
  await reset.press("Enter")
  await expect(reset).toHaveText("100%")
  await expect(viewport).toHaveJSProperty("scrollLeft", 0)
  await expect(viewport).toHaveJSProperty("scrollTop", 0)
})

test("older open chats keep their simulator image while a fresh capture is pending", async ({ page }) => {
  await pauseCaptureClock(page)
  const ids = Array.from({ length: 9 }, (_, index) => "ses_chat" + index)
  await openSession(page, {
    name: "Three inspections",
    sessions: ids.map((id) => ({ id, title: id })),
    seed: { panes: Object.fromEntries(ids.map((id) => [id, { review: true }])), tabs: ids },
  })
  await mockReviewPhones(page)
  const pictures = await screenImages(page, "image/png")
  const screen = page.getByRole("img", { name: "Simulator screenshot" })
  let current = 0
  await page.route("**/ios-simulator/snapshot?*", (route) =>
    route.fulfill({ json: badgeCapture(pictures[current], ids[current]) }),
  )

  for (const [index, id] of ids.entries()) {
    current = index % pictures.length

    if (index) await page.locator(`[data-titlebar-tab-link][href="${sessionHref(id)}"]`).click()
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await expect(screen).toHaveAttribute("src", pictures[current])
  }

  const badge = (id: string) => page.getByRole("treeitem", { name: id + " Button", exact: true })
  await expect(badge(ids[2])).toBeVisible()
  await page.clock.fastForward(30 * 60_000)
  const read = await holdRoute(page, "**/ios-simulator/snapshot?*")

  try {
    await page.locator(`[data-titlebar-tab-link][href="${sessionHref(ids[0])}"]`).click()
    await read.arrived
    await expect(screen).toHaveAttribute("src", pictures[0])
    await expect(badge(ids[0])).toBeVisible()
  } finally {
    read.release()
  }

  await expect(screen).toHaveAttribute("src", pictures[2])
  await expect(badge(ids[2])).toBeVisible()
})

test("resized simulator columns follow their titlebar chat and fit narrower windows", async ({ page }) => {
  await page.setViewportSize({ width: 1800, height: 900 })
  const ids = ["ses_first", "ses_second"]
  await openSession(page, {
    name: "Resized simulator",
    sessions: ids.map((id) => ({ id, title: id })),
    seed: { panes: Object.fromEntries(ids.map((id) => [id, { review: true }])), tabs: ids },
  })
  await mockReviewPhones(page)
  const launch = page.getByRole("button", { name: /^iOS Simulator/ })
  await launch.click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const tree = panel.getByRole("region", { name: "View hierarchy" })
  const properties = panel.getByRole("region", { name: "Properties", exact: true })
  const widths = () => Promise.all([tree, properties].map((pane) => pane.evaluate((el) => el.clientWidth)))

  async function resize(left: number, right: number) {
    for (const [handle, dx] of [
      [panel.locator(".sim-tree-resize"), left],
      [panel.locator(".sim-properties-resize"), -right],
    ] as const) {
      await expect(handle).toBeVisible()
      const box = await handle.boundingBox()

      if (!box) throw new Error("Missing resize handle")
      const x = box.x + box.width / 2
      const y = box.y + box.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + dx, y, { steps: 5 })
      await page.mouse.up()
    }
  }

  const initial = await widths()
  await resize(60, 50)
  const a = await widths()
  expect(a[0]).toBeGreaterThan(initial[0] + 50)
  expect(a[1]).toBeGreaterThan(initial[1] + 40)
  const tab = (id: string) => page.locator(`[data-titlebar-tab-link][href="${sessionHref(id)}"]`)
  await tab(ids[1]).click()
  await launch.click()
  await expect.poll(widths).toEqual(initial)
  await resize(-25, -35)
  const b = await widths()
  await page.reload()
  await expect.poll(widths).toEqual(b)
  await tab(ids[0]).click()
  await expect.poll(widths).toEqual(a)
  await tab(ids[1]).click()
  await expect.poll(widths).toEqual(b)
  await tab(ids[0]).click()
  await page.setViewportSize({ width: 1100, height: 900 })
  const grid = await tree.evaluate((el) => el.parentElement!.clientWidth)
  const constrained = await widths()
  await page.reload()
  await expect.poll(widths).toEqual(constrained)
  expect(Math.max(...constrained)).toBeLessThanOrEqual(Math.ceil(grid * 0.4))
  await page.setViewportSize({ width: 1800, height: 900 })
  await expect.poll(widths).toEqual(a)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole("tab", { name: "More...", exact: true }).click()
  await page
    .getByRole("dialog", { name: "More options" })
    .getByRole("button", { name: /^iOS Simulator/ })
    .click()
  await expect(panel.locator(".sim-tree-resize")).toBeHidden()
  await panel.getByRole("button", { name: "Hierarchy", exact: true }).click()
  await expect(tree).toBeVisible()
  await expect(properties).toBeHidden()
})

test("simulator zoom and pan return with their chat", async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 850 })
  const ids = ["ses_first", "ses_second"]
  await openSession(page, {
    name: "Simulator camera",
    sessions: ids.map((id) => ({ id, title: id })),
    seed: { panes: Object.fromEntries(ids.map((id) => [id, { review: true }])), tabs: ids },
  })
  const png = await mockReviewPhones(page)
  await page.route("**/ios-simulator/snapshot?*", (route) =>
    route.fulfill({ json: { ...badgeCapture(png, "Station"), width: 393, height: 852 } }),
  )
  const launch = page.getByRole("button", { name: /^iOS Simulator/ })
  const tab = (id: string) => page.locator(`[data-titlebar-tab-link][href="${sessionHref(id)}"]`)
  await launch.click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const view = panel.getByRole("region", { name: "Simulator image viewport" })
  const plus = panel.getByRole("button", { name: "Zoom in", exact: true })
  const zoom = panel.getByRole("button", { name: "Reset image zoom" })

  for (let i = 0; i < 6; i++) await plus.click()
  await view.evaluate((el) => el.scrollTo(42, 67))
  await expect(view).toHaveJSProperty("scrollLeft", 42)
  await expect(view).toHaveJSProperty("scrollTop", 67)
  await tab(ids[1]).click()
  await launch.click()
  await expect(zoom).toHaveText("100%")
  await plus.click()
  await tab(ids[0]).click()
  await expect(zoom).toHaveText("400%")
  await expect(view).toHaveJSProperty("scrollLeft", 42)
  await expect(view).toHaveJSProperty("scrollTop", 67)
  await tab(ids[1]).click()
  await expect(zoom).toHaveText("150%")
  await panel.getByRole("button", { name: /^Simulator device/ }).click()
  await page.getByRole("option", { name: "Phone B", exact: true }).click()
  await expect(zoom).toHaveText("100%")
  await expect(view).toHaveJSProperty("scrollTop", 0)
})

test("the filtered hierarchy, collapsed branch and scroll return with their chat", async ({ page }) => {
  await page.clock.install()
  const ids = ["ses_first", "ses_second"]
  await openSession(page, {
    name: "Inspector hierarchy sessions",
    sessions: ids.map((id) => ({ id, title: id })),
    seed: { panes: Object.fromEntries(ids.map((id) => [id, { review: true }])), tabs: ids },
  })
  const image = await mockReviewPhones(page)

  const elements = [
    { identifier: "group", label: "Section", role: "Group", path: [0] },
    ...Array.from({ length: 320 }, (_, i) => ({
      identifier: "item-" + i,
      label: "Item " + i,
      role: "Button",
      path: [1, i],
    })),
    { identifier: "child", label: "Child", role: "Button", path: [0, 0] },
  ].map((element) => ({ ...element, x: 0, y: 0, width: 50, height: 20 }))

  let pid = "391"
  await page.route("**/ios-simulator/snapshot?*", (route) => {
    const app = {
      identifier: "",
      label: "Station",
      role: "Application",
      path: [],
      x: 0,
      y: 0,
      width: 100,
      height: 200,
      attributes: { pid },
    }

    return route.fulfill({
      json: { image, width: 100, height: 200, hierarchyKind: "full", elements: [app, ...elements] },
    })
  })
  const tab = (id: string) => page.locator(`[data-titlebar-tab-link][href="${sessionHref(id)}"]`)
  const launch = page.getByRole("button", { name: /^iOS Simulator/ })
  await launch.click()
  const pane = page.getByRole("region", { name: "View hierarchy" })
  const section = pane.getByRole("treeitem", { name: "Section Group" })
  const search = pane.getByRole("textbox")
  const scroll = pane.locator(".sim-tree-scroll")
  await section.focus()
  await section.press("ArrowLeft")
  await expect(section).toHaveAttribute("aria-expanded", "false")
  await search.fill("Item")
  await expect(pane.getByRole("treeitem", { name: "Item 5 Button", exact: true })).toBeAttached()
  await scroll.hover()
  await page.mouse.wheel(0, 480)
  await expect(scroll).toHaveJSProperty("scrollTop", 480)
  await expect(pane.getByRole("treeitem", { name: "Item 14 Button", exact: true })).toBeInViewport()
  await tab(ids[1]).click()
  await launch.click()
  await expect(search).toHaveValue("")
  await expect(section).toHaveAttribute("aria-expanded", "true")
  await page.clock.fastForward(30 * 60_000)
  await tab(ids[0]).click()
  await expect(search).toHaveValue("Item")
  await expect(scroll).toHaveJSProperty("scrollTop", 480)
  await expect(pane.getByRole("treeitem", { name: "Item 14 Button", exact: true })).toBeInViewport()
  // Bring the collapsed branch back into the virtualized range before checking it.
  await scroll.hover()
  await page.mouse.wheel(0, -480)
  await expect(scroll).toHaveJSProperty("scrollTop", 0)
  await search.fill("")
  await expect(section).toHaveAttribute("aria-expanded", "false")
  await page.getByRole("button", { name: /^Simulator device/ }).click()
  await page.getByRole("option", { name: "Phone B", exact: true }).click()
  await expect(section).toHaveAttribute("aria-expanded", "true")
  await search.fill("Item")
  pid = "692"
  await page.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect(search).toHaveValue("")
  await expect(section).toHaveAttribute("aria-expanded", "true")
})
