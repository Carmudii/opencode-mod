import { IosSimulatorPointer } from "@opencode/schema/ios-simulator-pointer"
import { Schema } from "effect"
import type { Locator, Page } from "@playwright/test"
import { openSession } from "./workspace"
import { mockReviewPhones } from "./ios-review"

function element(
  path: number[],
  identifier: string,
  label: string,
  [x, y, width, height]: [number, number, number, number],
  role = "",
) {
  return { path, identifier, label, role, x, y, width, height }
}

export async function mockKeyboardScroll(
  page: Page,
  options: {
    rejectFirstRefresh?: boolean
    delayLivePixels?: boolean
    coast?: boolean
    pointer?: boolean
    holdBegin?: Promise<void>
    holdMove?: Promise<void>
    oldPointerHost?: boolean
    holdTerminal?: Promise<void>
    beginStatus?: "unavailable" | "rejected"
  } = {},
) {
  const sessionID = "ses_markets"
  await openSession(page, { name: "Markets", seed: { panes: { [sessionID]: { review: true } } } })
  await mockReviewPhones(page)
  const size = { width: 402, height: 874 }
  const stocks = ["Alphabet", "META", "AMZN"]

  const udid = options.pointer ? "942dbdb1-5046-4c57-b734-5d6d370979e3" : "a"
  const geometry = "08ad84e0-4ded-4a05-a378-9931ba2b7988"
  const pointers: IosSimulatorPointer.Input[] = []
  let position = 0
  let lastY: number | undefined

  if (options.pointer) {
    await page.route("**/ios-simulator/devices", (r) =>
      r.fulfill({ json: { devices: [{ udid, name: "Market phone" }] } }),
    )
    await page.route("**/ios-simulator/capabilities?*", (r) =>
      r.fulfill({ json: { capabilities: { frame: true, pointer: true } } }),
    )
  }

  const pictures = await page.evaluate(
    ({ size, stocks, pointer, coast }) => {
      const canvas = Object.assign(document.createElement("canvas"), size)
      const ctx = canvas.getContext("2d")!
      const encode = () => ({ png: canvas.toDataURL(), jpeg: canvas.toDataURL("image/jpeg") })
      ctx.fillStyle = "white"
      ctx.fillRect(0, 0, size.width, size.height)
      ctx.fillStyle = "blue"
      ctx.fillRect(0, 387, 402, 155)
      const chart = encode()
      ctx.fillStyle = "white"
      ctx.fillRect(0, 387, 402, 155)
      ctx.fillStyle = "blue"
      ctx.fillRect(0, 62, 402, 19)
      ctx.fillStyle = "black"
      ctx.font = "16px sans-serif"
      stocks.forEach((stock, i) => ctx.fillText(stock, 20, 412 + 48 * i))

      const final = encode()

      if (!pointer) return [chart, final]
      const stages = [chart, final]

      for (let i = 1; i <= 24; i++) {
        ctx.fillStyle = "white"
        ctx.fillRect(0, 0, size.width, size.height)
        ctx.fillStyle = "blue"
        ctx.fillRect(0, 387 - i * 4, 402, 155)
        stages.push(encode())
      }

      if (coast)
        for (let i = 0; i <= 12; i++) {
          ctx.fillStyle = "white"
          ctx.fillRect(0, 0, size.width, size.height)
          stocks.forEach((stock, index) => {
            const y = 395 + index * 48 - (i % 12) * 4
            ctx.fillStyle = "green"
            ctx.fillRect(16, y, 8, 24)
            ctx.fillStyle = "black"
            ctx.fillText(stock, 28, y + 17)
          })
          ctx.fillStyle = i === 12 ? "red" : "blue"
          ctx.fillRect(376, 796, 16, 16)
          stages.push(encode())
        }

      return stages
    },
    { size, stocks, pointer: options.pointer, coast: options.coast },
  )

  const coastFrames = options.coast ? pictures.slice(-13) : []

  const deliver = Promise.withResolvers<void>()
  const metadata = Promise.withResolvers<void>()
  const reading = Promise.withResolvers<void>()
  const actions: { type: string; fromX: number; fromY: number; toX: number; toY: number; durationMs?: number }[] = []
  const pixels = Promise.withResolvers<void>()
  let scrolled = false
  let gated = false
  let coastIndex = 0
  const cursor = () => (options.pointer && lastY !== undefined ? "drag-" + position : scrolled ? "stocks" : "chart")

  const picture = () => {
    if (lastY !== undefined && position > 0) return pictures[1 + Math.min(24, Math.ceil(position / 4))]

    if (options.coast && scrolled) return coastFrames[coastIndex]

    return pictures[Number(scrolled)]
  }

  const videoCursor = () => (options.coast && scrolled ? "coast-" + coastIndex : cursor())

  if (options.pointer) {
    await page.route("**/ios-simulator/pointer", async (route) => {
      const packet = Schema.decodeUnknownSync(IosSimulatorPointer.Input)(route.request().postDataJSON())

      if (packet.udid !== udid || packet.geometry !== geometry) throw new Error("Unexpected pointer calibration")
      pointers.push(packet)

      if (packet.phase === "scrollBegin" && options.beginStatus)
        return route.fulfill({ json: { status: options.beginStatus } })

      if (packet.phase === "scrollBegin") {
        if (
          packet.sequence !== 0 ||
          packet.scrollX === undefined ||
          packet.scrollY === undefined ||
          Math.abs(packet.scrollX - packet.x) + Math.abs(packet.scrollY - packet.y) !== 17 ||
          (packet.scrollX !== packet.x && packet.scrollY !== packet.y)
        )
          throw new Error("Invalid scroll start endpoint")
        position += Math.abs(packet.scrollY - packet.y)
        lastY = packet.scrollY
        await options.holdBegin
      }

      if (packet.phase === "move" && lastY !== undefined) {
        position += Math.abs(packet.y - lastY)
        lastY = packet.y
        await options.holdMove
      }

      if (packet.phase === "up" || packet.phase === "cancel") {
        lastY = undefined
        scrolled = position > 0
        await options.holdTerminal
      }

      await route.fulfill({ json: { status: "accepted" } })
    })
  }
  // Full and quick AX can retain this leaf's old rect even though its measured host moved.

  const rows = () => [
    element([], "", "Markets", [0, 0, 402, 874], "XCUIElementTypeApplication"),
    element([0], "", "Market feed", [0, 62, 402, 724], "XCUIElementTypeScrollView"),
    element([0, 0], "", "Chart host", [0, scrolled ? -74 : 387, 402, 155], "XCUIElementTypeOther"),
    element([0, 0, 0], "", "Line Chart", [0, 387, 402, 155], "XCUIElementTypeOther"),
    element([0, 4], "sectors", "Sectors", [30, 560, 320, 62], "XCUIElementTypeCollectionView"),
    element([0, 5], "wideOffer", "Wide offer", [48, 170, 300, 48], "XCUIElementTypeButton"),
    element([1], "fixedHeader", "Fixed header", [20, 8, 360, 48], "XCUIElementTypeButton"),
    ...stocks.map((name, i) =>
      element([0, i + 1], "", name, [16, (scrolled ? 395 : 640) + 48 * i, 110, 24], "XCUIElementTypeStaticText"),
    ),
  ]

  await page.route("**/ios-simulator/snapshot?*", async (route) => {
    if (scrolled) reading.resolve()

    if (gated) await metadata.promise

    if (options.rejectFirstRefresh && scrolled && actions.length === 1)
      return route.fulfill({ status: 503, json: { message: "Hierarchy unavailable" } })

    return route.fulfill({
      json: {
        ...size,
        image: picture().png,
        hierarchyKind: new URL(route.request().url()).searchParams.get("detail") === "quick" ? "accessibility" : "full",
        elements: rows(),
      },
    })
  })
  await page.route("**/ios-simulator/frame?*", (route) =>
    route.fulfill({
      json: {
        image: picture().jpeg,
        pixelWidth: size.width,
        pixelHeight: size.height,
        logicalWidth: size.width,
        logicalHeight: size.height,
        ...(options.pointer && {
          pointer: true,
          pointerGeometry: geometry,
          scrollBegin: options.oldPointerHost ? undefined : true,
        }),
        capturedAt: new Date().toISOString(),
      },
    }),
  )
  await page.route("**/ios-simulator/live-frame?*", async (route) => {
    if (options.delayLivePixels && scrolled && new URL(route.request().url()).searchParams.has("after"))
      await pixels.promise

    return route.fulfill({
      json:
        new URL(route.request().url()).searchParams.get("after") === videoCursor()
          ? { kind: "idle", cursor: videoCursor() }
          : {
              kind: "frame",
              cursor: videoCursor(),
              image: picture().jpeg,
              pixelWidth: size.width,
              pixelHeight: size.height,
              capturedAt: new Date().toISOString(),
            },
    })
  })
  await page.route("**/ios-simulator/live-hierarchy?*", async (route) => {
    if (scrolled) reading.resolve()

    if (gated) await metadata.promise

    return route.fulfill({
      json:
        new URL(route.request().url()).searchParams.get("after") === cursor()
          ? { kind: "idle", udid, cursor: cursor() }
          : {
              kind: "hierarchy",
              udid,
              cursor: cursor(),
              hierarchyKind: "accessibility",
              capturedAt: new Date().toISOString(),
              ...size,
              elements: rows(),
            },
    })
  })
  await page.route("**/ios-simulator/action", async (route) => {
    actions.push(route.request().postDataJSON().action)
    await deliver.promise
    scrolled = true

    return route.fulfill({ json: { ok: true } })
  })

  return {
    size,
    stocks,
    pictures,
    actions,
    pointers,
    async publishCoast(index: number) {
      coastIndex = index
      const image = coastFrames[index].jpeg
      await page.evaluate(({ image, size }) => window.__nativeVideo.send(image, size), { image, size })

      return image
    },
    deliver,
    pixels,
    metadata,
    pauseMetadata: () => {
      gated = true
    },
    reading: reading.promise,
  }
}

