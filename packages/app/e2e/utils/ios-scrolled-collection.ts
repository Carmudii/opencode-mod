import type { Page } from "@playwright/test"

const screen = { width: 402, height: 874 }
const bundleId = "com.example.markets"

function carousel(name: string, x: number) {
  const row = (
    path: number[],
    identifier: string,
    role: string,
    label: string,
    x: number,
    y: number,
    width: number,
    height: number,
  ) => ({ path, identifier, role, label, x, y, width, height })
  return [
    row([0], "carousel", "XCUIElementTypeTable", "Markets", 0, 368, 402, 100),
    row([0, 0], "item", "XCUIElementTypeCell", name, 0, 368, 402, 100),
    row([0, 0, 0], "icon", "XCUIElementTypeImage", name + " icon", x + 16, 376, 48, 44),
    row([0, 0, 1], "title", "XCUIElementTypeStaticText", name + " label", x, 423, 80, 29),
    row([0, 0, 2], "icon", "XCUIElementTypeImage", "Clipped sibling", -66, 376, 48, 44),
    ...[42, 130, 202].flatMap((left, i) => [
      row([0, 0, 3 + i * 2], "icon", "XCUIElementTypeImage", "Market " + i + " icon", left + 16, 376, 48, 44),
      row([0, 0, 4 + i * 2], "title", "XCUIElementTypeStaticText", "Market " + i + " label", left, 423, 80, 29),
    ]),
  ]
}

export async function scrollingCollection(page: Page) {
  const images = await page.evaluate(
    (size) =>
      [362, 290].map((x, i) => {
        const canvas = document.createElement("canvas")
        Object.assign(canvas, size)
        const c = canvas.getContext("2d")!
        c.fillStyle = "white"
        c.fillRect(0, 0, size.width, size.height)
        c.fillStyle = i ? "blue" : "green"
        c.fillRect(x + 16, 376, 48, 44)
        c.fillText(i ? "Running Trade" : "Order Book", x, 442)
        return { png: canvas.toDataURL(), jpeg: canvas.toDataURL("image/jpeg") }
      }),
    screen,
  )
  const held = Promise.withResolvers<void>()
  const arrived = Promise.withResolvers<void>()
  let scrolled = false
  let snapshots = 0
  let liveReads = 0
  let layerReads = 0
  await page.route("**/ios-simulator/snapshot?*", (route) => {
    const first = !scrolled || ++snapshots === 1
    return route.fulfill({
      json: {
        ...screen,
        image: images[first ? 0 : 1].png,
        hierarchyKind: "full",
        elements: [
          {
            label: "Markets",
            role: "XCUIElementTypeApplication",
            identifier: "",
            path: [],
            x: 0,
            y: 0,
            ...screen,
            attributes: { bundleIdentifier: bundleId },
          },
          ...carousel(first ? "Order Book" : "Running Trade", first ? 362 : 290),
        ],
      },
    })
  })
  await page.route("**/ios-simulator/source-map?*", (route) => route.fulfill({ json: { screen, matches: [] } }))
  await page.route("**/ios-simulator/view-scene", async (route) => {
    const first = scrolled && ++layerReads === 1
    if (first) {
      arrived.resolve()
      await held.promise
    }
    const nodes = carousel(first ? "Intermediate" : "Running Trade", first ? 326 : 290)
    const id = (i: number) => "342efa14-9ba9-48e8-8f1a-" + String(i + 1).padStart(12, "0")
    return route.fulfill({
      json: {
        bundleId,
        buildId: "84f8a2e9-05b0-43f1-a5d3-09c6bcf41363",
        runtimeSessionId: "3970c628-a95a-40e7-a85a-78716a9294db",
        capturedAt: new Date().toISOString(),
        screen,
        truncated: false,
        nodes: nodes.map((node, i) => {
          const { path, label, identifier, x, y, width, height } = node
          const parent = nodes.findIndex((n) => n.path.join("/") === path.slice(0, -1).join("/"))
          return {
            instanceId: id(i),
            parentId: parent >= 0 ? id(parent) : undefined,
            path,
            label,
            identifier,
            className:
              ["UICollectionView", "UICollectionViewCell"][i] ??
              (node.role === "XCUIElementTypeImage" ? "UIImageView" : "UILabel"),
            siblingIndex: path.at(-1),
            hidden: false,
            alpha: 1,
            zPosition: 0,
            clipsToBounds: true,
            bounds: { x: 0, y: 0, width, height },
            quad: [
              { x, y },
              { x: x + width, y },
              { x: x + width, y: y + height },
              { x, y: y + height },
            ],
            texture: { kind: "unavailable", reason: "Not requested" },
          }
        }),
      },
    })
  })
  await page.route("**/ios-simulator/live-frame?*", (route) => {
    const params = new URL(route.request().url()).searchParams
    if (params.has("responsive")) return route.fallback()
    const cursor = scrolled ? "settled" : "opening"
    return route.fulfill({
      json:
        params.get("after") === cursor
          ? { kind: "idle", cursor }
          : {
              kind: "frame",
              cursor,
              image: images[scrolled ? 1 : 0].jpeg,
              pixelWidth: screen.width,
              pixelHeight: screen.height,
              capturedAt: new Date().toISOString(),
            },
    })
  })
  await page.route("**/ios-simulator/live-hierarchy?*", async (route) => {
    const params = new URL(route.request().url()).searchParams
    const n = scrolled ? ++liveReads : 0
    if (n === 2) {
      arrived.resolve()
      await held.promise
    }
    const cursor = String(n)
    const udid = params.get("udid")
    if (cursor === params.get("after")) return route.fulfill({ json: { kind: "idle", udid, cursor } })
    return route.fulfill({
      json: {
        ...screen,
        kind: "hierarchy",
        hierarchyKind: "accessibility",
        udid,
        cursor,
        capturedAt: new Date().toISOString(),
        elements: [
          ...carousel(n < 2 ? "Order Book" : "Running Trade", n < 2 ? 362 : 290),
          { label: "Countdown " + n, identifier: "ticker", role: "Text", path: [1], x: 5, y: 5, width: 40, height: 20 },
        ],
      },
    })
  })
  return {
    holdFramesUntil(release: Promise<void>) {
      return page.route(/\/ios-simulator\/(live-frame|frame)\?/, async (route) => {
        await release
        return route.fallback()
      })
    },
    scroll() {
      scrolled = true
    },
    get reads() {
      return snapshots + liveReads
    },
    arrived: arrived.promise,
    release: held.resolve,
    images,
  }
}

