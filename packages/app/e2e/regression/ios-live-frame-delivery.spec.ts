import { changedScreen, expectSimulatorError } from "../utils/ios-toast"
import { writeFile } from "node:fs/promises"
import { expect, test } from "@playwright/test"
import { ServiceUnavailableError } from "../../../protocol/src/errors"
import { mockKeyboardScroll } from "../utils/ios-keyboard-scroll"
import { holdVideoDecode, installNativeVideo, videoColors } from "../utils/ios-live-video"
import { mockIosReview, openInteractScreen } from "../utils/ios-review"
import { openSession } from "../utils/workspace"

for (const scenario of ["live", "reconnect", "404", "HTML"] as const) {
  const reconnect = scenario === "reconnect"
  test(
    reconnect
      ? "stationary viewport recovers change delivery after helper failures"
      : scenario === "live"
        ? "external motion wakes a stationary viewport through one pending read"
        : `old host ${scenario} keeps using frame fallback`,
    async ({ page }, info) => {
      await openSession(page, { name: "Monitor", seed: { panes: { ses_monitor: { review: true } } } })
      await mockIosReview(page, "ses_monitor")

      await page.route("**/ios-simulator/devices", (route) =>
        route.fulfill({ json: { devices: [{ udid: "A", name: "Phone" }] } }),
      )
      await page.route("**/ios-simulator/capabilities?*", (route) =>
        route.fulfill({ json: { capabilities: { frame: true } } }),
      )
      await page.route("**/ios-simulator/snapshot?*", (route) =>
        route.fulfill({ status: 503, json: { message: "Unavailable" } }),
      )

      const images = await page.evaluate(() => {
        const canvas = document.createElement("canvas")
        canvas.width = 100
        canvas.height = 200
        const ctx = canvas.getContext("2d")!

        return ["red", "blue"].map((color) => {
          ctx.fillStyle = color
          ctx.fillRect(0, 0, 100, 200)

          return canvas.toDataURL("image/jpeg")
        })
      })

      const frame = (index: number) => ({
        image: images[index],
        pixelWidth: 100,
        pixelHeight: 200,
        capturedAt: new Date().toISOString(),
      })

      const requests: (string | null)[] = []
      const attempts: number[] = []
      let reads = 0
      const change = Promise.withResolvers<void>()
      const close = Promise.withResolvers<void>()
      await page.route("**/ios-simulator/frame?*", (route) => {
        reads++

        return route.fulfill({ json: { ...frame(0), logicalWidth: 100, logicalHeight: 200 } })
      })
      await page.route("**/ios-simulator/live-frame?*", async (route) => {
        const query = new URL(route.request().url()).searchParams

        if (query.has("visualOnly")) return route.fulfill({ json: { kind: "frame", cursor: "preview", ...frame(0) } })
        const after = query.get("after")
        requests.push(after)
        attempts.push(performance.now())

        if (scenario === "404") return route.fulfill({ status: 404 })

        if (scenario === "HTML") return route.fulfill({ contentType: "text/html", body: "<html></html>" })

        if (reconnect && requests.length === 1)
          return route.fulfill({
            status: 503,
            json: new ServiceUnavailableError({ message: "Helper unavailable" }),
          })

        if (reconnect && requests.length === 2) return route.fulfill({ status: 500 })

        if (reconnect && requests.length === 3) return route.abort("connectionreset")

        if (after === "first") return route.fulfill({ json: { kind: "idle", cursor: "heartbeat" } })

        if (after === "heartbeat") await change.promise

        if (after === "second") await close.promise
        await route.fulfill({ json: { kind: "frame", cursor: after ? "second" : "first", ...frame(after ? 1 : 0) } })
      })
      await page.getByRole("button", { name: /^iOS Simulator/ }).click()
      const panel = page.getByRole("region", { name: "Simulator workspace" })
      await panel.getByRole("button", { name: "Interact", exact: true }).click()
      const image = panel.getByRole("img", { name: "Simulator screenshot" })

      try {
        if (scenario === "404" || scenario === "HTML") {
          await expect.poll(() => reads).toBeGreaterThan(2)
          await page.clock.install()
          await page.clock.fastForward(60_000)
          await expect(image).toHaveAttribute("src", images[0])
          expect(requests).toHaveLength(1)

          return
        }

        if (reconnect) await expect(image).toHaveAttribute("src", images[0])

        await expect.poll(() => requests.includes("heartbeat"), { timeout: reconnect ? 15000 : 2500 }).toBe(true)

        if (reconnect) {
          expect(attempts[1] - attempts[0]).toBeGreaterThanOrEqual(950)
          expect(attempts[2] - attempts[1]).toBeGreaterThanOrEqual(1950)
          expect(attempts[3] - attempts[2]).toBeGreaterThanOrEqual(3950)
        }

        const count = reads
        const cursorReads = requests.length
        const cdp = await page.context().newCDPSession(page)
        await cdp.send("Performance.enable")

        const cpu = async () => {
          const { metrics } = await cdp.send("Performance.getMetrics")

          return metrics.find((metric) => metric.name === "TaskDuration")!.value
        }

        const start = await cpu()
        const begin = performance.now()
        await new Promise((done) => setTimeout(done, 1500))
        const idle = { rendererTaskMs: ((await cpu()) - start) * 1000, wallMs: performance.now() - begin }
        await writeFile(info.outputPath("stationary-renderer.json"), JSON.stringify(idle))
        await cdp.detach()
        await page.clock.install()
        await page.clock.fastForward(30_000)
        expect(reads).toBe(count)
        expect(requests).toHaveLength(cursorReads)
        change.resolve()
        await expect(image).toHaveAttribute("src", images[1])
        await expect.poll(() => requests.at(-1)).toBe("second")
        const failed = page.waitForEvent("requestfailed", (request) => request.url().includes("after=second"))
        await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { configurable: true, value: true })
          document.dispatchEvent(new Event("visibilitychange"))
        })
        await failed
        const paused = requests.length
        await page.clock.fastForward(30_000)
        expect(requests).toHaveLength(paused)
      } finally {
        change.resolve()
        close.resolve()
      }
    },
  )
}

