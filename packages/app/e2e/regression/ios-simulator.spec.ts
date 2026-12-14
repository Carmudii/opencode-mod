import { expectSimulatorError } from "../utils/ios-toast"
import { composerColors, expectSimulatorFieldColors, mockIosReview, openInteractScreen } from "../utils/ios-review"
import { expect, test } from "@playwright/test"
import { openSession } from "../utils/workspace"

test("switching simulators discards an older snapshot and restores the session's device", async ({ page }) => {
  await openSession(page, {
    name: "Simulator",
    seed: { panes: { ses_simulator: { review: true } } },
  })
  await page.route("**/ios-simulator/frame?*", (route) =>
    route.fulfill({ status: 404, json: { message: "Legacy server" } }),
  )
  await mockIosReview(page, "ses_simulator")
  await page.route("**/ios-simulator/devices", (route) =>
    route.fulfill({
      json: {
        devices: [
          { udid: "device-a", name: "Phone" },
          { udid: "device-b", name: "Phone" },
        ],
      },
    }),
  )
  const actions: Array<{ udid: string; action: { type: string } }> = []
  let captures = 0
  await page.route("**/ios-simulator/action", async (route) => {
    actions.push(route.request().postDataJSON())
    await route.fulfill({ json: { ok: true } })
  })
  const commands: Array<{ udid: string; command: { action: string; url?: string } }> = []
  await page.route("**/ios-simulator/capabilities?*", (route) =>
    route.fulfill({
      json: {
        capabilities:
          new URL(route.request().url()).searchParams.get("udid") === "device-b"
            ? { openUrl: true, listApps: true, screenshot: true, orientation: false, terminate: true }
            : {},
      },
    }),
  )
  await page.route("**/ios-simulator/system", async (route) => {
    const body = route.request().postDataJSON()
    commands.push(body)

    if (body.command.action === "terminate") {
      await route.fulfill({ status: 503, json: { message: "Simulator busy" } })

      return
    }

    await route.fulfill({
      json:
        body.command.action === "screenshot"
          ? { path: "/captures/device-b.png" }
          : { text: body.command.action === "listApps" ? "com.example.demo" : "" },
    })
  })
  const first = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route("**/ios-simulator/snapshot?*", async (route) => {
    captures++
    const udid = new URL(route.request().url()).searchParams.get("udid")

    if (udid === "device-a") {
      first.resolve()
      await release.promise
    }

    await route.fulfill({
      json: {
        image:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGQAAADICAAAAAA7VxsdAAAAKklEQVR4nO3BMQEAAADCoPVPbQlPoAAAAAAAAAAAAAAAAAAAAAAAAADgZ07oAAFuUb5aAAAAAElFTkSuQmCC",
        width: 100,
        height: 200,
        runtime: "iOS 18.6",
        elements: [
          {
            path: [0, 2],
            ancestors: [
              { path: [], label: "Checkout", role: "Window", identifier: "main-window" },
              { path: [0], label: "Toolbar", role: "Group", identifier: "toolbar" },
            ],
            attributes: { enabled: "true", hint: "Saves changes" },
            label: "Save " + udid,
            identifier: "save",
            role: "button",
            x: 0,
            y: 0,
            width: 100,
            height: 200,
          },
        ],
      },
    })
  })
  const launcher = page.getByRole("button", { name: /^iOS Simulator/ })
  await expect(launcher.locator("svg")).toBeVisible()
  await launcher.click()
  await expect(page.getByRole("tab", { name: "iOS Simulator" }).locator("svg").first()).toBeVisible()
  await first.promise

  const picker = page
    .getByRole("region", { name: "Simulator workspace" })
    .getByRole("button", { name: /^Simulator device/ })

  await picker.press("Enter")
  const choices = page.getByRole("listbox")
  await expect(choices.getByRole("option", { name: "Phone · device-a", selected: true })).toBeVisible()
  await expect(picker).toHaveCSS("height", "24px")
  await expect
    .poll(async () => Math.abs((await choices.boundingBox())!.x - (await picker.boundingBox())!.x))
    .toBeLessThanOrEqual(1)
  await page.keyboard.press("End")
  await page.keyboard.press("Enter")
  await expect(picker).toBeFocused()
  await expect(picker).toContainText("Phone · device-b")
  const viewport = page.getByRole("region", { name: "Simulator image viewport" })
  const target = viewport.getByRole("button", { name: "Save device-b", exact: true })
  await expect(target).toBeVisible()
  release.resolve()
  await target.click()
  await expect(page.getByRole("heading", { name: "Save device-b" })).toBeVisible()
  const details = page.getByRole("region", { name: "Element details" })
  for (const value of ["device-b", "iOS 18.6", "root / 0 / 2", "Checkout", "main-window", "Toolbar", "Saves changes"]) {
    await expect(details).toContainText(value)
  }
  await expect(details).toContainText("100 pt")
  await expect(details).toContainText("200 pt")
  await expect(details).toContainText(/AX capture time.*?\d{4}-\d{2}-\d{2}T/)
  await target.focus()
  await target.press("Shift+F10")
  const popup = page.getByRole("dialog", { name: "Review comment" })
  await expect(popup.getByRole("textbox", { name: "Review comment" })).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(popup).toBeHidden()
  await page.getByRole("button", { name: "Tools", exact: true }).click()
  await page.getByRole("button", { name: "Attach selection to draft" }).press("Enter")
  await page.getByRole("button", { name: "Tools", exact: true }).click()
  await expect(page.getByRole("button", { name: "Added to draft" })).toBeDisabled()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("button", { name: "Save device-a" })).toHaveCount(0)
  await expect(page.locator('[data-component="attachment-card"]').filter({ hasText: "device-b" })).toContainText(
    "Phone",
  )
  expect(actions).toEqual([])
  await page.getByRole("button", { name: "Interact", exact: true }).click()
  const surface = page.getByRole("region", { name: "Control simulator screen" })
  const before = captures
  await surface.click({ position: { x: 10, y: 20 } })
  await expect.poll(() => captures).toBeGreaterThan(before)
  await surface.click({ position: { x: 25, y: 50 }, delay: 600 })
  await expect.poll(() => actions.length).toBe(2)
  await expect(surface).toBeVisible()
  const box = await surface.boundingBox()

  if (!box) throw new Error("Missing control surface")
  await page.mouse.move(box.x + 10, box.y + 20)
  await page.mouse.down()
  await page.mouse.move(box.x + 70, box.y + 110)
  await page.mouse.up()
  await expect.poll(() => actions.length).toBe(3)
  await page.getByLabel("Text for simulator").fill("hello")
  await page
    .getByRole("region", { name: "Simulator workspace" })
    .getByRole("button", { name: "Send", exact: true })
    .click()
  await page.getByRole("button", { name: "Home", exact: true }).last().click()
  await page.getByRole("button", { name: "Enter", exact: true }).click()
  await expect
    .poll(() => actions)
    .toEqual([
      { udid: "device-b", action: { type: "tap", x: 10, y: 20 } },
      { udid: "device-b", action: { type: "longPress", x: 25, y: 50 } },
      { udid: "device-b", action: { type: "swipe", fromX: 10, fromY: 20, toX: 70, toY: 110 } },
      { udid: "device-b", action: { type: "inputText", text: "hello" } },
      { udid: "device-b", action: { type: "key", key: "Home" } },
      { udid: "device-b", action: { type: "key", key: "Enter" } },
    ])
  await page.getByRole("button", { name: "Tools", exact: true }).click()
  const systemControls = page
    .getByRole("dialog", { name: "Tools" })
    .locator("summary")
    .filter({ hasText: /^System controls$/ })
  await systemControls.click()
  const action = page.getByLabel("System action")
  const run = page.getByRole("button", { name: "Run command" })
  await expect(action.locator('option[value="orientation"]')).toBeDisabled()
  await expect(action.locator('option[value="video"]')).toBeDisabled()
  await action.selectOption("listApps")
  await run.click()
  await expect(page.getByText("com.example.demo", { exact: true })).toBeVisible()
  await action.selectOption("openUrl")
  await page.getByLabel("URL", { exact: true }).fill("https://example.com/")
  await run.click()
  await expect(page.getByText("Command completed")).toBeVisible()
  await action.selectOption("screenshot")
  await run.click()
  await expect(page.getByText("/captures/device-b.png")).toBeVisible()
  await action.selectOption("terminate")
  await page.getByLabel("Bundle ID").fill("com.example.demo")
  await run.click()
  await expectSimulatorError(page.getByRole("dialog", { name: "Tools" }), "Simulator busy")
  expect(commands).toEqual([
    { udid: "device-b", command: { action: "listApps" } },
    { udid: "device-b", command: { action: "openUrl", url: "https://example.com/" } },
    { udid: "device-b", command: { action: "screenshot" } },
    { udid: "device-b", command: { action: "terminate", bundleId: "com.example.demo" } },
  ])
  await picker.click()
  await page.getByRole("option", { name: "Phone · device-a" }).click()
  await page.getByRole("button", { name: "Tools", exact: true }).click()
  await systemControls.click()
  await expect(page.getByText("No system controls available on this device.")).toBeVisible()
  await expect(run).toHaveCount(0)
  await picker.click()
  await page.getByRole("option", { name: "Phone · device-b" }).click()
  await page.getByRole("button", { name: "Tools", exact: true }).click()
  await systemControls.click()
  await expect(run).toBeVisible()
  await page.reload()
  await expect(picker).toContainText("device-b")
  await expect(target).toBeVisible()
})