export async function holdInteractFrames(page: Page, portrait: string) {
  const landscape = await page.evaluate(async (src) => {
    const image = new Image()
    image.src = src
    await image.decode()
    const canvas = document.createElement("canvas")
    canvas.width = image.height
    canvas.height = image.width
    const ctx = canvas.getContext("2d")!
    ctx.translate(canvas.width, 0)
    ctx.rotate(Math.PI / 2)
    ctx.drawImage(image, 0, 0)

    return canvas.toDataURL("image/jpeg")
  }, portrait)

  const requested = Promise.withResolvers<void>()
  const motion = Promise.withResolvers<void>()
  const previous = Promise.withResolvers<void>()
  const current = Promise.withResolvers<void>()
  const captured = Date.now()
  let measurements = 0
  await page.route("**/ios-simulator/capabilities?*", (route) =>
    route.fulfill({ json: { capabilities: { frame: true } } }),
  )
  const inputs: string[] = []
  await page.route(/\/ios-simulator\/(pointer|action)$/, (route) => {
    inputs.push(route.request().url())
    return route.fulfill({ json: { status: "accepted", ok: true } })
  })
  await page.route("**/ios-simulator/live-frame?*", async (route) => {
    await motion.promise
    const cursor = "carousel"

    if (new URL(route.request().url()).searchParams.get("after") === cursor) {
      await current.promise

      return route.fulfill({ json: { kind: "idle", cursor } })
    }

    return route.fulfill({
      json: {
        kind: "frame",
        cursor,
        image: landscape,
        pixelWidth: screen.height,
        pixelHeight: screen.width,
        capturedAt: new Date(captured + 1).toISOString(),
      },
    })
  })
  await page.route("**/ios-simulator/frame?*", async (route) => {
    const stale = ++measurements === 1
    requested.resolve()
    await (stale ? previous.promise : current.promise)
    const width = stale ? screen.width : screen.height
    const height = stale ? screen.height : screen.width
    return route.fulfill({
      json: {
        image: stale ? portrait : landscape,
        pixelWidth: width,
        pixelHeight: height,
        logicalWidth: width,
        logicalHeight: height,
        capturedAt: new Date(captured + (stale ? 0 : 2)).toISOString(),
      },
    })
  })

  return { inputs, landscape, motion, previous, current, requested, measurements: () => measurements }
}
