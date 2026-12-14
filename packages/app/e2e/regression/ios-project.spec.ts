import { expectSimulatorError } from "../utils/ios-toast"
import { expect, test } from "@playwright/test"
import { holdRoute, sessionHref } from "../utils/app"
import { registeredInspectorProject } from "../utils/ios-project"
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

    if (command.action === "inspectorStatus") return route.fulfill({ json: { log: "" } })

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
  await expectSimulatorError(toolbar, "Demo.swift:3: error: unresolved reference")
  await expect(toolbar.getByLabel("Project simulator")).toHaveValue(udid)
})

test("the simulator panel follows external SDK installs, launches and ordinary rebuilds", async ({ page }) => {
  await page.clock.install()
  const fixture = await registeredInspectorProject(page)
  const status = page.getByRole("status", { name: "Inspector SDK" })
  await expect(status).toContainText("App not installed")
  for (const [state, label] of [
    ["installed", "Installed"],
    ["active", "Active"],
    ["sdk-missing", "SDK missing"],
  ] as const) {
    fixture.setState(state)
    await page.clock.fastForward(16_000)
    await expect(status).toContainText(label)
  }
  expect(fixture.operations).toEqual([])
})

for (const sdk of [false, undefined] as const) {
  test(`registered build, install and relaunch respect the ${sdk === false ? "SDK-free" : "legacy SDK-enabled"} default and manual override`, async ({
    page,
  }) => {
    await page.clock.install()
    const fixture = await registeredInspectorProject(page, { sdk })
    const status = page.getByRole("status", { name: "Inspector SDK" })
    await expect(status).toContainText("App not installed")
    fixture.setState("sdk-missing")
    await page.clock.fastForward(16_000)
    await expect(status).toContainText(sdk === false ? "Installed without SDK" : "SDK missing")
    await page.getByRole("button", { name: "Tools", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: "Tools" })
    await dialog.getByText("Project and build", { exact: true }).click()
    const toolbar = dialog.getByRole("region", { name: "Xcode project" })
    await toolbar.getByRole("button", { name: "Discover projects and simulators" }).click()
    await toolbar.getByLabel("Xcode project", { exact: true }).selectOption(fixture.project)
    await expect(toolbar.getByLabel("Xcode scheme")).toHaveValue(fixture.scheme)
    await toolbar.getByLabel("Project simulator").selectOption("a")
    const inspect = toolbar.getByRole("checkbox")
    const enabled = sdk !== false
    await expect(inspect).toBeChecked({ checked: enabled })
    await expect(inspect).toHaveAccessibleName("Build with Inspector SDK")
    const selected = { project: fixture.project, scheme: fixture.scheme, udid: "a" }
    for (const preference of [enabled, !enabled]) {
      if (preference !== enabled) await inspect.setChecked(preference)
      for (const action of ["build", "install", "relaunch"]) {
        await toolbar.getByRole("button", { name: action, exact: true }).click()
        await expect(toolbar.getByText(action + " completed", { exact: true })).toBeVisible()
      }
    }
    expect(fixture.operations).toEqual(
      [enabled, !enabled].flatMap((inspect) =>
        ["build", "install", "relaunch"].map((action) => ({ action, ...selected, inspect })),
      ),
    )
  })
}

test("changing simulator drops the previous registration and its polling timer", async ({ page }) => {
  await page.clock.install()
  const fixture = await registeredInspectorProject(page)
  const status = page.getByRole("status", { name: "Inspector SDK" })
  await expect(status).toContainText("App not installed")
  await page.getByRole("button", { name: /^Simulator device/ }).click()
  await page.getByRole("option", { name: "Phone B", exact: true }).click()
  await expect.poll(() => fixture.probes.at(-1)).toBe("b")
  await expect(status).toHaveCount(0)
  const probes = [...fixture.probes]
  await page.clock.fastForward(32_000)
  expect(fixture.probes).toEqual(probes)
})

test("an active inspector reports receiving frames only after its first paired frame arrives", async ({ page }) => {
  const fixture = await registeredInspectorProject(page, { frames: true })
  const status = page.getByRole("status", { name: "Inspector SDK" })
  try {
    await expect(status).toContainText("Inspector SDK · Active")
    fixture.publishFrame()
    await expect(status).toContainText("Inspector SDK · Receiving frames")
  } finally {
    fixture.publishFrame()
  }
})