for (const scheme of ["dark", "light"] as const) {
  test(`Interact keeps its original input surface and Tools matches the ${scheme} composer`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme })
    const { panel, editor } = await openInteractScreen(page)
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", scheme)
    const colors = await composerColors(editor)
    const simulatorText = panel.getByLabel("Text for simulator")
    await expect(simulatorText).toHaveCSS(
      "background-color",
      scheme === "dark" ? "rgb(22, 22, 22)" : "rgb(255, 255, 255)",
    )
    await expect(simulatorText).toHaveCSS("color", colors.text)
    await page.route("**/ios-simulator/capabilities?*", (route) =>
      route.fulfill({ json: { capabilities: { openUrl: true, statusBar: true, pasteboardWrite: true } } }),
    )
    await panel.getByRole("button", { name: "Tools", exact: true }).click()
    const tools = page.getByRole("dialog", { name: "Tools" })
    await tools.getByText("System controls", { exact: true }).click()
    const action = tools.getByLabel("System action")
    for (const [command, label] of [
      ["openUrl", "URL"],
      ["statusBar", "Battery level (%)"],
      ["pasteboardWrite", "Clipboard text"],
    ]) {
      await action.selectOption(command)
      await expectSimulatorFieldColors(tools.getByLabel(label, { exact: true }), colors)
    }
  })
}