/** Sample the decoded chart edge or marked stock row under the real hit-test surface. */
export function observeScrollPixels(panel: Locator, target: "chart" | "stock") {
  return panel.evaluateHandle((el, target) => {
    const canvas = document.createElement("canvas")
    canvas.width = 1
    canvas.height = 141
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!
    const positions = new Set<number>()
    const colors = new Set<string>()
    let wrong = 0
    let frame = 0

    function sample() {
      const img = el.querySelector<HTMLImageElement>('img[alt="Simulator screenshot"]')

      if (!img?.complete || img.naturalWidth !== 402) return
      ctx.drawImage(img, 18, 275, 1, 140, 0, 0, 1, 140)
      ctx.drawImage(img, 380, 800, 1, 1, 0, 140, 1, 1)
      const pixels = ctx.getImageData(0, 0, 1, 141).data

      if (pixels[560] > 180 && pixels[562] < 70) colors.add("red")

      if (pixels[562] > 180 && pixels[560] < 70) colors.add("blue")

      for (let y = 0; y < 140; y++) {
        const i = y * 4

        if (pixels[i] >= 65) continue

        if (target === "chart" ? pixels[i + 2] <= 180 : pixels[i + 1] <= 80 || pixels[i + 2] >= 65) continue
        const top = 275 + y
        positions.add(top)

        if (target === "chart") return
        const hit = el.querySelector<HTMLElement>('.sim-hit[aria-label="Alphabet"]')
        const box = hit?.getBoundingClientRect()

        if (
          !box ||
          document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest(".sim-hit") !== hit
        )
          return
        const screen = img.getBoundingClientRect()

        if (Math.abs(((box.top - screen.top) * 874) / screen.height - top) > 8) wrong++

        return
      }
    }

    function tick() {
      sample()
      frame = requestAnimationFrame(tick)
    }

    tick()

    return {
      read: () => ({ distinct: positions.size, wrong, colors: colors.size }),
      stop: () => cancelAnimationFrame(frame),
    }
  }, target)
}