test("session changes stop background probes and isolate registration on the same device", async ({ page }) => {
  await page.clock.install()
  const fixture = await registeredInspectorProject(page)
  const status = page.getByRole("status", { name: "Inspector SDK" })
  await expect(status).toContainText("App not installed")
  await page.locator(`[data-titlebar-tab-link][href="${sessionHref("ses_other")}"]`).click()
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  await expect(page.getByRole("button", { name: /^Simulator device/ })).toContainText("Phone A")
  await expect(status).toHaveCount(0)
  const previous = [...fixture.probes]
  await page.clock.fastForward(32_000)
  expect(fixture.probes).toEqual(previous)
})

test("a slow SDK status response stays the only poll in flight", async ({ page }) => {
  await page.clock.install()
  const fixture = await registeredInspectorProject(page)
  const status = page.getByRole("status", { name: "Inspector SDK" })
  await expect(status).toContainText("App not installed")
  const delayed = await holdRoute(page, "**/ios-project/run")
  try {
    fixture.setState("installed")
    await page.clock.fastForward(16_000)
    const request = await delayed.arrived
    expect(request.postDataJSON().command).toEqual({ action: "inspectorStatus", udid: "a" })
    await page.clock.fastForward(16_000)
    expect(delayed.requests).toHaveLength(1)
    delayed.release()
    await expect(status).toContainText("Installed")
  } finally {
    delayed.release()
  }
})

test("registered inspector polling recovers after a transient status failure", async ({ page }) => {
  await page.clock.install()
  const fixture = await registeredInspectorProject(page)
  const status = page.getByRole("status", { name: "Inspector SDK" })
  await expect(status).toContainText("App not installed")
  fixture.failStatusReads(true)
  await page.clock.fastForward(16_000)
  await expect(status).toContainText("Status unavailable")
  fixture.failStatusReads(false)
  fixture.setState("installed")
  await page.clock.fastForward(16_000)
  await expect(status).toContainText("Installed")
})

test("an idle source keeps its Capture image and stops reporting fresh frames", async ({ page }) => {
  const fixture = await registeredInspectorProject(page, { frames: true })
  const status = page.getByRole("status", { name: "Inspector SDK" })
  const image = page.getByRole("img", { name: "Simulator screenshot", exact: true })
  await expect(status).toContainText("Active")
  fixture.publishFrame()
  await expect(status).toContainText("Receiving frames")
  const pinned = await image.getAttribute("src")
  expect(pinned).toMatch(/^data:image\/jpeg/)
  await expect(status).toContainText("Inspector SDK · Active")
  await expect(image).toHaveAttribute("src", pinned!)
})

test("an ordinary external reinstall takes precedence over a recent packet from the same bundle", async ({ page }) => {
  await page.clock.install()
  const fixture = await registeredInspectorProject(page, { frames: true })
  const status = page.getByRole("status", { name: "Inspector SDK" })
  await expect(status).toContainText("Inspector SDK · Active")
  const delayed = await holdRoute(page, "**/ios-project/run")
  try {
    await page.clock.fastForward(16_000)
    await delayed.arrived
    fixture.publishFrame()
    await expect(status).toContainText("Inspector SDK · Receiving frames")
    await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 100))
    fixture.setState("sdk-missing")
    delayed.release()
    await expect(status).toContainText("Inspector SDK · SDK missing")
  } finally {
    fixture.publishFrame()
    delayed.release()
  }
})

for (const field of ["buildId", "runtimeSessionId"] as const) {
  test(
    "an active registration with a different " + field + " rejects a recent same-bundle packet",
    async ({ page }) => {
      await page.clock.install()
      const fixture = await registeredInspectorProject(page, { frames: true })
      const status = page.getByRole("status", { name: "Inspector SDK" })
      await expect(status).toContainText("Inspector SDK · Active")
      await expect(status).toContainText("Target 60 fps")
      const delayed = await holdRoute(page, "**/ios-project/run")
      try {
        await page.clock.fastForward(16_000)
        await delayed.arrived
        fixture.publishFrame()
        await expect(status).toContainText("Inspector SDK · Receiving frames")
        await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 100))
        fixture.replaceIdentity(field)
        delayed.release()
        await expect(status).toContainText("Inspector SDK · Active")
      } finally {
        fixture.publishFrame()
        delayed.release()
      }
    },
  )
}