test("simulator Send clears only acknowledged text and preserves edits and failed sends", async ({ page }) => {
  const { panel } = await openInteractScreen(page)
  const field = panel.getByLabel("Text for simulator")
  const send = panel.getByRole("button", { name: "Send", exact: true })
  const requests: string[] = []
  const ack = Promise.withResolvers<void>()
  let status = 200
  await page.route("**/ios-simulator/action", async (route) => {
    requests.push(route.request().postDataJSON().action.text)
    await ack.promise
    await route.fulfill({ status, json: status === 200 ? { ok: true } : { message: "Simulator busy" } })
  })
  await field.fill("first")
  await field.press("Enter")
  await expect.poll(() => requests).toEqual(["first"])
  await expect(field).toHaveValue("first")
  await expect(send).toBeDisabled()
  await field.press("Enter")
  await field.fill("second")
  ack.resolve()
  await expect(send).toBeEnabled()
  await expect(field).toHaveValue("second")
  status = 503
  await send.click()
  await expect.poll(() => requests).toEqual(["first", "second"])
  await expectSimulatorError(panel, "Simulator busy")
  await expect(send).toBeEnabled()
  await expect(field).toHaveValue("second")
  status = 200
  await send.click()
  await expect(field).toHaveValue("")
  await expect(send).toBeDisabled()
  expect(requests).toEqual(["first", "second", "second"])
})
