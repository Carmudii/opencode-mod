import { writeFile } from "node:fs/promises"
import { expect, test, type Page, type Request } from "@playwright/test"
import { IosReview } from "@opencode/schema/ios-review"
import { holdRoute } from "../utils/app"
import { mockIosReview, mockReviewPhones } from "../utils/ios-review"
import { openSession } from "../utils/workspace"

const gates = [
  { label: "Gate 1", color: "#245780", frame: { x: 8, y: 22, width: 56, height: 30 } },
  { label: "Gate 2", color: "#25715a", frame: { x: 17, y: 78, width: 72, height: 32 } },
  { label: "Gate 3", color: "#ba5927", frame: { x: 28, y: 128, width: 64, height: 36 } },
  { label: "Platform B", color: "#774579", frame: { x: 4, y: 54, width: 91, height: 28 } },
]

async function openStation(page: Page) {
  await page.clock.install()
  const prompts: string[] = []
  const sessionID = "ses_station"

  const { editor } = await openSession(page, {
    name: "Station",
    seed: { panes: { [sessionID]: { review: true } } },
    onPrompt: ({ sessionID }) => prompts.push(sessionID),
  })

  await mockReviewPhones(page)
  const reviews = await mockIosReview(page, sessionID)

  const pictures = await page.evaluate((gates) => {
    const canvas = document.createElement("canvas")
    canvas.width = 100
    canvas.height = 200
    const ctx = canvas.getContext("2d")!

    return gates.map(({ label, color, frame }) => {
      const badge = document.createElement("canvas")
      badge.width = frame.width
      badge.height = frame.height
      const paint = badge.getContext("2d")!
      paint.fillStyle = color
      paint.fillRect(0, 0, badge.width, badge.height)
      paint.fillStyle = "white"
      paint.font = "bold 13px sans-serif"
      paint.fillText(label, 4, 20)
      ctx.fillStyle = "#e4edf0"
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(badge, frame.x, frame.y)

      return { png: canvas.toDataURL(), jpeg: canvas.toDataURL("image/jpeg"), badge: badge.toDataURL() }
    })
  }, gates)

  const devices = {
    a: { index: 0, changed: Promise.withResolvers<void>() },
    b: { index: 3, changed: Promise.withResolvers<void>() },
  }

  const snapshots: string[] = []
  const input: string[] = []
  const reads: string[] = []
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname

    if (request.method() === "GET" && /\/ios-simulator\/(live-frame|frame|snapshot)$/.test(path)) reads.push(path)

    if (request.method() === "POST" && path.includes("/ios-simulator/")) input.push(path)
  })

  function device(request: Request) {
    const id = new URL(request.url()).searchParams.get("udid")

    if (id !== "a" && id !== "b") throw new Error("Unexpected simulator " + id)

    return id
  }

  await page.route("**/ios-simulator/snapshot?*", (route) => {
    const id = device(route.request())
    const index = devices[id].index
    const { frame, label } = gates[index]
    snapshots.push(id)

    return route.fulfill({
      json: {
        width: 100,
        height: 200,
        hierarchyKind: "accessibility",
        image: pictures[index].png,
        elements: [{ identifier: "station.gate", label, role: "Button", path: [0], ...frame }],
      },
    })
  })

  // Hold the cursor until the simulated display changes independently of any browser action.
  let stopped = false
  await page.route("**/ios-simulator/live-frame?*", async (route) => {
    const id = device(route.request())
    const state = devices[id]
    const after = new URL(route.request().url()).searchParams.get("after")

    if (after === id + "-" + state.index && !stopped) await state.changed.promise

    if (stopped) return route.abort()

    return route.fulfill({
      json: {
        kind: "frame",
        cursor: id + "-" + state.index,
        image: pictures[state.index].jpeg,
        pixelWidth: 100,
        pixelHeight: 200,
        capturedAt: new Date().toISOString(),
      },
    })
  })

  function publish(id: "a" | "b", index: number) {
    const state = devices[id]
    state.index = index
    state.changed.resolve()
    state.changed = Promise.withResolvers<void>()
  }

  function stop() {
    stopped = true
    devices.a.changed.resolve()
    devices.b.changed.resolve()
  }

  const panel = page.getByRole("region", { name: "Simulator workspace" })

  return {
    editor,
    reviews,
    sessionID,
    prompts,
    input,
    snapshots,
    reads,
    pictures,
    publish,
    stop,
    panel,
    watch: panel.getByRole("button", { name: "Watch live simulator", exact: true }),
    capture: panel.getByRole("button", { name: "Capture to inspect", exact: true }),
    tree: panel.getByRole("region", { name: "View hierarchy" }),
    photo: panel.getByRole("img", { name: "Simulator screenshot" }),
  }
}

