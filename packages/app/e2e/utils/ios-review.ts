import { expect, type Page } from "@playwright/test"
import { IosReview } from "@opencode/schema/ios-review"
import { IosSimulator } from "@opencode/schema/ios-simulator"
import { InvalidRequestError } from "../../../protocol/src/errors"
import { Schema } from "effect"

export async function mockIosReview(page: Page, sessionID: string) {
  const records = new Map<string, IosReview.Comment>()
  const list = () => ({ comments: [...records.values()] })
  await page.route("**/api/experimental/ios-review?*", (route) => {
    expect(new URL(route.request().url()).searchParams.get("sessionID")).toBe(sessionID)

    return route.fulfill({ json: list() })
  })
  await page.route("**/api/experimental/ios-review/comment", (route) => {
    const body = route.request().postDataJSON()
    expect(body.sessionID).toBe(sessionID)
    const { id, revision, action } = Schema.decodeUnknownSync(IosReview.Mutation)(body)
    const row = records.get(id)

    if (!row || revision !== row.revision)
      return route.fulfill({ status: 409, json: { message: "Conflicting review revision" } })
    expect(action).toEqual({ type: "verify" })
    records.set(id, {
      ...row,
      revision: revision + 1,
      status: "AWAITING_REVIEW",
      verification: {
        at: new Date().toISOString(),
        outcome: "passed",
        actual: 64,
        reason: "Runtime width measured",
      },
    })

    return route.fulfill({ json: list() })
  })

  const pictures = new Map<string, string>()
  const reads: string[] = []
  await page.route("**/api/experimental/ios-review/capture", (route) => {
    const { sessionID: session, id, revision, kind } = route.request().postDataJSON()
    expect(session).toBe(sessionID)
    expect(records.get(id)?.revision).toBe(revision)
    expect(kind).toBe("after")
    pictures.set(id + kind, pictures.get(id + "before")!)

    return route.fulfill({ json: { id, kind } })
  })
  await page.route("**/api/experimental/ios-review/evidence*", async (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON()
      expect(body.sessionID).toBe(sessionID)
      const { id, revision, kind, image } = Schema.decodeUnknownSync(IosReview.Attach)(body)
      expect(revision).toBe(records.get(id)?.revision)
      pictures.set(id + kind, image)

      return route.fulfill({ json: { id, kind } })
    }

    const query = new URL(route.request().url()).searchParams
    expect(query.get("sessionID")).toBe(sessionID)
    const id = query.get("id")!
    const kind = query.get("kind")!
    reads.push(id + kind)
    const image = pictures.get(id + kind)

    return image
      ? route.fulfill({
          json: {
            id,
            kind,
            image,
            attachedAt: "2026-11-29T05:06:00Z",
            source: kind === "after" ? "simulator" : "attachment",
            ...(kind === "after" && {
              capture: {
                capturedAt: "2026-11-29T05:05:00Z",
                buildId: "native-build",
                runtimeSessionId: "native-runtime",
              },
            }),
          },
        })
      : route.fulfill({ status: 400, json: new InvalidRequestError({ message: "Missing evidence" }) })
  })

  return { records, pictures, reads }
}

export async function mockReviewPhones(page: Page) {
  const devices = [
    { udid: "a", name: "Phone A" },
    { udid: "b", name: "Phone B" },
  ]

  const image =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGQAAADICAAAAAA7VxsdAAAAKklEQVR4nO3BMQEAAADCoPVPbQlPoAAAAAAAAAAAAAAAAAAAAAAAAADgZ07oAAFuUb5aAAAAAElFTkSuQmCC"

  const frame = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = 100
    canvas.height = 200

    return canvas.toDataURL("image/jpeg")
  })

  await page.route("**/ios-simulator/devices", (route) => route.fulfill({ json: { devices } }))
  await page.route("**/ios-simulator/frame?*", (route) =>
    route.fulfill({
      json: {
        image: frame,
        pixelWidth: 100,
        pixelHeight: 200,
        logicalWidth: 100,
        logicalHeight: 200,
        capturedAt: new Date().toISOString(),
      },
    }),
  )
  await page.route("**/ios-simulator/capabilities?*", (route) => route.fulfill({ json: { capabilities: {} } }))
  await page.route("**/ios-simulator/snapshot?*", (route) =>
    route.fulfill({
      json: {
        image,
        width: 100,
        height: 200,
        hierarchyKind: new URL(route.request().url()).searchParams.get("detail") === "quick" ? "accessibility" : "full",
        elements: ["Badge", "Title", "Repeated", "Repeated", ""].map((label, i) => ({
          identifier: label,
          label,
          role: "Button",
          x: i === 0 ? 10 : 5,
          y: 10 + i * 55,
          width: i === 0 ? 34 : 48,
          height: 48,
          path: [i],
        })),
      },
    }),
  )

  return image
}