for (const samePixels of [false, true]) {
  test(`Inspect uses visual-only frames and Interact verifies a long press after motion (${samePixels ? "same" : "different"} JPEG)`, async ({
    page,
  }) => {
    await openSession(page, { name: "Visual", seed: { panes: { ses_visual: { review: true } } } })
    await mockIosReview(page, "ses_visual")
    await page.route("**/ios-simulator/devices", (r) =>
      r.fulfill({ json: { devices: [{ udid: "A", name: "Phone" }] } }),
    )
    await page.route("**/ios-simulator/capabilities?*", (r) => r.fulfill({ json: { capabilities: { frame: true } } }))
    await page.route("**/ios-simulator/snapshot?*", (r) => r.fulfill({ status: 503, json: { message: "Unavailable" } }))

    const pixels = await page.evaluate((equal) => {
      const canvas = document.createElement("canvas")
      canvas.width = 100
      canvas.height = 200
      const ctx = canvas.getContext("2d")!

      return ["blue", equal ? "blue" : "green", "white"].map((color) => {
        ctx.fillStyle = color
        ctx.fillRect(0, 0, 100, 200)

        return canvas.toDataURL("image/jpeg")
      })
    }, samePixels)

    const image = (index: number) => ({
      image: pixels[index],
      pixelWidth: 100,
      pixelHeight: 200,
      capturedAt: new Date().toISOString(),
    })

    const modes: (string | null)[] = []
    const cal = Promise.withResolvers<void>()
    const hold = Promise.withResolvers<void>()
    const motion = Promise.withResolvers<void>()
    const confirm = Promise.withResolvers<void>()
    let actions = 0
    let calibrated = 0
    await page.route("**/ios-simulator/action", (r) => {
      actions++

      return r.fulfill({ json: { ok: true } })
    })
    await page.route("**/ios-simulator/frame?*", async (r) => {
      calibrated++
      await (calibrated === 1 ? cal.promise : confirm.promise)
      await r.fulfill({ json: { ...image(1), logicalWidth: 100, logicalHeight: 200 } })
    })
    await page.route("**/ios-simulator/live-frame?*", async (r) => {
      const query = new URL(r.request().url()).searchParams
      const visual = query.get("visualOnly")
      modes.push(visual)
      expect(query.get("responsive")).toBe(visual ? null : "true")

      if (query.get("after") === "certified") {
        await motion.promise

        return r.fulfill({ json: { kind: "frame", cursor: "moving", ...image(2) } })
      }

      if (query.has("after")) await hold.promise
      await r.fulfill({ json: { kind: "frame", cursor: visual ? "watch" : "certified", ...image(visual ? 0 : 1) } })
    })
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    const panel = page.getByRole("region", { name: "Simulator workspace" })

    try {
      await expect.poll(() => modes.includes("true"), { timeout: 2500 }).toBe(true)
      await panel.getByRole("button", { name: "Watch live simulator" }).click()
      const display = panel.getByRole("img", { name: "Simulator screenshot" })
      await expect(display).toHaveAttribute("src", pixels[0])
      expect(calibrated).toBe(0)
      await panel.getByRole("button", { name: "Interact", exact: true }).click()
      await expect.poll(() => calibrated).toBe(1)
      const surface = panel.getByRole("region", { name: "Control simulator screen" })
      await expect(surface).toHaveAttribute("aria-disabled", "true")
      cal.resolve()
      await expect(display).toHaveAttribute("src", pixels[1])
      await expect(surface).toHaveAttribute("aria-disabled", "false")
      await expect.poll(() => modes.at(-1)).toBe(null)
      motion.resolve()
      await expect(display).toHaveAttribute("src", pixels[2])
      await surface.click({ delay: 550 })
      await expect.poll(() => calibrated).toBe(2)
      expect(actions).toBe(0)
      confirm.resolve()
      await expectSimulatorError(panel, changedScreen)
      expect(actions).toBe(0)
    } finally {
      cal.resolve()
      hold.resolve()
      motion.resolve()
      confirm.resolve()
    }
  })
}

