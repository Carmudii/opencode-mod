import { changedScreen, dismissSimulatorError, expectSimulatorError } from "../utils/ios-toast"
import { setTimeout as captureDelay } from "node:timers/promises"
import { writeFile } from "node:fs/promises"
import { expect, test } from "@playwright/test"
import { sessionHref } from "../utils/app"
import { holdGestureDecode, mockIosReview, mockReviewPhones, openInteractScreen } from "../utils/ios-review"
import { holdInteractFrames, scrollingCollection } from "../utils/ios-scrolled-collection"
import { pinchTrackpad, webkitPinch } from "../utils/ios-viewport"
import { openSession } from "../utils/workspace"

for (const scenario of ["recover", "input", "pause", "dispatch wake", "reordered", "switch session"] as const) {
  test(`simulator live viewport: ${scenario}`, async ({ page }) => {
    await openSession(page, {
      name: "Live",
      seed: { panes: { ses_live: { review: true } } },
      ...(scenario === "switch session" && {
        sessions: [
          { id: "ses_live", title: "Live" },
          { id: "ses_next", title: "Next session" },
        ],
      }),
    })
    await mockIosReview(page, "ses_live")
    await page.route("**/ios-simulator/snapshot?*", (route) =>
      route.fulfill({ status: 503, json: { message: "Inspection unavailable" } }),
    )

    const images = await page.evaluate(() => {
      const canvas = document.createElement("canvas")
      canvas.width = 100
      canvas.height = 200
      const context = canvas.getContext("2d")!

      return ["red", "blue"].map((color) => {
        context.fillStyle = color
        context.fillRect(0, 0, 100, 200)

        return canvas.toDataURL("image/jpeg")
      })
    })

    const release = Promise.withResolvers<void>()
    let failFrame = false
    let recovering = false
    const recovered = Promise.withResolvers<void>()
    const failed = Promise.withResolvers<void>()
    const idleFrame = Promise.withResolvers<void>()
    let previousFrame = performance.now()
    let applied = false
    let count = 0
    let reorderedReads = 0
    const epoch = Date.now()
    await page.route("**/ios-simulator/devices", (r) =>
      r.fulfill({ json: { devices: [{ udid: "A", name: "Phone" }] } }),
    )
    await page.route("**/ios-simulator/capabilities?*", (r) => r.fulfill({ json: { capabilities: { frame: true } } }))
    await page.route("**/ios-simulator/frame?*", async (r) => {
      const now = performance.now()
      const interval = now - previousFrame
      previousFrame = now
      count++

      if (scenario === "recover" && failFrame) {
        failFrame = false
        recovering = true
        await r.fulfill({ status: 503, json: { message: "Frame unavailable" } })
        failed.resolve()

        return
      }

      if (scenario === "recover" && recovering) {
        recovered.resolve()
        await release.promise
      }

      if (scenario === "reordered" && applied) {
        reorderedReads++

        if (reorderedReads > 2) await release.promise
      }

      await r.fulfill({
        json: {
          image: images[scenario === "reordered" ? Number(reorderedReads === 1) : Number(recovering || applied)],
          pixelWidth: 100,
          pixelHeight: 200,
          ...(new URL(r.request().url()).searchParams.get("mode") !== "passive" && {
            logicalWidth: 100,
            logicalHeight: 200,
          }),
          ...(scenario === "dispatch wake" && {
            reference: { pixelWidth: 100, pixelHeight: 200, capturedAt: new Date().toISOString() },
          }),
          capturedAt: new Date(
            scenario === "reordered" ? epoch + (reorderedReads === 1 ? 200 : 100) : Date.now(),
          ).toISOString(),
        },
      })

      if (count > 8 && interval >= 600) idleFrame.resolve()
    })
    const actions: number[] = []
    await page.route("**/ios-simulator/action", async (r) => {
      actions.push(r.request().postDataJSON().action.x)

      if (scenario === "dispatch wake") applied = true

      if (actions.length === 1) await release.promise
      await r.fulfill({ json: { ok: true } })
    })
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    const panel = page.getByRole("region", { name: "Simulator workspace" })
    await panel.getByRole("button", { name: "Interact", exact: true }).click()
    const surface = panel.getByRole("region", { name: "Control simulator screen" })
    await expect(surface).toHaveAttribute("aria-disabled", "false")
    const image = panel.getByRole("img", { name: "Simulator screenshot" })

    if (scenario === "reordered") {
      applied = true

      try {
        await expect.poll(() => reorderedReads).toBeGreaterThan(2)
        await expect(image).toHaveAttribute("src", images[1], { timeout: 1000 })
      } finally {
        release.resolve()
      }

      return
    }

    if (scenario === "recover") {
      await image.evaluate((el) => el.setAttribute("data-original-node", "yes"))
      failFrame = true
      await failed.promise
      await recovered.promise
      await expect(image).toHaveAttribute("src", images[0])
      release.resolve()
      await expect(image).toHaveAttribute("src", images[1])
      await expect(image).toHaveAttribute("data-original-node", "yes")

      return
    }

    if (scenario === "dispatch wake") {
      await idleFrame.promise

      try {
        await surface.click()
        await expect(image).toHaveAttribute("src", images[1], { timeout: 350 })
      } finally {
        release.resolve()
      }

      return
    }

    const rect = await surface.boundingBox()

    if (!rect) throw new Error("No simulator input surface")

    for (const fraction of [0.2, 0.5, 0.8]) {
      await page.mouse.click(rect.x + rect.width * fraction, rect.y + rect.height / 2)

      if (fraction === 0.2) await expect.poll(() => actions.length).toBe(1)
    }

    expect(actions).toHaveLength(1)

    if (scenario === "switch session") {
      const aborted = page.waitForEvent("requestfailed", (r) => r.url().endsWith("/ios-simulator/action"))

      try {
        await page.locator(`[data-titlebar-tab-link][href="${sessionHref("ses_next")}"]`).click()
        await aborted
        await expect(surface).toHaveCount(0)
      } finally {
        release.resolve()
      }

      await page.clock.install()
      await page.clock.fastForward(5000)
      expect(actions).toHaveLength(1)

      return
    }

    if (scenario === "pause") {
      const visibility = (hidden: boolean) =>
        page.evaluate((value) => {
          Object.defineProperty(document, "hidden", { configurable: true, value })
          document.dispatchEvent(new Event("visibilitychange"))
        }, hidden)

      await visibility(true)
      await expect(surface).toHaveAttribute("aria-disabled", "true")
      release.resolve()
      const paused = count
      await page.clock.install()
      await page.clock.fastForward(15_000)
      expect(count).toBe(paused)
      await visibility(false)
      await expect(surface).toHaveAttribute("aria-disabled", "false")
      await surface.click()
      await expect.poll(() => actions.length).toBe(2)
      expect(Math.abs(actions[1] - 50)).toBeLessThanOrEqual(1)

      return
    }

    release.resolve()
    await expect.poll(() => actions.length).toBe(3)

    for (const [i, x] of actions.entries()) expect(Math.abs(x - [20, 50, 80][i])).toBeLessThanOrEqual(1)
  })
}