test("watching a moving screen is passive and a review keeps the frame measured by Capture to inspect", async ({
  page,
}) => {
  const simulator = await openStation(page)

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].png)
    await simulator.tree.getByRole("treeitem", { name: /Gate 1/ }).click()
    await expect(simulator.panel.getByRole("heading", { name: "Gate 1" })).toBeVisible()
    await simulator.watch.click()
    await expect(simulator.capture).toHaveAttribute("aria-pressed", "true")
    await expect(simulator.panel.getByRole("button", { name: "Inspect", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    await expect(simulator.tree.getByRole("treeitem")).toHaveCount(0)
    await expect(simulator.panel.getByRole("heading", { name: "Gate 1" })).toHaveCount(0)
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)
    simulator.publish("a", 1)
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[1].jpeg)
    await simulator.photo.evaluate((img: HTMLImageElement) => img.decode())
    await expect(simulator.photo).toBeInViewport()
    await page.clock.fastForward(10_000)
    const viewport = simulator.panel.getByRole("region", { name: "Simulator image viewport" })
    await expect(viewport.getByRole("region", { name: "Control simulator screen" })).toHaveCount(0)
    await simulator.photo.click({ button: "right" })
    await expect(page.getByRole("dialog", { name: "Review comment" })).toHaveCount(0)
    expect(simulator.snapshots).toEqual(["a"])
    expect(simulator.prompts).toEqual([])
    expect(simulator.input).toEqual([])

    const next = await holdRoute(page, "**/ios-simulator/snapshot?*")

    try {
      await simulator.capture.click()
      await next.arrived
      await expect(simulator.tree.getByRole("treeitem")).toHaveCount(0)
      await expect(viewport.getByRole("button", { name: /Gate [12]/ })).toHaveCount(0)
    } finally {
      next.release()
    }

    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[1].png)
    await expect(simulator.tree.getByRole("treeitem", { name: /Gate 2/ })).toBeVisible()
    await viewport.getByRole("button", { name: "Gate 2", exact: true }).click({ button: "right" })
    const comment = page.getByRole("dialog", { name: "Review comment" })
    const instruction = "Center the current gate label."
    await comment.getByRole("textbox", { name: "Review comment" }).fill(instruction)
    simulator.publish("a", 2)
    await comment.getByRole("button", { name: "Comment", exact: true }).click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[1].png)
    const composer = page.locator('[data-component="composer"]').filter({ has: simulator.editor })
    await expect(composer.getByText(instruction, { exact: true })).toBeVisible()
    await simulator.watch.click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[2].jpeg)
    expect(simulator.snapshots).toEqual(["a", "a"])
    expect(simulator.prompts).toEqual([])
    const sent = page.waitForRequest("**/api/session/" + simulator.sessionID + "/prompt")
    await composer.getByRole("button", { name: "Send", exact: true }).click()
    const { metadata } = (await sent).postDataJSON()
    expect(metadata.comments).toEqual([expect.objectContaining({ origin: "ios-simulator", comment: instruction })])
    const record = IosReview.composerDraft(metadata.comments[0])

    if (!record) throw new Error("Expected a simulator review on the ordinary Send request")
    expect(record).toMatchObject({
      udid: "a",
      identifier: "station.gate",
      accessibilityPath: { kind: "accessibility", path: [0] },
      screen: { width: 100, height: 200 },
    })
    expect(JSON.parse(record.properties ?? "{}").ax).toMatchObject({
      label: "Gate 2",
      units: "pt",
      frame: gates[1].frame,
    })
    await expect.poll(() => simulator.prompts).toEqual([simulator.sessionID])

    // The server lists the sent record. Its before image is available only from this browser's capture.
    simulator.reviews.records.set(record.id, {
      ...record,
      status: "OPEN",
      revision: 1,
      createdAt: new Date().toISOString(),
      replies: [],
      attempts: [],
    })
    await simulator.capture.click()
    await simulator.tree.getByRole("treeitem", { name: /Gate 3/ }).click()
    const properties = simulator.panel.getByRole("region", { name: "Properties", exact: true })
    await properties.getByText("Review evidence", { exact: true }).click()
    const evidence = properties.getByRole("article").filter({ hasText: instruction })
    await evidence.getByText("Compare target", { exact: true }).click()
    const saved = evidence.getByRole("img", { name: "Saved capture" })
    await expect(saved).toHaveAttribute("src", simulator.pictures[1].badge)
    const png = (await saved.getAttribute("src"))!.split(",")[1]
    await writeFile(test.info().outputPath("captured-gate.png"), Buffer.from(png, "base64"))
  } finally {
    simulator.stop()
  }
})