for (const native of [true, false]) {
  test(`a moved button receives the pressed coordinate without waiting for another calibration (${native ? "unavailable native down" : "native video"})`, async ({
    page,
  }) => {
    if (native) await page.clock.install()
    else await installNativeVideo(page)
    const confirm = Promise.withResolvers<void>()

    const phone = await openInteractScreen(page, {
      pointer: native,
      recentNative: native,
      movedButton: true,
      confirm: confirm.promise,
      onPointer: async () => ({ status: "unavailable" }),
    })

    try {
      if (native) {
        await page.clock.fastForward(1500)
        await phone.play()
      } else {
        const source = await page.evaluateHandle(() => window.__nativeVideo)
        await expect.poll(() => source.evaluate((s) => s.ready)).toBe(true)
        await source.evaluate((s, image) => s.send(image), phone.departing)
        await expect(phone.image).toHaveAttribute("src", phone.departing)
      }

      const rect = await phone.screen.boundingBox()

      if (!rect) throw new Error("Missing simulator control surface")
      const before = phone.calibrations
      await page.mouse.click(rect.x + (224.5 * rect.width) / 393, rect.y + (530.5 * rect.height) / 852)
      await expect.poll(() => phone.actions).toEqual([{ type: "tap", x: 224, y: 530 }])
      expect(phone.calibrations).toBe(before)
      expect(phone.pointers.map(({ phase }) => phase)).toEqual(native ? ["down"] : [])
    } finally {
      confirm.resolve()
      phone.close()
    }
  })
}

