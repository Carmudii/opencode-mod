import { expect, type Page } from "@playwright/test"
import { ServiceUnavailableError } from "../../../protocol/src/errors"
import { mockReviewPhones, mockViewHierarchy } from "./ios-review"
import { openSession } from "./workspace"

export async function registeredInspectorProject(page: Page, options: { frames?: boolean; sdk?: boolean } = {}) {
  await openSession(page, {
    name: "Inspector SDK",
    sessions: [
      { id: "ses_inspector_sdk", title: "Inspector SDK" },
      { id: "ses_other", title: "Other" },
    ],
    seed: { panes: { ses_inspector_sdk: { review: true }, ses_other: { review: true } } },
  })
  const frames = options.frames
    ? await mockViewHierarchy(page, "ses_inspector_sdk", { foregroundApp: true })
    : undefined
  if (!frames) await mockReviewPhones(page)
  const release = Promise.withResolvers<void>()
  if (frames) {
    const jpeg = await page.evaluate(async (png) => {
      const image = new Image()
      image.src = png
      await image.decode()
      const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height })
      canvas.getContext("2d")!.drawImage(image, 0, 0)
      return canvas.toDataURL("image/jpeg")
    }, frames.images.screen)
    await page.route("**/ios-simulator/inspection-frame", async (route) => {
      await release.promise
      const { after } = route.request().postDataJSON()
      const { runtimeSessionId, buildId, screen, nodes } = frames.scene
      const cursor = runtimeSessionId + ":1"
      return route.fulfill({
        json:
          after === cursor
            ? { kind: "idle", cursor }
            : {
                kind: "frame",
                sequence: 1,
                cursor,
                runtimeSessionId,
                buildId,
                screen,
                bundleId: frames.bundleId,
                capturedAt: new Date().toISOString(),
                pixelWidth: screen.width,
                pixelHeight: screen.height,
                image: jpeg,
                nodes: nodes.map(({ texture, ...node }) => node),
              },
      })
    })
  }
  const project = "Demo.xcworkspace"
  const scheme = "Demo"
  const bundleId = frames?.bundleId ?? "org.example.demo"
  const registration = { project, scheme, bundleId, ...(options.sdk !== undefined && { sdk: options.sdk }) }
  let state: "app-missing" | "sdk-missing" | "installed" | "active" = options.frames ? "active" : "app-missing"
  let failStatus = false
  const identity = { buildId: frames?.scene.buildId, runtimeSessionId: frames?.scene.runtimeSessionId, targetFPS: 60 }
  const probes: string[] = []
  const operations: { action: string; inspect?: boolean }[] = []
  await page.route("**/ios-project/run", (route) => {
    const { sessionID, command } = route.request().postDataJSON()
    if (sessionID === "ses_other") return route.fulfill({ json: { log: "" } })
    expect(sessionID).toBe("ses_inspector_sdk")
    if (command.action === "inspectorStatus") {
      probes.push(command.udid)
      if (failStatus)
        return route.fulfill({
          status: 503,
          json: new ServiceUnavailableError({ message: "Simulator unavailable", service: "Xcode" }),
        })
      const inspector = command.udid === "a" ? { ...registration, state, ...(frames && identity) } : undefined
      return route.fulfill({ json: { log: "", inspector } })
    }
    if (command.action === "discover")
      return route.fulfill({
        json: {
          inspector: registration,
          log: "",
          projects: [project],
          devices: [{ udid: "a", name: "Phone A", runtime: "iOS", state: "Booted" }],
        },
      })
    if (command.action === "schemes") return route.fulfill({ json: { log: "", schemes: ["Other", scheme] } })
    operations.push(command)
    return route.fulfill({ json: { bundleId, log: command.action + " completed" } })
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  return {
    publishFrame: release.resolve,
    replaceIdentity(field: "buildId" | "runtimeSessionId") {
      identity[field] = "408e07bf-71ac-4ba5-a560-1901c940cde9"
    },
    failStatusReads(fail: boolean) {
      failStatus = fail
    },
    probes,
    operations,
    project,
    scheme,
    setState(next: typeof state) {
      state = next
    },
  }
}
