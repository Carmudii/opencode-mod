import type { Page } from "@playwright/test"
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
  options: { rejectFirstRefresh?: boolean; delayLivePixels?: boolean } = {},
) {
  const sessionID = "ses_markets"
  await openSession(page, { name: "Markets", seed: { panes: { [sessionID]: { review: true } } } })
  await mockReviewPhones(page)
  const size = { width: 402, height: 874 }
  const stocks = ["Alphabet", "META", "AMZN"]

  const pictures = await page.evaluate(
    ({ size, stocks }) => {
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

      return [chart, encode()]
    },
    { size, stocks },
  )

  const deliver = Promise.withResolvers<void>()
  const metadata = Promise.withResolvers<void>()
  const reading = Promise.withResolvers<void>()
  const actions: { type: string; fromX: number; fromY: number; toX: number; toY: number; durationMs?: number }[] = []
  const pixels = Promise.withResolvers<void>()
  let scrolled = false
  let gated = false
  const cursor = () => (scrolled ? "stocks" : "chart")
  const picture = () => pictures[Number(scrolled)]
  // Full and quick AX can retain this leaf's old rect even though its measured host moved.

  const rows = () => [
    element([], "", "Markets", [0, 0, 402, 874], "XCUIElementTypeApplication"),
    element([0], "", "Market feed", [0, 62, 402, 724], "XCUIElementTypeScrollView"),
    element([0, 0], "", "Chart host", [0, scrolled ? -74 : 387, 402, 155], "XCUIElementTypeOther"),
    element([0, 0, 0], "", "Line Chart", [0, 387, 402, 155], "XCUIElementTypeOther"),
    element([0, 4], "sectors", "Sectors", [30, 560, 320, 62], "XCUIElementTypeCollectionView"),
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
        capturedAt: new Date().toISOString(),
      },
    }),
  )
  await page.route("**/ios-simulator/live-frame?*", async (route) => {
    if (options.delayLivePixels && scrolled && new URL(route.request().url()).searchParams.has("after"))
      await pixels.promise
    return route.fulfill({
      json:
        new URL(route.request().url()).searchParams.get("after") === cursor()
          ? { kind: "idle", cursor: cursor() }
          : {
              kind: "frame",
              cursor: cursor(),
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
          ? { kind: "idle", udid: "a", cursor: cursor() }
          : {
              kind: "hierarchy",
              udid: "a",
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
    deliver,
    pixels,
    metadata,
    pauseMetadata: () => {
      gated = true
    },
    reading: reading.promise,
  }
}