test("an unavailable native long press checks the legacy target while live frames keep arriving", async ({
  page,
}, info) => {
  await page.clock.install()
  const confirm = Promise.withResolvers<void>()

  const phone = await openInteractScreen(page, {
    recentNative: true,
    movedButton: true,
    confirm: confirm.promise,
    onPointer: async () => ({ status: "unavailable" }),
  })

  const draft = "Boarding notes"

  try {
    await page.clock.fastForward(1500)
    await phone.play()
    await phone.editor.fill(draft)
    await phone.editor.press("End")
    await expect(phone.editor).toBeFocused()

    const painted = await phone.panel.evaluateHandle((panel) => {
      const widths: number[] = []
      panel.addEventListener(
        "load",
        ({ target }) => {
          if (target instanceof HTMLImageElement && target.alt === "Simulator screenshot")
            widths.push(target.naturalWidth)
        },
        true,
      )

      return widths
    })

    await page.mouse.click(phone.target.x, phone.target.y, { delay: 550 })
    await phone.validation
    await page.keyboard.type("cancelled")
    await page.keyboard.press("Enter")
    phone.advance()
    await expect(phone.image).toHaveAttribute("src", phone.departing)
    expect(phone.pointers.map((packet) => packet.phase)).toEqual(["down"])
    confirm.resolve()
    await expectSimulatorError(phone.panel, changedScreen)
    await expect(phone.image).toHaveAttribute("src", phone.departing)
    await page.keyboard.type(" after rejection")
    await page.keyboard.press("Enter")
    expect(phone.pointers.map((packet) => packet.phase)).toEqual(["down"])
    expect(phone.actions).toEqual([])
    await expect(phone.editor).toHaveText(draft)
    expect(phone.prompts).toEqual([])

    // The native sender's dark island and its new blue timetable are visible together.
    // The calibration still has the button at a different location and a light status bar.
    const png = await phone.image.screenshot({ path: info.outputPath("confirmed-display.png"), scale: "css" })

    const samples = await page.evaluate(
      async (encoded) => {
        const image = new Image()
        image.src = encoded
        await image.decode()
        const canvas = document.createElement("canvas")
        canvas.width = image.width
        canvas.height = image.height
        const ctx = canvas.getContext("2d")!
        ctx.drawImage(image, 0, 0)

        return [0.035, 0.4].map((y) =>
          [...ctx.getImageData(Math.floor(image.width / 2), Math.floor(image.height * y), 1, 1).data].slice(0, 3),
        )
      },
      "data:image/png;base64," + png.toString("base64"),
    )

    expect(Math.max(...samples[0])).toBeLessThan(30)
    expect(samples[1][2] - samples[1][0]).toBeGreaterThan(80)
    expect(new Set(await painted.jsonValue())).toEqual(new Set([472]))
    await painted.dispose()
    await phone.panel.getByRole("button", { name: "Home", exact: true }).click()
    await expect.poll(() => phone.actions).toEqual([{ type: "key", key: "Home" }])
    await phone.editor.click()
    await phone.editor.press("End")
    await page.keyboard.type("!")
    await expect(phone.editor).toHaveText(draft + "!")
    expect(phone.prompts).toEqual([])
  } finally {
    confirm.resolve()
    phone.close()
  }
})

test("Interact displays native video bursts on one connection and cancels it when hidden", async ({ page }) => {
  await installNativeVideo(page)
  let cursorReads = 0
  page.on("request", (req) => {
    if (new URL(req.url()).pathname.endsWith("/ios-simulator/live-frame")) cursorReads++
  })
  const sim = await openInteractScreen(page)
  try {
    const source = await page.evaluateHandle(() => window.__nativeVideo)
    const colors = await videoColors(page)
    await expect
      .poll(() =>
        source.evaluate((s) => s.connections.filter((url) => new URL(url).searchParams.has("responsive")).length),
      )
      .toBe(1)
    const img = sim.image
    await expect.poll(() => source.evaluate((s) => s.ready)).toBe(true)
    await source.evaluate((s, red) => s.send(red), colors[0])
    await expect(img).toHaveAttribute("src", colors[0])
    const before = cursorReads
    const decoder = await holdVideoDecode(page, colors)
    try {
      await source.evaluate((s, green) => s.send(green), colors[1])
      await expect.poll(() => decoder.evaluate((d) => d.entered.length)).toBe(1)
      await source.evaluate((s, images) => {
        for (let i = 0; i < 32; i++) s.send(images[i % 2 ? 2 : 0])
        s.idle()
      }, colors)
      await expect.poll(() => source.evaluate((s) => s.drained())).toBe(true)
      await expect(img).toHaveAttribute("src", colors[0])
    } finally {
      await decoder.evaluate((d) => d.release())
    }
    await expect(img).toHaveAttribute("src", colors[2])
    expect(await decoder.evaluate((d) => d.entered.length)).toBe(2)
    const pixel = await img.evaluate(async (node) => {
      const image = node as HTMLImageElement
      await image.decode()
      const ctx = document.createElement("canvas").getContext("2d")!
      ctx.drawImage(image, 0, 0)
      return [...ctx.getImageData(10, 10, 1, 1).data]
    })
    expect(pixel[2]).toBeGreaterThan(190)
    expect(pixel[0]).toBeLessThan(32)
    expect(cursorReads).toBe(before)
    const aborted = await source.evaluate((s) => s.aborted)
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true })
      document.dispatchEvent(new Event("visibilitychange"))
    })
    await expect.poll(() => source.evaluate((s) => s.aborted)).toBe(aborted + 1)
  } finally {
    sim.close()
  }
})

