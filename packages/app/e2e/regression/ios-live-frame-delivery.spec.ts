import { writeFile } from "node:fs/promises"
import { expect, test } from "@playwright/test"
import { ServiceUnavailableError } from "../../../protocol/src/errors"
import { mockIosReview } from "../utils/ios-review"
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
  test(`Inspect uses visual-only frames and Interact waits for a fresh calibration (${samePixels ? "same" : "different"} JPEG)`, async ({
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
      await surface.click()
      await expect.poll(() => calibrated).toBe(2)
      expect(actions).toBe(0)
      confirm.resolve()
      await expect(panel.getByRole("alert")).toContainText("changed")
      expect(actions).toBe(0)
    } finally {
      cal.resolve()
      hold.resolve()
      motion.resolve()
      confirm.resolve()
    }
  })
}
