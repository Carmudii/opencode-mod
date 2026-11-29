import { expect, test } from "@playwright/test"
import { openSession } from "../utils/workspace"

test("project toolbar boots a shutdown simulator and surfaces the selected scheme's build diagnostic", async ({
  page,
}) => {
  await openSession(page, { name: "Xcode", seed: { panes: { ses_xcode: { review: true } } } })
  const udid = "01234567-1234-1234-1234-0123456789ab"
  const bundleId = "org.example.projectapp"
  const project = "Demo.xcworkspace"
  const scheme = "Demo"
  let state = "Shutdown"
  await page.route("**/ios-simulator/devices", (route) =>
    route.fulfill({ json: { devices: state === "Booted" ? [{ udid, name: "Project Phone" }] : [] } }),
  )

  const image =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGQAAADICAAAAAA7VxsdAAAAKklEQVR4nO3BMQEAAADCoPVPbQlPoAAAAAAAAAAAAAAAAAAAAAAAAADgZ07oAAFuUb5aAAAAAElFTkSuQmCC"

  await page.route("**/ios-simulator/capabilities?*", (route) => route.fulfill({ json: { capabilities: {} } }))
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
  await page.route("**/ios-simulator/snapshot?*", (route) =>
    route.fulfill({
      json: {
        image,
        width: 100,
        height: 200,
        elements: [
          {
            x: 10,
            y: 10,
            width: 50,
            height: 40,
            label: "Project badge",
            role: "Button",
            identifier: "badge",
            path: [0, 1],
          },
        ],
      },
    }),
  )
  await page.route("**/ios-simulator/source-map?*", (route) => {
    const query = new URL(route.request().url()).searchParams
    expect(query.get("bundleId")).toBe(bundleId)
    expect(query.get("udid")).toBe(udid)
    expect(query.get("identifier")).toBe("badge")

    return route.fulfill({ json: { matches: [] } })
  })
  await page.route("**/ios-project/run", async (route) => {
    const { command, sessionID } = route.request().postDataJSON()
    expect(sessionID).toBe("ses_xcode")

    if (command.action === "discover")
      return route.fulfill({
        json: {
          log: "",
          projects: ["Demo.xcodeproj", project],
          devices: [{ udid, name: "Project Phone", runtime: "iOS-18-6", state }],
        },
      })

    if (command.action === "schemes") return route.fulfill({ json: { log: "", schemes: ["Other", scheme] } })

    if (command.action === "boot") {
      expect(command.udid).toBe(udid)
      state = "Booted"

      return route.fulfill({ json: { log: "Booted" } })
    }

    if (command.action === "runtimeLogs") {
      expect(command).toEqual({ action: "runtimeLogs", bundleId, udid })

      return route.fulfill({ json: { bundleId, log: "No runtime Auto Layout evidence in the queried interval." } })
    }

    if (command.action === "relaunch") {
      expect(command).toMatchObject({ project, scheme, udid })
      return route.fulfill({
        json: { bundleId, log: command.inspect === true ? "Launched with inspector" : "Launched normally" },
      })
    }

    expect(command).toEqual({ action: "build", project, scheme, udid })

    return route.fulfill({
      status: 503,
      json: { service: "Xcode", message: "Demo.swift:3: error: unresolved reference" },
    })
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const tools = page.getByRole("button", { name: "Tools", exact: true })
  const dialog = page.getByRole("dialog", { name: "Tools" })
  const toolbar = dialog.getByRole("region", { name: "Xcode project" })
  const disclosure = dialog.getByText("Project and build", { exact: true })
  await tools.click()
  await disclosure.click()
  await toolbar.getByRole("button", { name: "Discover projects and simulators" }).click()
  await toolbar.getByLabel("Xcode project", { exact: true }).selectOption(project)
  await toolbar.getByLabel("Xcode scheme").selectOption(scheme)
  await expect(toolbar.getByLabel("Xcode scheme")).toHaveValue("Demo")
  await toolbar.getByLabel("Project simulator").selectOption(udid)
  const build = toolbar.getByRole("button", { name: "build", exact: true })
  await expect(build).toBeEnabled()
  await expect(toolbar.getByRole("button", { name: "install", exact: true })).toBeDisabled()
  await toolbar.getByRole("button", { name: "Boot", exact: true }).click()
  await expect(build).toBeEnabled()
  const inspect = toolbar.getByRole("checkbox", { name: "Enable inspector on relaunch" })
  await expect(inspect).not.toBeChecked()
  const launch = toolbar.getByRole("button", { name: "relaunch", exact: true })
  await launch.click()
  await expect(toolbar.getByText("Launched normally", { exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(dialog).toBeHidden()
  const lookup = page.waitForResponse("**/ios-simulator/source-map?*")
  await page
    .getByRole("region", { name: "Simulator image viewport" })
    .getByRole("button", { name: "Project badge", exact: true })
    .click()
  expect((await lookup).ok()).toBe(true)
  await tools.click()
  await expect(disclosure).toBeVisible()
  if (!(await toolbar.isVisible())) await disclosure.click()
  await expect(toolbar.getByLabel("Xcode project", { exact: true })).toHaveValue(project)
  await expect(toolbar.getByLabel("Xcode scheme")).toHaveValue(scheme)
  await expect(toolbar.getByRole("button", { name: "Runtime logs · " + bundleId })).toBeEnabled()
  await inspect.check()
  const refreshed = page.waitForResponse("**/ios-simulator/snapshot?*")
  await launch.click()
  await refreshed
  if (!(await dialog.isVisible())) await tools.click()
  if (!(await toolbar.isVisible())) await disclosure.click()
  await expect(toolbar.getByText("Launched with inspector", { exact: true })).toBeVisible()
  await toolbar.getByRole("button", { name: "Runtime logs · " + bundleId }).click()
  await expect(toolbar.getByText("No runtime Auto Layout evidence in the queried interval.")).toBeVisible()
  await build.click()
  await expect(toolbar.getByRole("alert")).toHaveText("Demo.swift:3: error: unresolved reference")
  await expect(toolbar.getByLabel("Project simulator")).toHaveValue(udid)
})