test("Capture scroll uses a temporary native stream and enables the new row after hierarchy settles", async ({
  page,
}) => {
  await installNativeVideo(page)
  const fixture = await mockKeyboardScroll(page)
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const chart = panel.getByRole("button", { name: "Line Chart", exact: true })
  const stock = panel.getByRole("button", { name: "Alphabet", exact: true })
  const image = panel.getByRole("img", { name: "Simulator screenshot" })
  await chart.click()
  const source = await page.evaluateHandle(() => window.__nativeVideo)
  await expect(image).toHaveAttribute("src", fixture.pictures[0].png)
  const initial = await source.evaluate((s) => s.connections.length)
  const abortedBefore = await source.evaluate((s) => s.aborted)
  fixture.pauseMetadata()
  fixture.deliver.resolve()
  try {
    await page.keyboard.press("ArrowDown")
    await fixture.reading
    await expect.poll(() => source.evaluate((s) => s.ready)).toBe(true)
    await expect
      .poll(() =>
        source.evaluate(
          (s, count) => s.connections.slice(count).map((url) => new URL(url).searchParams.get("visualOnly")),
          initial,
        ),
      )
      .toEqual(["true"])
    await expect.poll(() => source.evaluate((s) => s.ready)).toBe(true)
    await source.evaluate((s, frame) => s.send(frame.image, frame.size), {
      image: fixture.pictures[1].jpeg,
      size: fixture.size,
    })
    await expect(image).toHaveAttribute("src", fixture.pictures[1].jpeg)
    await expect(chart).toHaveCount(0)
    await expect(stock).toHaveCount(0)
  } finally {
    fixture.metadata.resolve()
  }
  await expect.poll(() => source.evaluate((s) => s.aborted)).toBeGreaterThan(abortedBefore)
  await stock.click()
  await expect(
    panel
      .getByRole("region", { name: "Properties", exact: true })
      .getByRole("heading", { name: "Alphabet", exact: true }),
  ).toBeVisible()
})

test("a native stream that falls silent after a heartbeat resumes through the cursor endpoint", async ({ page }) => {
  await installNativeVideo(page)
  const phone = await openInteractScreen(page)
  try {
    const source = await page.evaluateHandle(() => window.__nativeVideo)
    await expect.poll(() => source.evaluate((s) => s.ready)).toBe(true)
    await page.clock.install()
    const fallback = page.waitForRequest((req) => {
      const url = new URL(req.url())
      return url.pathname.endsWith("/ios-simulator/live-frame") && url.searchParams.get("responsive") === "true"
    })
    await source.evaluate((s) => s.idle())
    await page.clock.fastForward(10_000)
    await fallback
    await phone.play()
    expect(
      await source.evaluate((s) => s.connections.filter((u) => new URL(u).searchParams.has("responsive")).length),
    ).toBe(1)
  } finally {
    phone.close()
  }
})

test("a native video frame cannot authorize a long press when calibration finds the target has moved", async ({
  page,
}) => {
  await installNativeVideo(page)
  const confirm = Promise.withResolvers<void>()
  const phone = await openInteractScreen(page, { pointer: false, movedButton: true, confirm: confirm.promise })
  try {
    const source = await page.evaluateHandle(() => window.__nativeVideo)
    await expect.poll(() => source.evaluate((s) => s.ready)).toBe(true)
    await source.evaluate((s, image) => s.send(image), phone.departing)
    await expect(phone.image).toHaveAttribute("src", phone.departing)
    await page.mouse.click(phone.target.x, phone.target.y, { delay: 550 })
    await phone.validation
    expect(phone.actions).toEqual([])
    confirm.resolve()
    await expectSimulatorError(phone.panel, changedScreen)
    expect(phone.actions).toEqual([])
    expect(phone.pointers).toEqual([])
  } finally {
    confirm.resolve()
    phone.close()
  }
})

for (const response of ["404", "HTML"] as const) {
  test(`an old native stream host (${response}) keeps its working cursor endpoint after the retry interval`, async ({
    page,
  }) => {
    await installNativeVideo(page, response)
    const phone = await openInteractScreen(page)
    try {
      await phone.play()
      const discoveryCount = await page.evaluate(() => window.__nativeVideo.connections.length)
      expect(discoveryCount).toBeGreaterThan(0)
      await page.clock.install()
      await page.clock.fastForward(31_000)
      const waiting = page.waitForRequest((req) => {
        const url = new URL(req.url())
        return url.pathname.endsWith("/ios-simulator/live-frame") && url.searchParams.get("after") === "departing"
      })
      phone.advance()
      await waiting
      await expect(phone.image).toHaveAttribute("src", phone.departing)
      expect(await page.evaluate(() => window.__nativeVideo.connections.length)).toBe(discoveryCount)
    } finally {
      phone.close()
    }
  })
}
