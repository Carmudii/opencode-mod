import { expect, test } from "@playwright/test"
import { mockIosReview } from "../utils/ios-review"
import { openSession } from "../utils/workspace"

test("review target exposes temporary previews only after app opt-in and sends stable view and constraint IDs", async ({
  page,
}) => {
  await openSession(page, { name: "Preview", seed: { panes: { ses_preview: { review: true } } } })
  await mockIosReview(page, "ses_preview")

  const udid = "01234567-1234-1234-1234-0123456789ab",
    bundleId = "com.example.preview"

  const buildId = crypto.randomUUID(),
    runtimeSessionId = crypto.randomUUID(),
    view = crypto.randomUUID(),
    edge = crypto.randomUUID(),
    editId = crypto.randomUUID()

  const frame = { x: 10, y: 10, width: 50, height: 40 }
  await page.route("**/ios-simulator/capabilities?*", (r) => r.fulfill({ json: { capabilities: {} } }))
  await page.route("**/ios-simulator/devices", (r) =>
    r.fulfill({ json: { devices: [{ udid, name: "Preview Phone" }] } }),
  )
  const image =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGQAAADICAAAAAA7VxsdAAAAKklEQVR4nO3BMQEAAADCoPVPbQlPoAAAAAAAAAAAAAAAAAAAAAAAAADgZ07oAAFuUb5aAAAAAElFTkSuQmCC"
  await page.route("**/ios-simulator/frame?*", (r) =>
    r.fulfill({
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
  await page.route("**/ios-simulator/snapshot?*", (r) =>
    r.fulfill({
      json: {
        image,
        width: 100,
        height: 200,
        elements: [{ ...frame, label: "Preview badge", role: "Button", identifier: "badge", path: [0, 1] }],
      },
    }),
  )
  let enabled = false
  await page.route("**/ios-simulator/source-map?*", (r) =>
    r.fulfill({
      json: {
        previewEnabled: enabled,
        previewActive: false,
        runtimeSessionId,
        build: { id: buildId },
        capturedAt: new Date().toISOString(),
        matches: [
          {
            instanceId: view,
            className: "UIButton",
            frame,
            path: [0, 1],
            constraints: [],
            properties: { isEnabled: true },
            appearance: { alpha: 1, isHidden: false },
            constraintDetails: [
              {
                id: edge,
                identifier: "badge.width",
                firstAttribute: "width",
                secondAttribute: "notAnAttribute",
                relation: "equal",
                multiplier: 1,
                constant: 50,
                priority: 1000,
                isActive: true,
              },
            ],
          },
        ],
      },
    }),
  )
  const calls: unknown[] = []
  await page.route("**/ios-preview/run", (r) => {
    const body = r.request().postDataJSON()
    calls.push(body)

    return r.fulfill({
      json:
        body.command.action === "apply"
          ? { nonce: editId, editId, previewActive: true }
          : { nonce: crypto.randomUUID(), previewActive: false },
    })
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const viewport = page.getByRole("region", { name: "Simulator image viewport" })
  await viewport.getByRole("button", { name: "Preview badge", exact: true }).click()
  const properties = page.getByRole("region", { name: "Properties", exact: true })
  await properties.getByText("Choose instrumented app", { exact: true }).click()
  await properties.getByLabel("App bundle ID").fill(bundleId)
  const find = page.getByRole("button", { name: "Find constraints and source" })
  await find.click()
  await properties.getByText("Layout guides and preview", { exact: true }).click()
  await expect(page.getByRole("checkbox", { name: "Show layout guides" })).toBeVisible()
  await expect(page.getByLabel("Preview target")).toHaveCount(0)
  enabled = true
  await page.getByRole("button", { name: "Request fresh SDK capture" }).click()
  await properties.getByText("Layout guides and preview", { exact: true }).click()
  await page.getByText("Temporary UIKit preview", { exact: true }).click()
  await page.getByLabel("Preview target").selectOption(edge)
  await page.getByLabel("Preview property").selectOption("constant")
  await page.getByLabel("Preview value").fill("112")
  await page.getByRole("button", { name: "Apply preview" }).click()
  await page.getByRole("button", { name: "Undo preview" }).click()
  await expect(page.getByText("Preview restored.", { exact: true })).toBeVisible()
  await page.getByLabel("Preview target").selectOption(view)
  await page.getByLabel("Preview property").selectOption("isHidden")
  await page.getByLabel("Preview value").selectOption("true")
  await page.getByRole("button", { name: "Apply preview" }).click()
  await page.getByRole("button", { name: "Reset previews" }).click()
  const scope = { udid, bundleId, runtimeSessionId, buildId, sessionID: "ses_preview" }
  await expect
    .poll(() => calls)
    .toEqual([
      { ...scope, command: { action: "apply", targetId: edge, field: "constant", value: 112 } },
      { ...scope, command: { action: "undo", editId } },
      { ...scope, command: { action: "apply", targetId: view, field: "isHidden", value: true } },
      { ...scope, command: { action: "reset" } },
    ])
})