test("live frames follow motion and back off on repeated JPEGs", async ({ page }, info) => {
  await openSession(page, { name: "Motion", seed: { panes: { ses_motion: { review: true } } } })
  await mockIosReview(page, "ses_motion")
  await page.route("**/ios-simulator/snapshot?*", (route) =>
    route.fulfill({ status: 503, json: { message: "Inspection unavailable" } }),
  )

  const images = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = 393
    canvas.height = 852
    const ctx = canvas.getContext("2d")!
    const pixels = ctx.createImageData(canvas.width, canvas.height)
    let seed = 42

    for (let i = 0; i < pixels.data.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      pixels.data[i] = seed >>> 24
      pixels.data[i + 1] = seed >>> 16
      pixels.data[i + 2] = seed >>> 8
      pixels.data[i + 3] = 255
    }

    ctx.putImageData(pixels, 0, 0)

    return ["red", "blue"].map((color) => {
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 120, 120)

      return canvas.toDataURL("image/jpeg", 0.75)
    })
  })

  await page.route("**/ios-simulator/devices", (route) =>
    route.fulfill({ json: { devices: [{ udid: "motion", name: "Motion phone" }] } }),
  )
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Performance.enable", { timeDomain: "threadTicks" })

  const taskTime = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics")

    return metrics.find((metric) => metric.name === "TaskDuration")!.value
  }

  const times: number[] = []
  const done = Promise.withResolvers<void>()
  let active = 0
  let peak = 0
  let startCPU = 0
  let endCPU = 0
  let idleStartCPU = 0
  let idleEndCPU = 0
  await page.route("**/ios-simulator/frame?*", async (route) => {
    peak = Math.max(peak, ++active)
    const index = times.push(performance.now()) - 1

    if (index === 2) startCPU = await taskTime()

    if (index === 14) endCPU = await taskTime()

    if (index === 24) idleStartCPU = await taskTime()

    if (index === 26) idleEndCPU = await taskTime()
    // Model capture service time. Changing screenshots from a slow backend must not trigger immediate repolling.

    if (index >= 27) await captureDelay(150)
    await route.fulfill({
      json: {
        image: images[index < 15 || index >= 27 ? index % 2 : 0],
        pixelWidth: 393,
        pixelHeight: 852,
        ...(new URL(route.request().url()).searchParams.get("mode") !== "passive" && {
          logicalWidth: 393,
          logicalHeight: 852,
        }),
        capturedAt: new Date().toISOString(),
      },
    })
    active--

    if (index === 33) done.resolve()
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  await panel.getByRole("button", { name: "Interact", exact: true }).click()
  await done.promise
  const period = (times[14] - times[2]) / 12
  const idle = (times[26] - times[24]) / 2

  const metrics = {
    motionPeriodMs: period,
    motionFPS: 1000 / period,
    idlePeriodMs: idle,
    peak,
    idleRendererThreadCPUPercent: ((idleEndCPU - idleStartCPU) * 100000) / (times[26] - times[24]),
    slowCapturePeriodMs: (times[33] - times[29]) / 4,
    rendererThreadCPUPercent: ((endCPU - startCPU) * 100000) / (times[14] - times[2]),
    jpegBytes: Math.floor(images[0].split(",")[1].length * 0.75),
  }

  const path = info.outputPath("cadence.json")
  await writeFile(path, JSON.stringify(metrics, null, 2))
  await info.attach("cadence", { path, contentType: "application/json" })
  expect(peak).toBe(1)
  expect(period).toBeGreaterThan(25)
  expect(period).toBeLessThan(85)
  expect(idle).toBeGreaterThan(350)
  expect(metrics.slowCapturePeriodMs).toBeGreaterThan(205)
})