export async function mockTimetableCapture(page: Page) {
  await mockReviewPhones(page)
  const colors = { screen: "#34567c", card: "#d5e6ef", button: "#ffcf25", ink: "#772744", badge: "#079d90" }

  const elements = [
    { label: "Timetable", identifier: "fixture.card", role: "Group", path: [], x: 12, y: 20, width: 136, height: 174 },
    { label: "Actions", identifier: "fixture.actions", role: "Group", path: [0], x: 18, y: 92, width: 124, height: 78 },
    {
      label: "Button strip",
      identifier: "fixture.strip",
      role: "Group",
      path: [0, 0],
      x: 18,
      y: 92,
      width: 124,
      height: 78,
    },
    {
      label: "Reserve",
      identifier: "fixture.reserve",
      role: "Button",
      path: [0, 0, 0],
      x: 28,
      y: 110,
      width: 92,
      height: 38,
    },
    {
      label: "Available",
      identifier: "fixture.badge",
      role: "StaticText",
      path: [0, 0, 1],
      x: 105,
      y: 134,
      width: 23,
      height: 20,
    },
  ]

  const image = await page.evaluate(
    ({ colors, elements }) => {
      const canvas = document.createElement("canvas")
      canvas.width = 320
      canvas.height = 480
      const brush = canvas.getContext("2d")!
      brush.scale(2, 2)
      brush.fillStyle = colors.screen
      brush.fillRect(0, 0, 160, 240)
      // The two nested groups are transparent. The badge covers the button's lower right corner.

      for (const [index, color] of [
        [0, colors.card],
        [3, colors.button],
        [4, colors.badge],
      ] as const) {
        const box = elements[index]
        brush.fillStyle = color
        brush.fillRect(box.x, box.y, box.width, box.height)
      }

      brush.fillStyle = colors.ink
      brush.font = "bold 12px sans-serif"
      brush.fillText("Today", 22, 46)
      brush.font = "bold 10px sans-serif"
      brush.fillText("Reserve", 61, 138)
      // A filled T beside the label gives the text-color check a sample inside the stroke on every platform.
      brush.fillRect(39, 117, 25, 6)
      brush.fillRect(45, 117, 13, 20)

      return canvas.toDataURL()
    },
    { colors, elements },
  )

  await page.route("**/ios-simulator/snapshot?*", (route) =>
    route.fulfill({ json: { image, width: 160, height: 240, hierarchyKind: "full", elements } }),
  )

  return { colors, elements, image }
}