test("watching follows the selected phone and stops reading when its tab closes", async ({ page }) => {
  const simulator = await openStation(page)
  const side = page.locator("#review-panel")
  const add = side.getByRole("button", { name: "Add tab", exact: true })
  const launcher = side.getByRole("button", { name: /^iOS Simulator/ })
  await side.getByRole("button", { name: /^Review/ }).click()
  await add.click()
  await launcher.click()
  await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].png)
  const old = await holdRoute(page, /\/live-frame\?[^#]*\bafter=a-0\b/)
  const incoming = await holdRoute(page, /\/(?:live-frame|frame|snapshot)\?[^#]*\budid=b\b/)
  const active = await holdRoute(page, /\/live-frame\?[^#]*\bafter=b-3\b/)

  try {
    await simulator.watch.click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)
    const a = await old.arrived
    const leftA = page.waitForEvent("requestfailed", (request) => request === a)
    await simulator.panel.getByRole("button", { name: /^Simulator device/ }).click()
    await page.getByRole("option", { name: "Phone B", exact: true }).click()
    await incoming.arrived
    await leftA
    simulator.publish("a", 1)
    old.release()
    const sources = await simulator.photo.evaluateAll((images: HTMLImageElement[]) => images.map((img) => img.src))
    expect(sources).not.toContain(simulator.pictures[0].jpeg)
    expect(sources).not.toContain(simulator.pictures[0].png)
    expect(sources).not.toContain(simulator.pictures[1].jpeg)
    await expect(simulator.tree.getByRole("treeitem")).toHaveCount(0)
    incoming.release()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[3].jpeg)
    const b = await active.arrived
    const closed = page.waitForEvent("requestfailed", (request) => request === b)
    const tab = side.getByRole("tab", { name: "iOS Simulator", exact: true })
    await tab.locator("..").getByRole("button", { name: "Close tab", exact: true }).click()
    await closed
    await expect(simulator.panel).toHaveCount(0)
    const requestsAtClose = simulator.reads.length
    simulator.publish("b", 2)
    active.release()
    await page.clock.fastForward(10_000)
    expect(simulator.reads).toHaveLength(requestsAtClose)
    await add.click()
    await launcher.click()
    await expect(simulator.capture).toHaveAttribute("aria-pressed", "true")
    await expect(simulator.panel.getByRole("button", { name: /^Simulator device/ })).toContainText("Phone B")
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[2].jpeg)
    await page.reload()
    await expect(simulator.capture).toHaveAttribute("aria-pressed", "true")
    await expect(simulator.panel.getByRole("button", { name: /^Simulator device/ })).toContainText("Phone B")
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[2].jpeg)
    expect(simulator.snapshots).toEqual(["a"])
    expect(simulator.input).toEqual([])
    expect(simulator.prompts).toEqual([])
  } finally {
    old.release()
    incoming.release()
    active.release()
    simulator.stop()
  }
})