test("passive playback checks long presses and sends taps at calibrated coordinates", async ({ page }) => {
  await page.clock.install()
  await openSession(page, { name: "Calibration", seed: { panes: { ses_calibration: { review: true } } } })
  await mockIosReview(page, "ses_calibration")
  await page.route("**/ios-simulator/snapshot?*", (r) => r.fulfill({ status: 503, json: { message: "Unavailable" } }))
  await page.route("**/ios-simulator/devices", (r) =>
    r.fulfill({ json: { devices: [{ udid: "phone", name: "Phone" }] } }),
  )
  // Simulate a half turn: the aspect and point dimensions stay identical.
  // The motion encoder scales to 40% and uses a different JPEG quality from the official still.

  const images = await page.evaluate(() => {
    return ["upright", "rotated", "motionA", "motionB", "retarget"].map((scene) => {
      const rotated = scene !== "upright"

      return [1, 0.4].map((scale) => {
        const c = document.createElement("canvas")
        c.width = Math.round(1179 * scale)
        c.height = Math.round(2556 * scale)
        const ctx = c.getContext("2d")!
        const gradient = ctx.createLinearGradient(0, 0, c.width, c.height)
        gradient.addColorStop(0, rotated ? "blue" : "red")
        gradient.addColorStop(1, rotated ? "red" : "blue")
        ctx.fillStyle = gradient
        ctx.fillRect(0, 0, c.width, c.height)

        if (scene.startsWith("motion") || scene === "retarget") {
          ctx.fillStyle = scene === "motionA" ? "white" : "green"
          ctx.fillRect(c.width * 0.05, c.height * 0.1, c.width * 0.25, c.height * 0.18)
        }

        if (scene === "retarget") {
          ctx.fillStyle = "white"
          ctx.fillRect(c.width * 0.47, c.height * 0.47, c.width * 0.06, c.height * 0.06)
        }

        return c.toDataURL("image/jpeg", scale === 1 ? 0.92 : 0.75)
      })
    })
  })

  let latest = 0
  let measured = 0
  let passive = 0
  let calibration = 0
  let taps = 0
  let keys = 0
  const first = Promise.withResolvers<void>()
  await page.route("**/ios-simulator/frame?*", async (r) => {
    const visual = new URL(r.request().url()).searchParams.get("mode") === "passive"

    if (visual) passive++
    else if (
      (await page.getByRole("button", { name: "Interact", exact: true }).getAttribute("aria-pressed")) === "true"
    ) {
      // Inspect can prewarm its own calibration before Interact opens.
      if (++calibration === 1) await first.promise
    }

    await r.fulfill({
      json: {
        image: images[visual ? (latest === 2 ? 2 + (passive % 2) : latest) : measured][visual ? 1 : 0],
        pixelWidth: visual ? 472 : 1179,
        pixelHeight: visual ? 1022 : 2556,
        ...(!visual && { logicalWidth: 393, logicalHeight: 852 }),
        capturedAt: new Date().toISOString(),
      },
    })
  })
  await page.route("**/ios-simulator/action", async (r) => {
    if (["tap", "longPress"].includes(r.request().postDataJSON().action.type)) taps++
    else keys++
    await r.fulfill({ json: { ok: true } })
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const image = panel.getByRole("img", { name: "Simulator screenshot" })
  await expect(image).toHaveAttribute("src", images[0][1])
  expect(passive).toBeGreaterThan(0)
  await panel.getByRole("button", { name: "Interact", exact: true }).click()
  const surface = panel.getByRole("region", { name: "Control simulator screen" })
  await expect(surface).toHaveAttribute("aria-disabled", "true")
  await panel.getByRole("button", { name: "Enter", exact: true }).click()
  await expect.poll(() => keys).toBe(1)
  first.resolve()
  await expect(surface).toHaveAttribute("aria-disabled", "false")
  latest = 1
  await expect(image).toHaveAttribute("src", images[1][1])
  await surface.click({ delay: 550 })
  const warning = await expectSimulatorError(panel, changedScreen)
  expect(taps).toBe(0)
  await dismissSimulatorError(warning)
  measured = 1
  await expect(image).toHaveAttribute("src", images[1][1])
  await surface.click()
  await expect.poll(() => taps).toBe(1)
  latest = 2
  const count = passive
  await expect.poll(() => passive).toBeGreaterThan(count + 2)
  await surface.click()
  await expect.poll(() => taps).toBe(2)
  latest = 4
  await expect(image).toHaveAttribute("src", images[4][1])
  await surface.click({ delay: 550 })
  await expectSimulatorError(panel, changedScreen)
  expect(taps).toBe(2)

  latest = measured
  await expect(image).toHaveAttribute("src", images[1][1])
  const beforeExpiry = calibration
  await page.clock.fastForward(1250)
  await expect(surface).toHaveAttribute("aria-disabled", "false")
  await surface.click()
  await expect.poll(() => taps).toBe(3)
  await expect.poll(() => calibration).toBeGreaterThan(beforeExpiry)
})

test("Interact sends taps during a background calibration and pauses on rotation", async ({ page }, info) => {
  await page.clock.install()
  await page.setViewportSize({ width: 2300, height: 1800 })
  await openSession(page, { name: "Reference", seed: { panes: { ses_reference: { review: true } } } })
  await mockIosReview(page, "ses_reference")
  await page.route("**/ios-simulator/snapshot?*", (r) =>
    r.fulfill({ status: 503, json: { message: "Inspection unavailable" } }),
  )
  await page.route("**/ios-simulator/devices", (r) =>
    r.fulfill({ json: { devices: [{ udid: "ref", name: "Phone" }] } }),
  )

  const images = await page.evaluate(() =>
    [
      [472, 1022],
      [1179, 2556],
    ].map(([w, h]) => {
      const c = document.createElement("canvas")
      c.width = w
      c.height = h

      return c.toDataURL("image/jpeg")
    }),
  )

  let mode: "scaled" | "full" | "stale" | "rotated" = "scaled"
  let calibration = 0
  let taps = 0
  let delivered: { x: number; y: number } | undefined
  let passive = 0
  let blocked: ReturnType<typeof Promise.withResolvers<void>> | undefined
  await page.route("**/ios-simulator/frame?*", async (r) => {
    const visual = new URL(r.request().url()).searchParams.get("mode") === "passive"
    const scaled = visual && mode !== "full"

    if (!visual) {
      calibration++
      await blocked?.promise
    }

    const time = Date.now() - 3600_000
    await r.fulfill({
      json: {
        image: images[scaled ? 0 : 1],
        pixelWidth: scaled ? 472 : 1179,
        pixelHeight: scaled ? 1022 : 2556,
        ...(!visual && { logicalWidth: 393, logicalHeight: 852 }),
        capturedAt: new Date(time).toISOString(),
        ...(visual && {
          reference: {
            pixelWidth: mode === "rotated" ? 2556 : 1179,
            pixelHeight: mode === "rotated" ? 1179 : 2556,
            capturedAt: new Date(time - { stale: 10000, scaled: 300, full: -200, rotated: 0 }[mode]).toISOString(),
          },
        }),
      },
    })

    if (visual) passive++
  })
  await page.route("**/ios-simulator/action", async (r) => {
    const { action } = r.request().postDataJSON()

    if (action.type === "tap") {
      taps++
      delivered = action
    }

    await r.fulfill({ json: { ok: true } })
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const img = panel.getByRole("img", { name: "Simulator screenshot" })
  await expect(img).toHaveAttribute("src", images[0])
  await panel.getByRole("button", { name: "Interact", exact: true }).click()
  const surface = panel.getByRole("region", { name: "Control simulator screen" })
  await expect(surface).toHaveAttribute("aria-disabled", "false")
  const initial = calibration
  const zoom = panel.getByRole("button", { name: "Zoom in" })

  for (let i = 0; i < 6; i++) await zoom.click()
  await expect(panel.getByRole("button", { name: "Reset image zoom" })).toHaveText("400%")
  const measuredBoxes = []
  let scaledBox: { width: number; height: number } | undefined

  for (const kind of ["scaled", "full"] as const) {
    mode = kind
    const count = passive
    await page.clock.fastForward(1250)
    await expect.poll(() => passive).toBeGreaterThan(count)
    await expect(img).toHaveAttribute("src", images[kind === "scaled" ? 0 : 1])
    const box = await surface.boundingBox()

    if (!box) throw new Error("Missing touch surface")

    const display = await img.boundingBox()
    expect(display).toEqual(box)

    if (kind === "scaled") scaledBox = box
    else {
      expect(Math.abs(box.height - scaledBox!.height), "touch overlay height across encoding resolutions").toBeLessThan(
        0.5,
      )
      expect(Math.abs(box.width - scaledBox!.width), "touch overlay width across encoding resolutions").toBeLessThan(
        0.5,
      )
    }

    const hit = await img.evaluate((node) => {
      const area = node.closest(".sim-stage")!.getBoundingClientRect()
      const box = node.getBoundingClientRect()

      const x = Math.ceil(
        Math.max(area.left, box.left) + (Math.min(area.right, box.right) - Math.max(area.left, box.left)) * 0.3,
      )

      const y = Math.ceil(
        Math.max(area.top, box.top) + (Math.min(area.bottom, box.bottom) - Math.max(area.top, box.top)) * 0.6,
      )

      return {
        x,
        y,
        logicalX: Math.floor(((x - box.left) * 393) / box.width),
        logicalY: Math.floor(((y - box.top) * 852) / box.height),
      }
    })

    await page.mouse.click(hit.x, hit.y)
    await expect.poll(() => taps).toBe(kind === "scaled" ? 1 : 2)
    expect(delivered).toMatchObject({ x: hit.logicalX, y: hit.logicalY })
    measuredBoxes.push({ kind, box, hit, delivered })
    expect(calibration).toBe(initial)
  }

  await writeFile(info.outputPath("encoding-rects.json"), JSON.stringify(measuredBoxes))
  mode = "stale"
  blocked = Promise.withResolvers<void>()
  const count = passive
  await page.clock.fastForward(1500)
  await expect.poll(() => passive).toBeGreaterThan(count)
  await expect(img).toHaveAttribute("src", images[0])
  await surface.click()
  await expect.poll(() => calibration).toBeGreaterThan(initial)
  await expect.poll(() => taps).toBe(3)
  blocked.resolve()
  mode = "rotated"
  await expect(surface).toHaveAttribute("aria-disabled", "true")
  expect(taps).toBe(3)
})

for (const width of [1440, 390]) {
  test(`simulator loading toast fits at ${width}px and yields to a capture error`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.emulateMedia({ reducedMotion: "reduce" })
    await openSession(page, { name: "Loading", seed: { panes: { ses_loading: { review: true } } } })
    await mockIosReview(page, "ses_loading")
    const release = Promise.withResolvers<void>()
    await page.route("**/ios-simulator/devices", (r) =>
      r.fulfill({ json: { devices: [{ udid: "A", name: "Phone" }] } }),
    )
    await page.route("**/ios-simulator/snapshot?*", () => {})
    await page.route("**/ios-simulator/frame?*", async (r) => {
      await release.promise
      await r.fulfill({ status: 503, json: { message: "Capture unavailable" } })
    })
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })

    if (width === 390) {
      await page.getByRole("tab", { name: "More...", exact: true }).click()
      await page
        .getByRole("dialog", { name: "More options" })
        .getByRole("button", { name: /^iOS Simulator/ })
        .click()
    }

    const stage = page.getByRole("region", { name: "Simulator image viewport" })
    const toast = page.locator(".toast-v2--loading").filter({ hasText: "Loading simulator…" })

    try {
      await expect(toast).toBeVisible()
      await expect(stage.getByRole("status")).toHaveCount(0)
      await page.screenshot({ path: info.outputPath("loading.png") })
      const size = await toast.boundingBox()
      expect(size!.width).toBeLessThanOrEqual(width)
    } finally {
      release.resolve()
    }

    await expectSimulatorError(page.getByRole("region", { name: "Simulator workspace" }), "Capture unavailable")
    await expect(toast).toHaveCount(0)
  })
}

test("returning to Interact paints fresh calibration before the next passive response", async ({ page }, info) => {
  await openSession(page, { name: "Resume", seed: { panes: { ses_resume: { review: true } } } })
  await mockIosReview(page, "ses_resume")
  await page.route("**/ios-simulator/devices", (r) => r.fulfill({ json: { devices: [{ udid: "A", name: "Phone" }] } }))
  await page.route("**/ios-simulator/snapshot?*", (r) =>
    r.fulfill({ status: 503, json: { message: "Inspection unavailable" } }),
  )

  const images = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = 100
    canvas.height = 200
    const context = canvas.getContext("2d")!

    return ["red", "blue"].map((color) => {
      context.fillStyle = color
      context.fillRect(0, 0, 100, 200)

      return canvas.toDataURL("image/jpeg")
    })
  })

  let returning = false
  const calibration = Promise.withResolvers<void>()
  const received = Promise.withResolvers<void>()
  let passive = 0
  await page.route("**/ios-simulator/frame?*", async (r) => {
    const calibrated = new URL(r.request().url()).searchParams.get("mode") === "calibrated"

    if (returning && calibrated) await calibration.promise

    if (returning && !calibrated) {
      passive++
      await captureDelay(800)
    }

    await r.fulfill({
      json: {
        image: images[returning ? 1 : 0],
        pixelWidth: 100,
        pixelHeight: 200,
        ...(calibrated && { logicalWidth: 100, logicalHeight: 200 }),
        capturedAt: new Date().toISOString(),
      },
    })

    if (returning && calibrated) received.resolve()
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  await panel.getByRole("button", { name: "Interact", exact: true }).click()
  const surface = panel.getByRole("region", { name: "Control simulator screen" })
  const img = panel.getByRole("img", { name: "Simulator screenshot" })
  await expect(surface).toHaveAttribute("aria-disabled", "false")

  const hide = (hidden: boolean) =>
    page.evaluate((value) => {
      Object.defineProperty(document, "hidden", { configurable: true, value })
      document.dispatchEvent(new Event("visibilitychange"))
    }, hidden)

  await hide(true)
  await expect(surface).toHaveAttribute("aria-disabled", "true")
  returning = true
  await hide(false)
  await expect(img).toHaveAttribute("src", images[0])
  await expect(surface).toHaveAttribute("aria-disabled", "true")
  const waiting = "Screen input is waiting for measured simulator dimensions."
  const toast = page.locator(".toast-v2--loading").filter({ hasText: waiting })
  await expect(toast).toBeVisible()
  await expect(panel.getByText(waiting, { exact: true })).toHaveCount(0)
  calibration.resolve()
  await received.promise
  const start = performance.now()
  await img.evaluate(
    (el, src) =>
      new Promise<void>((resolve) => {
        const ready = () => {
          if (el.getAttribute("src") === src && el instanceof HTMLImageElement && el.complete) {
            el.removeEventListener("load", ready)
            resolve()
          }
        }

        el.addEventListener("load", ready)
        ready()
      }),
    images[1],
  )
  const elapsed = performance.now() - start
  await expect(toast).toHaveCount(0)
  await writeFile(
    info.outputPath("resume.json"),
    JSON.stringify({ calibrationToDecodedMs: elapsed, passiveRequests: passive }),
  )
  expect(elapsed).toBeLessThan(400)
  await expect(surface).toHaveAttribute("aria-disabled", "false")
})

test("a held simulator drag moves before release, coalesces pending motion, and never replays a tap", async ({
  page,
}) => {
  await openSession(page, { name: "Pointer", seed: { panes: { ses_pointer: { review: true } } } })
  await mockIosReview(page, "ses_pointer")
  const image = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = 100
    canvas.height = 200
    return canvas.toDataURL("image/jpeg")
  })
  const udid = "11111111-2222-4333-8444-555555555555"
  await page.route("**/ios-simulator/snapshot?*", (r) => r.fulfill({ status: 503, json: { message: "No inspection" } }))
  await page.route("**/ios-simulator/devices", (r) => r.fulfill({ json: { devices: [{ udid, name: "Pointer" }] } }))
  await page.route("**/ios-simulator/capabilities?*", (r) =>
    r.fulfill({ json: { capabilities: { frame: true, pointer: true } } }),
  )
  await page.route("**/ios-simulator/frame?*", (r) =>
    r.fulfill({
      json: {
        image,
        pixelWidth: 100,
        pixelHeight: 200,
        logicalWidth: 100,
        logicalHeight: 200,
        pointer: true,
        pointerGeometry: udid,
        capturedAt: new Date().toISOString(),
      },
    }),
  )
  const phases: { phase: string; sequence: number; gesture: string; x: number }[] = []
  let support: "accepted" | "unavailable" | "disconnect" = "accepted"
  const held = Promise.withResolvers<void>()
  const actions: unknown[] = []
  await page.route("**/ios-simulator/action", (r) => {
    actions.push(r.request().postDataJSON())
    return r.fulfill({ json: { ok: true } })
  })
  await page.route("**/ios-simulator/pointer", async (r) => {
    const message = r.request().postDataJSON()
    phases.push(message)
    if (message.phase === "move" && phases.filter((p) => p.phase === "move").length === 1) await held.promise
    if (support === "disconnect" && message.phase === "down") return r.abort()
    await r.fulfill({ json: { status: support === "unavailable" ? "unavailable" : "accepted" } })
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  await panel.getByRole("button", { name: "Interact", exact: true }).click()
  const surface = panel.getByRole("region", { name: "Control simulator screen" })
  await expect(surface).toHaveAttribute("aria-disabled", "false")
  const rect = (await surface.boundingBox())!
  const x = (f: number) => rect.x + rect.width * f
  const y = rect.y + rect.height / 2
  await page.mouse.move(x(0.2), y)
  await page.mouse.down()
  try {
    await expect.poll(() => phases[0]?.phase).toBe("down")
    await page.mouse.move(x(0.4), y)
    await expect.poll(() => phases.some((p) => p.phase === "move")).toBe(true)
    await page.mouse.move(x(0.8), y, { steps: 12 })
    expect(phases.filter((p) => p.phase === "move")).toHaveLength(1)
  } finally {
    held.resolve()
    await page.mouse.up()
  }
  await expect.poll(() => phases.at(-1)?.phase).toBe("up")
  expect(new Set(phases.map((p) => p.gesture)).size).toBe(1)
  expect(phases.map((p) => p.sequence)).toEqual(phases.map((_, i) => i))
  expect(phases.at(-1)!.x).toBeGreaterThan(70)
  expect(actions).toEqual([])

  phases.length = 0
  await page.mouse.wheel(0, 32)
  await expect.poll(() => phases.at(-1)?.phase).toBe("up")
  expect(phases.map((p) => p.phase)).toEqual(["down", "move", "up"])
  phases.length = 0
  await surface.dispatchEvent("wheel", { deltaY: 120, clientX: x(0.1), clientY: rect.y })
  await page.mouse.move(x(0.6), y)
  await page.mouse.down()
  try {
    await expect.poll(() => phases[0]?.x).toBeGreaterThan(50)
    await page.evaluate(() => window.dispatchEvent(new Event("blur")))
    await expect.poll(() => phases.at(-1)?.phase).toBe("cancel")
  } finally {
    await page.mouse.up()
  }
  expect(phases.map((p) => p.phase)).toEqual(["down", "cancel"])
  phases.length = 0
  support = "unavailable"
  await surface.click()
  await expect.poll(() => actions.length).toBe(1)
  expect(actions[0]).toMatchObject({ action: { type: "tap" } })
  phases.length = 0
  support = "disconnect"
  await surface.click()
  await expect.poll(() => phases.at(-1)?.phase).toBe("cancel")
  expect(actions).toHaveLength(1)
})

test("Interact keeps its manual zoom and routes ordinary wheel and touch to the guest", async ({ page }) => {
  const phone = await openInteractScreen(page)

  try {
    await phone.play()
    const toolbar = phone.panel.getByRole("group", { name: "Image zoom and pan" })
    const reset = toolbar.getByRole("button", { name: "Reset image zoom" })
    const imageSize = () => phone.image.evaluate((image) => [image.clientWidth, image.clientHeight])
    await expect(reset).toHaveText("100%")
    const fit = await imageSize()

    await page.mouse.move(phone.target.x, phone.target.y)
    await page.mouse.wheel(0, 40)
    await expect.poll(() => phone.pointers.at(-1)?.phase).toBe("up")
    const scroll = phone.pointers.filter((p) => p.phase !== "keepalive")
    expect(scroll.map((p) => p.phase)).toEqual(["down", "move", "up"])
    expect(scroll[2].y).toBeLessThan(scroll[0].y)
    await page.mouse.click(phone.target.x, phone.target.y)
    await expect.poll(() => phone.pointers.filter((p) => p.phase === "up").length).toBe(2)
    const tap = phone.pointers.at(-1)!
    expect(Math.abs(tap.x - 224)).toBeLessThanOrEqual(2)
    expect(Math.abs(tap.y - 530)).toBeLessThanOrEqual(2)

    const sent = phone.pointers.length
    await toolbar.getByRole("button", { name: "Zoom in", exact: true }).click()
    await expect(reset).toHaveText("150%")
    const enlarged = await imageSize()
    expect(enlarged[1]).toBeGreaterThan(fit[1])
    expect(await webkitPinch(page, phone.target, [1.2, 1.4])).toEqual([false, false, false, false])
    await expect(reset).toHaveText("150%")
    expect(await pinchTrackpad(page, phone.target, 1.4)).toBe(false)
    await expect(reset).toHaveText("150%")
    expect(await imageSize()).toEqual(enlarged)
    expect(phone.pointers).toHaveLength(sent)
    expect(phone.actions).toEqual([])
  } finally {
    phone.close()
  }
})

test("Interact keeps the Inspect picture then displays motion while input calibration is pending", async ({ page }) => {
  await openSession(page, { name: "Carousel", seed: { panes: { ses_carousel: { review: true } } } })
  await mockIosReview(page, "ses_carousel")
  await mockReviewPhones(page)
  const collection = await scrollingCollection(page)
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const screenshot = panel.getByRole("img", { name: "Simulator screenshot" })
  await panel.getByRole("button", { name: "Interact", exact: true }).click()
  const control = panel.getByRole("region", { name: "Control simulator screen" })
  await expect(control).toHaveAttribute("aria-disabled", "false")
  await panel.getByRole("button", { name: "Inspect", exact: true }).click()
  await expect(screenshot).toHaveAttribute("src", collection.images[0].png)
  await expect(panel.getByRole("treeitem", { name: /^Market 0 icon/ })).toBeVisible()
  const frames = await holdInteractFrames(page, collection.images[1].jpeg)
  try {
    await panel.getByRole("button", { name: "Interact", exact: true }).click()
    await frames.requested.promise
    await expect(screenshot).toBeVisible()
    await expect(screenshot).toHaveAttribute("src", collection.images[0].png)
    await expect(screenshot).toHaveJSProperty("naturalWidth", 402)
    await expect(page.getByText("Loading simulator…", { exact: true })).toHaveCount(0)
    const bounds = await screenshot.boundingBox()
    if (!bounds) throw new Error("Missing inspection image during Interact handoff")
    await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
    expect(frames.inputs).toEqual([])
    frames.motion.resolve()
    await expect(screenshot).toHaveAttribute("src", frames.landscape)
    await expect(screenshot).toHaveJSProperty("naturalWidth", 874)
    await expect(control).toHaveAttribute("aria-disabled", "true")
    frames.previous.resolve()
    await expect
      .poll(async () => {
        if ((await screenshot.getAttribute("src")) === collection.images[1].jpeg) return "reverted to portrait"

        return frames.measurements() > 1 ? "measuring landscape" : "waiting"
      })
      .toBe("measuring landscape")
    await expect(control).toHaveAttribute("aria-disabled", "true")
    const rotated = await screenshot.boundingBox()

    if (!rotated) throw new Error("Missing rotated simulator image")
    await page.mouse.click(rotated.x + rotated.width / 2, rotated.y + rotated.height / 2)
    frames.current.resolve()
    await expect(control).toHaveAttribute("aria-disabled", "false")
    await expect(screenshot).toHaveAttribute("src", frames.landscape)
    expect(frames.inputs).toEqual([])
  } finally {
    frames.motion.resolve()
    frames.previous.resolve()
    frames.current.resolve()
    collection.release()
  }
})

for (const mode of ["Capture", "Live"] as const) {
  test(`Interact scroll waits for delivered input and fresh collection cells in ${mode}`, async ({ page }) => {
    const releaseInput = Promise.withResolvers<void>()
    const nextFrame = Promise.withResolvers<void>()
    const move = Promise.withResolvers<void>()
    const phone = await openInteractScreen(page, {
      async onPointer(packet) {
        if (packet.phase === "move") {
          collection.scroll()
          move.resolve()
          await releaseInput.promise
        }
        return { status: "accepted" }
      },
    })
    const collection = await scrollingCollection(page)
    const inspect = phone.panel.getByRole("button", { name: "Inspect", exact: true })
    const interact = phone.panel.getByRole("button", { name: "Interact", exact: true })
    try {
      await phone.play()
      if (mode === "Live") {
        await inspect.click()
        await phone.panel.getByRole("button", { name: "Watch live simulator", exact: true }).click()
        await expect(phone.panel.getByRole("treeitem", { name: /^Order Book icon/ })).toBeVisible()
        await interact.click()
        await expect(phone.screen).toHaveAttribute("aria-disabled", "false")
      }
      const control = await phone.screen.boundingBox()
      if (!control) throw new Error("Missing simulator input surface")
      const x = control.x + control.width * 0.75
      const y = control.y + (control.height * 398) / 874
      await page.mouse.move(x, y)
      if (mode === "Capture") await page.mouse.wheel(70, 0)
      else {
        await page.mouse.down()
        await page.mouse.move(x - 65, y)
        await page.mouse.up()
      }
      await move.promise
      phone.advance()
      await expect(phone.image).toHaveAttribute("src", phone.departing)
      await collection.holdFramesUntil(nextFrame.promise)
      await inspect.click()
      await expect(inspect).toHaveAttribute("aria-pressed", "true")
      await expect(phone.image).toBeVisible()
      await expect(phone.image).toHaveAttribute("src", phone.departing)
      await expect(phone.image).toHaveJSProperty("naturalWidth", 472)
      await expect(page.getByText("Loading simulator…", { exact: true })).toHaveCount(0)
      await expect(phone.panel.getByRole("button", { name: /Order Book|Intermediate|Running Trade/ })).toHaveCount(0)
      const pendingBounds = await phone.image.boundingBox()
      if (!pendingBounds) throw new Error("Missing carousel preview")
      await page.mouse.click(
        pendingBounds.x + (pendingBounds.width * 330) / 402,
        pendingBounds.y + (pendingBounds.height * 398) / 874,
      )
      await expect(phone.panel.getByRole("heading", { name: /Order Book|Intermediate|Running Trade/ })).toHaveCount(0)
      expect(collection.reads).toBe(0)
      nextFrame.resolve()
      releaseInput.resolve()
      await collection.arrived
      await expect(phone.image).toBeVisible()
      await expect(phone.image).not.toHaveJSProperty("naturalWidth", 0)
      await expect(page.getByText("Loading simulator…", { exact: true })).toHaveCount(0)
      await expect(phone.panel.getByRole("button", { name: /Order Book|Intermediate|Running Trade/ })).toHaveCount(0)
      await expect(inspect).toHaveAttribute("aria-pressed", "true")
      await expect(phone.panel.getByRole("treeitem", { name: /Order Book|Intermediate/ })).toHaveCount(0)
      collection.release()
      const image = phone.panel.getByRole("img", { name: "Simulator screenshot" })
      await expect(image).toHaveAttribute("src", collection.images[1][mode === "Capture" ? "png" : "jpeg"])
      await expect(phone.panel.getByRole("button", { name: "Running Trade icon", exact: true })).toBeVisible()
      await expect(phone.panel.getByRole("button", { name: "Clipped sibling", exact: true })).toHaveCount(0)
      const rect = await image.boundingBox()
      if (!rect) throw new Error("Missing carousel screenshot")
      for (const [label, x, y] of [
        ["Running Trade icon", 330, 398],
        ["Running Trade label", 330, 437],
      ] as const) {
        await page.mouse.click(rect.x + (rect.width * x) / 402, rect.y + (rect.height * y) / 874)
        await expect(phone.panel.getByRole("heading", { name: label, exact: true })).toBeVisible()
      }
      expect(phone.pointers.filter((packet) => packet.phase !== "keepalive").map((packet) => packet.phase)).toEqual([
        "down",
        "move",
        "up",
      ])
    } finally {
      nextFrame.resolve()
      releaseInput.resolve()
      collection.release()
      phone.close()
    }
  })
}

test("a native drag follows screen coordinates when the button moves between frames", async ({ page }) => {
  const phone = await openInteractScreen(page, { movedButton: true })

  try {
    await phone.play()
    await page.mouse.move(phone.target.x, phone.target.y)
    await page.mouse.down()

    try {
      await expect.poll(() => phone.pointers[0]?.phase).toBe("down")
      phone.advance()
      await expect(phone.image).toHaveAttribute("src", phone.departing)
      await page.mouse.move(phone.target.x + 4, phone.target.y + 3)
      await expect.poll(() => phone.pointers.some((p) => p.phase === "move")).toBe(true)
    } finally {
      await page.mouse.up()
    }

    await expect.poll(() => phone.pointers.at(-1)?.phase).toBe("up")
    const contact = phone.pointers.filter((p) => p.phase !== "keepalive")
    expect(contact.map((p) => p.phase)).toEqual(["down", "move", "up"])
    expect(new Set(contact.map((p) => p.gesture)).size).toBe(1)
    expect(contact[0]).toMatchObject({ geometry: phone.geometry, width: 393, height: 852 })
    expect(Math.abs(contact[0].x - 224)).toBeLessThanOrEqual(2)
    expect(Math.abs(contact[0].y - 530)).toBeLessThanOrEqual(2)
    expect(phone.actions).toEqual([])
    await expect(phone.panel.getByRole("alert")).toHaveCount(0)
    await expect(page.locator(".toast-v2--error")).toHaveCount(0)
  } finally {
    phone.close()
  }
})

test("a stationary field with faint placeholder text accepts typing while the chart moves", async ({ page }) => {
  await page.clock.install()
  const phone = await openInteractScreen(page, { lowContrastField: true })

  try {
    await page.clock.fastForward(1500)
    await phone.play()
    await page.mouse.click(phone.target.x, phone.target.y)
    await page.keyboard.type("Gate 8")
    await expect
      .poll(() => phone.actions.map((action) => (action.type === "inputText" ? action.text : action.type)).join(""))
      .toBe("Gate 8")
    expect(phone.calibrations).toBe(1)
    expect(phone.pointers.map((packet) => packet.phase)).toEqual(["down", "up"])
    expect(Math.abs(phone.pointers[0].x - 100)).toBeLessThanOrEqual(2)
    expect(Math.abs(phone.pointers[0].y - 145)).toBeLessThanOrEqual(2)
    await expect(phone.screen).toBeFocused()
    await expect(phone.panel.getByRole("alert")).toHaveCount(0)
    await expect(page.locator(".toast-v2--error")).toHaveCount(0)
    expect(phone.prompts).toEqual([])
  } finally {
    phone.close()
  }
})

test("Interact verifies a tap without a native pointer token when calibration stays incomplete", async ({ page }) => {
  const phone = await openInteractScreen(page, { incompleteCalibration: "always" })

  try {
    await phone.screen.click()
    await expect.poll(() => phone.actions.map((action) => action.type)).toEqual(["tap"])
    expect(phone.pointers).toEqual([])
  } finally {
    phone.close()
  }
})

test("Interact recovers from a missing pointer geometry before delivering the next tap", async ({ page }) => {
  const phone = await openInteractScreen(page, { incompleteCalibration: "first" })

  try {
    await phone.play()
    await phone.screen.click()
    await expect.poll(() => phone.pointers.map((packet) => packet.phase)).toEqual(["down", "up"])
    expect(phone.pointers[0].geometry).toBe(phone.geometry)
    expect(phone.actions).toEqual([])
  } finally {
    phone.close()
  }
})

test("a native tap reaches the displayed coordinates while a new still is held", async ({ page }) => {
  await page.clock.install()
  const still = Promise.withResolvers<void>()
  const phone = await openInteractScreen(page, { recentNative: true, movedButton: true, confirm: still.promise })

  try {
    // Age the initial still before releasing the certified and then unreferenced sender frames.
    await page.clock.fastForward(1500)
    await phone.play()
    await page.mouse.click(phone.target.x, phone.target.y)
    await expect.poll(() => phone.pointers.at(-1)?.phase).toBe("up")
    expect(phone.calibrations).toBe(1)
    expect(phone.pointers.map((packet) => packet.phase)).toEqual(["down", "up"])
    expect(new Set(phone.pointers.map((packet) => packet.gesture)).size).toBe(1)
    expect(phone.pointers[0]).toMatchObject({ geometry: phone.geometry, width: 393, height: 852 })
    expect(Math.abs(phone.pointers[0].x - 224)).toBeLessThanOrEqual(2)
    expect(Math.abs(phone.pointers[0].y - 530)).toBeLessThanOrEqual(2)
    expect(phone.actions).toEqual([])
  } finally {
    still.resolve()
    phone.close()
  }
})

test("a rejected native press shows one error toast and discards its typing until the next accepted press", async ({
  page,
}) => {
  const verdict = Promise.withResolvers<void>()
  let reject = true

  const phone = await openInteractScreen(page, {
    onPointer: async (packet) => {
      if (packet.phase === "down" && reject) {
        reject = false
        await verdict.promise

        return { status: "rejected" }
      }

      return { status: "accepted" }
    },
  })

  const draft = "Unsent boarding notes"

  try {
    await phone.play()
    await phone.editor.fill(draft)
    await page.mouse.click(phone.target.x, phone.target.y)
    await expect.poll(() => phone.pointers[0]?.phase).toBe("down")
    await page.keyboard.type("queued")
    await page.keyboard.press("Enter")
    verdict.resolve()
    const toast = await expectSimulatorError(phone.panel, "Simulator rejected the touch. Refresh the current frame.")
    await expect(toast).not.toContainText(/\[object Object\]|^\w*Error:/)
    await page.keyboard.type("discard")
    await page.keyboard.press("Enter")
    await expect(phone.editor).toHaveText(draft)
    expect(phone.actions).toEqual([])
    expect(phone.prompts).toEqual([])

    await phone.screen.click()
    await expect.poll(() => phone.pointers.at(-1)?.phase).toBe("up")
    await expect(phone.panel.getByRole("alert")).toHaveCount(0)
    await page.keyboard.type("x")
    await page.keyboard.press("Enter")
    await expect
      .poll(() => phone.actions)
      .toEqual([
        { type: "inputText", text: "x" },
        { type: "key", key: "Enter" },
      ])
    const touches = phone.pointers.filter((packet) => packet.phase === "down" || packet.phase === "up")
    expect(touches.map((packet) => packet.phase)).toEqual(["down", "down", "up"])
    expect(touches[1].gesture).toBe(touches[2].gesture)
    expect(touches[0].gesture).not.toBe(touches[1].gesture)
    await expect(phone.editor).toHaveText(draft)
    expect(phone.prompts).toEqual([])
  } finally {
    verdict.resolve()
    phone.close()
  }
})

test("screen typing follows the pending simulator touch and stays out of chat and toolbar fields", async ({ page }) => {
  const contact = Promise.withResolvers<void>()

  const phone = await openInteractScreen(page, {
    pointer: false,
    onAction: async (action) => {
      if (action.type === "tap" || action.type === "longPress") await contact.promise
    },
  })

  const inputs = () =>
    phone.actions.flatMap((action) => {
      if (action.type === "inputText") return Array.from(action.text)

      return [action.type === "key" ? action.key : action.type]
    })

  try {
    await phone.editor.fill("My draft")
    await page.mouse.move(phone.target.x, phone.target.y)
    await page.mouse.down()

    try {
      await page.keyboard.type("a")
    } finally {
      await page.mouse.up()
    }

    await expect.poll(() => phone.actions[0]?.type).toMatch(/^(tap|longPress)$/)
    const touch = phone.actions[0].type
    await page.keyboard.type("bc")
    await page.keyboard.press("ArrowLeft")
    await page.keyboard.press("Backspace")
    await page.keyboard.insertText("é")
    await page.keyboard.press("Enter")
    expect(inputs()).toEqual([touch])
    contact.resolve()
    const expected = [touch, "a", "b", "c", "ArrowLeft", "Backspace", "é", "Enter"]
    await expect.poll(inputs).toEqual(expected)
    await expect(phone.screen).toBeFocused()
    await expect(phone.editor).toHaveText("My draft")
    expect(phone.prompts).toEqual([])

    const modifier = await page.evaluate(() => (/Mac/.test(navigator.platform) ? "Meta" : "Control"))
    await page.keyboard.press(modifier + "+Shift+p")
    const palette = page.getByRole("dialog").getByRole("combobox")
    await expect(palette).toBeFocused()
    await page.keyboard.type("Review")
    await expect(palette).toHaveValue("Review")
    await page.keyboard.press("Escape")

    const toolbar = phone.panel.getByRole("textbox", { name: "Text for simulator" })
    await toolbar.click()
    await page.keyboard.type("Manual")
    await page.keyboard.press("Backspace")
    await expect(toolbar).toHaveValue("Manua")
    await phone.editor.click()
    await page.keyboard.press("End")
    await page.keyboard.type("!")
    await expect(phone.editor).toHaveText("My draft!")
    expect(inputs()).toEqual(expected)
    expect(phone.prompts).toEqual([])
  } finally {
    contact.resolve()
    phone.close()
  }
})

for (const movedButton of [false, true]) {
  test(`Interact without native touch sends a tap immediately on a ${movedButton ? "moved" : "stationary"} button`, async ({
    page,
  }) => {
    await page.clock.install()
    const still = Promise.withResolvers<void>()

    const phone = await openInteractScreen(page, {
      recentNative: true,
      pointer: false,
      movedButton,
      confirm: still.promise,
    })

    try {
      await page.clock.fastForward(1500)
      await phone.play()
      const rect = await phone.screen.boundingBox()

      if (!rect) throw new Error("Missing simulator control surface")
      await page.mouse.click(rect.x + (224.5 * rect.width) / 393, rect.y + (530.5 * rect.height) / 852)

      await expect.poll(() => phone.actions).toEqual([{ type: "tap", x: 224, y: 530 }])
      expect(phone.calibrations).toBe(1)
      await expect(page.locator(".toast-v2--error").filter({ hasText: changedScreen })).toHaveCount(0)
      expect(phone.pointers).toEqual([])
    } finally {
      still.resolve()
      phone.close()
    }
  })
}

test("Interact rechecks a renewed video reference while decoding the original long press", async ({ page }) => {
  await page.clock.install()
  const still = Promise.withResolvers<void>()

  const phone = await openInteractScreen(page, {
    recentNative: true,
    renewReference: true,
    pointer: false,
    confirm: still.promise,
  })

  try {
    await page.clock.fastForward(1500)
    await phone.play()
    const gate = await holdGestureDecode(page)

    try {
      const rect = await phone.screen.boundingBox()

      if (!rect) throw new Error("Missing simulator control surface")
      await page.mouse.click(rect.x + (224.5 * rect.width) / 393, rect.y + (530.5 * rect.height) / 852, { delay: 550 })
      await expect.poll(() => gate.evaluate((state) => state.pending())).toBe(true)
      phone.advance()
      await expect(phone.image).toHaveAttribute("src", phone.departing)
      await expect(phone.image).toHaveJSProperty("naturalWidth", 472)
    } finally {
      await gate.evaluate((state) => state.release())
      await gate.dispose()
    }

    await expect.poll(() => phone.actions).toEqual([{ type: "longPress", x: 224, y: 530 }])
    expect(phone.calibrations).toBe(1)
    expect(phone.pointers).toEqual([])
    await expect(page.locator(".toast-v2--error")).toHaveCount(0)
  } finally {
    still.resolve()
    phone.close()
  }
})

for (const mode of ["short", "slow", "native"]) {
  test(`Interact delivers every tap behind a held first response (${mode})`, async ({ page }) => {
    const native = mode === "native"

    await page.clock.install()
    const hold = Promise.withResolvers<void>()

    const phone = await openInteractScreen(page, {
      pointer: native,
      recentNative: true,
      renewReference: true,
      onAction: () => hold.promise,
      onPointer: async () => {
        await hold.promise

        return { status: "accepted" }
      },
    })

    try {
      await phone.play()
      phone.advance()
      await expect(phone.image).toHaveAttribute("src", phone.departing)
      const rect = await phone.screen.boundingBox()

      if (!rect) throw new Error("Missing simulator control surface")

      const taps = Array.from({ length: 12 }, (_, i) => ({
        type: "tap",
        x: 24 + (i % 4) * 110,
        y: 90 + Math.floor(i / 4) * 310,
      }))

      for (const { x, y } of taps) {
        await page.mouse.click(rect.x + ((x + 0.5) * rect.width) / 393, rect.y + ((y + 0.5) * rect.height) / 852)
      }

      if (native) await expect.poll(() => phone.pointers.map((p) => p.phase)).toEqual(["down"])
      else await expect.poll(() => phone.actions).toEqual(taps.slice(0, 1))

      if (mode !== "short") await page.clock.fastForward(1600)
      hold.resolve()

      if (native) {
        const phases = () =>
          phone.pointers.filter((p) => p.phase !== "keepalive").map(({ phase, x, y }) => ({ phase, x, y }))

        await expect.poll(phases).toEqual(
          taps.flatMap(({ x, y }) => [
            { phase: "down", x, y },
            { phase: "up", x, y },
          ]),
        )
        expect(phone.actions).toEqual([])
      } else {
        await expect.poll(() => phone.actions).toEqual(taps)
        expect(phone.pointers).toEqual([])
      }

      await expect(page.locator(".toast-v2--error")).toHaveCount(0)
    } finally {
      hold.resolve()
      phone.close()
    }
  })
}

for (const pointer of [true, false]) {
  test(`Interact out-and-back drag never becomes a tap with ${pointer ? "delayed pointer" : "swipe only"}`, async ({
    page,
  }) => {
    const hold = Promise.withResolvers<void>()
    const phone = await openInteractScreen(page, {
      pointer,
      onPointer: async (packet) => {
        if (packet.phase === "down") await hold.promise

        return { status: "accepted" }
      },
    })

    try {
      const rect = await phone.screen.boundingBox()

      if (!rect) throw new Error("Missing simulator control surface")
      const x = rect.x + rect.width / 2
      const y = rect.y + rect.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x, y + 96)
      await page.mouse.move(x, y)
      await page.mouse.up()
      hold.resolve()
      if (pointer) {
        await expect.poll(() => phone.pointers.at(-1)?.phase).toBe("up")
        expect(phone.pointers.some((p) => p.phase === "move" && p.y > phone.pointers[0].y + 50)).toBe(true)
        expect(phone.pointers.at(-1)?.y).toBe(phone.pointers[0].y)
        expect(phone.actions).toEqual([])
      } else {
        await page.mouse.click(x, y - 60)
        await expect.poll(() => phone.actions.some((a) => a.type === "tap" && a.y < 390)).toBe(true)
        expect(phone.actions).toHaveLength(1)
      }
    } finally {
      hold.resolve()
      phone.close()
    }
  })
}