export async function mockViewHierarchy(page: Page, sessionID: string) {
  await mockReviewPhones(page)
  const bundleId = "com.example.cards"
  const udid = "a"
  const buildId = "84f8a2e9-05b0-43f1-a5d3-09c6bcf41363"
  const runtimeSessionId = "3970c628-a95a-40e7-a85a-78716a9294db"
  const windowId = "98048e34-d43e-43af-9807-e7473c4fbd10"
  const backId = "de50454d-fe75-4666-95de-24582a08ac07"
  const frontId = "342efa14-9ba9-48e8-8f1a-796bd66688a7"
  const screen = { width: 160, height: 256 }
  const frame = { x: 30, y: 102, width: 100, height: 52 }
  const bounds = { x: 0, y: 0, width: 100, height: 52 }

  const images = await page.evaluate(
    ({ screen, frame }) => {
      const canvas = document.createElement("canvas")
      canvas.width = screen.width
      canvas.height = screen.height
      const ctx = canvas.getContext("2d")!
      ctx.fillStyle = "#eef1f7"
      ctx.fillRect(0, 0, screen.width, screen.height)
      ctx.fillStyle = "#18304c"
      ctx.font = "bold 13px sans-serif"
      ctx.fillText("Cards", 14, 30)
      const background = canvas.toDataURL()

      function card(title: string, color: string) {
        const tile = document.createElement("canvas")
        tile.width = frame.width
        tile.height = frame.height
        const brush = tile.getContext("2d")!
        brush.fillStyle = color
        brush.fillRect(0, 0, tile.width, tile.height)
        brush.fillStyle = "#ffffff"
        brush.font = "bold 13px sans-serif"
        brush.fillText(title, 10, 30)

        return tile
      }

      const back = card("Balance", "#227966")
      const front = card("Review", "#284f97")
      ctx.drawImage(front, frame.x, frame.y)

      return { screen: canvas.toDataURL(), background, back: back.toDataURL(), front: front.toDataURL() }
    },
    { screen, frame },
  )

  const quad = ({ x, y, width, height }: typeof frame) => [
    { x, y },
    { x: x + width, y },
    { x: x + width, y: y + height },
    { x, y: y + height },
  ]

  const texture = (image: string, size: { width: number; height: number }) => ({
    kind: "isolated" as const,
    image,
    pixelWidth: size.width,
    pixelHeight: size.height,
  })

  const tile = {
    identifier: "demo.tile",
    siblingIndex: 0,
    hidden: false,
    alpha: 1,
    zPosition: 0,
    clipsToBounds: true,
    bounds,
    quad: quad(frame),
  }

  const scene = Schema.decodeUnknownSync(IosSimulator.ViewSceneOutput)({
    bundleId,
    buildId,
    runtimeSessionId,
    capturedAt: "2026-11-29T10:01:00Z",
    screen,
    truncated: false,
    nodes: [
      {
        ...tile,
        instanceId: windowId,
        path: [0],
        identifier: "cards.window",
        className: "UIWindow",
        label: "Cards",
        windowLevel: 0,
        bounds: { x: 0, y: 0, ...screen },
        quad: quad({ x: 0, y: 0, ...screen }),
        texture: texture(images.background, screen),
      },
      {
        ...tile,
        instanceId: backId,
        parentId: windowId,
        path: [0, 0],
        className: "UIView",
        label: "Balance",
        alpha: 0.75,
        texture: texture(images.back, frame),
      },
      {
        ...tile,
        instanceId: frontId,
        parentId: backId,
        path: [0, 0, 0],
        className: "UIButton",
        label: "Review",
        texture: texture(images.front, frame),
      },
    ],
  })

  await page.route("**/ios-simulator/snapshot?*", (route) =>
    route.fulfill({
      json: {
        ...screen,
        image: images.screen,
        hierarchyKind: new URL(route.request().url()).searchParams.get("detail") === "quick" ? "accessibility" : "full",
        elements: [
          {
            identifier: "Photos",
            label: "Photos",
            role: "Application",
            path: [1],
            x: 11,
            y: 40,
            width: 32,
            height: 32,
          },
          { identifier: "demo.tile", label: "Review", role: "Button", path: [3], ...frame },
        ],
      },
    }),
  )
  const captures: unknown[] = []
  const lookups: URLSearchParams[] = []
  const connection = { available: true }
  await page.route("**/ios-simulator/view-scene", (route) => {
    const input = route.request().postDataJSON()
    captures.push(input)
    expect(route.request().method()).toBe("POST")
    expect(input).toEqual({ udid, bundleId, sessionID })

    if (!connection.available) return route.fulfill({ status: 503, json: { message: "App is disconnected" } })

    return route.fulfill({ json: scene })
  })
  await page.route("**/ios-simulator/source-map?*", (route) => {
    const params = new URL(route.request().url()).searchParams
    lookups.push(params)
    expect(params.get("sessionID")).toBe(sessionID)
    expect(params.get("bundleId")).toBe(bundleId)
    expect(params.get("udid")).toBe(udid)
    const instance = params.get("nativeInstanceId")
    const selected = scene.nodes.find((node) => node.instanceId === instance)

    if (instance) {
      expect(selected).toBeDefined()
      expect(params.get("identifier")).toBe("")
      expect(params.get("nativePath")).toBe(selected!.path.join("/"))
      expect(params.get("buildId")).toBe(buildId)
      expect(params.get("runtimeSessionId")).toBe(runtimeSessionId)
    }

    return route.fulfill({
      json: {
        build: { id: buildId },
        runtimeSessionId,
        capturedAt: params.get("capture") === "fresh" ? "2026-11-29T10:02:00Z" : "2026-11-29T10:01:00Z",
        screen,
        matches: selected
          ? [
              {
                instanceId: selected.instanceId,
                className: selected.className,
                path: selected.path,
                frame: selected.instanceId === windowId ? { x: 0, y: 0, ...screen } : frame,
                constraints: [],
                appearance: { alpha: selected.alpha, isHidden: false },
                properties: { accessibilityLabel: selected.label },
              },
            ]
          : [],
      },
    })
  })

  return { scene, images, frame, bundleId, udid, backId, frontId, connection, captures, lookups }
}