for (const movedButton of [false, true]) {
  test(`Interact compares thin lines in scaled video against a ${movedButton ? "moved" : "stationary"} full-size icon`, async ({
    page,
  }) => {
    const phone = await openInteractScreen(page, { pointer: false, thinIcon: true, movedButton })

    try {
      await phone.play()
      const rect = await phone.screen.boundingBox()

      if (!rect) throw new Error("Missing simulator control surface")
      await page.mouse.click(rect.x + (224.5 * rect.width) / 393, rect.y + (530.5 * rect.height) / 852, { delay: 550 })

      if (movedButton) {
        await expectSimulatorError(phone.panel, changedScreen)
        expect(phone.actions).toEqual([])
      } else {
        await expect.poll(() => phone.actions).toEqual([{ type: "longPress", x: 224, y: 530 }])
        await expect(page.locator(".toast-v2--error")).toHaveCount(0)
      }
    } finally {
      phone.close()
    }
  })
}

for (const movedButton of [false, true]) {
  test(`Interact rechecks the blank end of a ${movedButton ? "moved" : "stationary"} field over an animated chart`, async ({
    page,
  }) => {
    await page.clock.install()

    const phone = await openInteractScreen(page, {
      pointer: false,
      recentNative: true,
      lowContrastField: true,
      movedButton,
    })

    try {
      await phone.play()
      await page.clock.fastForward(1600)
      const rect = await phone.screen.boundingBox()

      if (!rect) throw new Error("Missing simulator control surface")
      await page.mouse.click(rect.x + (260.5 * rect.width) / 393, rect.y + (145.5 * rect.height) / 852, { delay: 550 })

      if (movedButton) {
        await expectSimulatorError(phone.panel, changedScreen)
        expect(phone.actions).toEqual([])
      } else {
        await expect.poll(() => phone.actions).toEqual([{ type: "longPress", x: 260, y: 145 }])
        await expect(page.locator(".toast-v2--error").filter({ hasText: changedScreen })).toHaveCount(0)
      }

      // A mismatch against the warmed still needs one fresh measurement.
      expect(phone.calibrations).toBe(movedButton ? 3 : 2)
    } finally {
      phone.close()
    }
  })
}

test("Interact tracks two renewed frames during decoding without restarting verification", async ({ page }) => {
  await page.clock.install()
  const still = Promise.withResolvers<void>()
  const back = Promise.withResolvers<void>()

  const phone = await openInteractScreen(page, {
    recentNative: true,
    renewReference: true,
    returnFrame: back.promise,
    pointer: false,
    confirm: still.promise,
  })

  try {
    await page.clock.fastForward(1500)
    await phone.play()
    const first = await holdGestureDecode(page)
    await page.mouse.click(phone.target.x, phone.target.y, { delay: 550 })
    await expect.poll(() => first.evaluate((s) => s.pending())).toBe(true)
    phone.advance()
    await expect(phone.image).toHaveAttribute("src", phone.departing)
    await first.evaluate((s) => s.next())
    await expect.poll(() => first.evaluate((s) => s.pending())).toBe(true)
    back.resolve()
    await expect(phone.image).toHaveAttribute("src", phone.boarding)
    await first.evaluate((s) => s.release())
    await first.dispose()
    await expect.poll(() => phone.actions.map((a) => a.type)).toEqual(["longPress"])
    expect(phone.calibrations).toBe(1)
  } finally {
    back.resolve()
    still.resolve()
    phone.close()
  }
})
