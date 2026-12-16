import { expect, type Locator, type Page } from "@playwright/test"
import { IosReview } from "@opencode/schema/ios-review"
import { IosSimulator } from "@opencode/schema/ios-simulator"
import { IosSimulatorPointer } from "@opencode/schema/ios-simulator-pointer"
import { InvalidRequestError } from "../../../protocol/src/errors"
import { Schema } from "effect"
import { openSession } from "./workspace"

export async function composerColors(editor: Locator) {
  return editor.evaluate((el) => ({
    background: getComputedStyle(el.closest('[data-component="composer"]')!).backgroundColor,
    text: getComputedStyle(el).color,
    placeholder: getComputedStyle(el.nextElementSibling!).color,
  }))
}

export async function expectSimulatorFieldColors(field: Locator, colors: Awaited<ReturnType<typeof composerColors>>) {
  await expect(field).toBeVisible()
  await expect
    .poll(() =>
      field.evaluate((el) => {
        // SDK TextInput paints the field's surface on its wrapper.
        const wrapper = el.closest('[data-component="text-input-v2"]')
        const background = getComputedStyle(el).backgroundColor

        return wrapper && background === "rgba(0, 0, 0, 0)" ? getComputedStyle(wrapper).backgroundColor : background
      }),
    )
    .toBe(colors.background)
  await expect(field).toHaveCSS("color", colors.text)

  if (await field.getAttribute("placeholder")) {
    expect(await field.evaluate((el) => getComputedStyle(el, "::placeholder").color)).toBe(colors.placeholder)
  }
}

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

export async function openInspectActionTarget(page: Page) {
  const sessionID = "ses_actionfixture"
  await openSession(page, { name: "ActionFixture", seed: { panes: { [sessionID]: { review: true } } } })
  const image = await mockReviewPhones(page)
  const actions: (typeof IosSimulator.Action.Type)[] = []

  const target = {
    path: [0, 0],
    role: "Button",
    identifier: "fixture.reserve",
    label: "Reserve",
    x: 25,
    y: 50,
    width: 48,
    height: 64,
  }

  await page.route("**/ios-simulator/snapshot?*", (route) =>
    route.fulfill({
      json: {
        image,
        width: 100,
        height: 200,
        hierarchyKind: "full",
        elements: [
          {
            path: [0],
            role: "Application",
            identifier: "fixture.station",
            label: "Station",
            x: 0,
            y: 0,
            width: 100,
            height: 200,
          },
          target,
          {
            path: [0, 1],
            role: "StaticText",
            identifier: "fixture.counter",
            label: "Updates " + actions.length,
            x: 5,
            y: 175,
            width: 90,
            height: 20,
          },
        ],
      },
    }),
  )
  await page.route("**/ios-simulator/action", (route) => {
    const packet = Schema.decodeUnknownSync(IosSimulator.ActionInput)(route.request().postDataJSON())
    expect(packet.udid).toBe("a")
    actions.push(packet.action)

    return route.fulfill({ json: { ok: true } })
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const tree = panel.getByRole("tree", { name: "View hierarchy" })
  const properties = panel.getByRole("region", { name: "Properties", exact: true })
  await tree.getByRole("treeitem", { name: /Reserve/ }).click()
  await expect(properties.getByRole("heading", { name: "Reserve", exact: true })).toBeVisible()

  return { actions, target, tree, panel, properties }
}

export async function mockTimetableCapture(page: Page, scrolled = false) {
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

  if (scrolled) {
    Object.assign(elements[1], { role: "CollectionView", height: 34 })
    Object.assign(elements[4], { x: 122, y: 96, width: 14, height: 18 })
    elements.push(
      { role: "Other", label: "", identifier: "", path: [0, 0, 2], x: 18, y: 92, width: 124, height: 78 },
      {
        role: "XCUIElementTypeToolbar",
        label: "Dashboard overlay",
        identifier: "",
        path: [1],
        x: 0,
        y: 0,
        width: 160,
        height: 240,
      },
      { role: "Other", label: "", identifier: "", path: [1, 0], x: 0, y: 0, width: 160, height: 240 },
      {
        role: "Toolbar",
        label: "Trips",
        identifier: "fixture.tab",
        path: [1, 0, 0],
        x: 8,
        y: 210,
        width: 48,
        height: 20,
      },
    )
  }

  const image = await page.evaluate(
    ({ colors, elements, scrolled }) => {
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

        if (scrolled && index === 3) {
          brush.save()
          const viewport = elements[1]
          brush.beginPath()
          brush.rect(viewport.x, viewport.y, viewport.width, viewport.height)
          brush.clip()
        }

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

      if (scrolled) {
        brush.restore()
        const tab = elements[8]
        brush.fillStyle = colors.ink
        brush.fillRect(tab.x, tab.y, tab.width, tab.height)
      }

      return canvas.toDataURL()
    },
    { colors, elements, scrolled },
  )

  await page.route("**/ios-simulator/snapshot?*", (route) =>
    route.fulfill({ json: { image, width: 160, height: 240, hierarchyKind: "full", elements } }),
  )

  return { colors, elements, image }
}

/** A different, visible device screen for testing historical review attachments. */
export async function mockReviewHome(page: Page) {
  const image = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = 320
    canvas.height = 480
    const brush = canvas.getContext("2d")!
    brush.fillStyle = "#771144"
    brush.fillRect(0, 0, 320, 480)
    brush.fillStyle = "white"
    brush.fillText("Fixture Home", 55, 110)

    return canvas.toDataURL()
  })

  const elements = [{ role: "Application", label: "Home", path: [], x: 0, y: 0, width: 160, height: 240 }]
  await page.route("**/ios-simulator/snapshot?*", (route) =>
    route.fulfill({ json: { image, width: 160, height: 240, hierarchyKind: "full", elements } }),
  )

  return image
}

export async function mockReviewMedia(page: Page, hash: string, bytes: Buffer, available = () => true) {
  await page.route("**/api/experimental/media/" + hash, (route) =>
    available()
      ? route.fulfill({ contentType: "image/png", body: bytes })
      : route.fulfill({ status: 503, body: "Stored image temporarily unavailable" }),
  )
}

export async function mockViewHierarchy(page: Page, sessionID: string, options: { foregroundApp?: boolean } = {}) {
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
          ...(options.foregroundApp
            ? [
                {
                  identifier: "",
                  label: "Cards",
                  role: "Application",
                  path: [],
                  attributes: { bundleIdentifier: bundleId },
                  x: 0,
                  y: 0,
                  ...screen,
                },
              ]
            : []),
          {
            identifier: "Photos",
            label: "Photos",
            role: options.foregroundApp ? "Button" : "Application",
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
    const metadata = options.foregroundApp && input.includeTextures === false
    expect(input).toEqual({ udid, bundleId, sessionID, ...(metadata && { includeTextures: false }) })

    if (!connection.available) return route.fulfill({ status: 503, json: { message: "App is disconnected" } })

    if (metadata)
      return route.fulfill({
        json: {
          ...scene,
          nodes: scene.nodes.map((node) => ({ ...node, texture: { kind: "unavailable", reason: "Not requested" } })),
        },
      })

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

export async function openInteractScreen(
  page: Page,
  options: {
    thinIcon?: boolean
    lowContrastField?: boolean
    movedButton?: boolean
    recentNative?: boolean
    renewReference?: boolean
    returnFrame?: Promise<void>
    incompleteCalibration?: "first" | "always"
    pointer?: boolean
    confirm?: Promise<void>
    onAction?: (action: typeof IosSimulator.Action.Type) => Promise<void>
    onPointer?: (packet: IosSimulatorPointer.Input) => Promise<IosSimulatorPointer.Output>
  } = {},
) {
  const udid = "4400aaaa-2222-4333-8444-555555555555"
  const geometry = "1ca31ab0-5feb-4fe7-ba19-f993ebf05ab4"
  const prompts: string[] = []

  const { editor } = await openSession(page, {
    name: "Boarding",
    seed: { panes: { ses_boarding: { review: true } } },
    onPrompt: ({ sessionID }) => prompts.push(sessionID),
  })

  await mockIosReview(page, "ses_boarding")

  // The two encoders sample the same 393×852 pt screen. The timetable animates behind a
  // stationary ticket button. A title in the top left and a badge below it distinguish rotation.
  const sceneOptions = {
    thinIcon: options.thinIcon,
    moved: options.movedButton ?? false,
    field: options.lowContrastField ?? false,
    cycle: !!options.returnFrame,
  }

  const [still, boarding, departing, certified] = await page.evaluate(({ moved, field, thinIcon, cycle }) => {
    return ["calibrated", "boarding", "departing", "certified"].map((scene) => {
      const video = scene !== "calibrated"
      const canvas = document.createElement("canvas")
      canvas.width = video && !thinIcon ? 472 : 1179
      canvas.height = video && !thinIcon ? 1022 : 2556
      const ctx = canvas.getContext("2d")!
      ctx.scale(canvas.width / 393, canvas.height / 852)
      ctx.fillStyle = video ? (scene === "boarding" ? "#743054" : "#285f9a") : "#ccefdf"
      ctx.fillRect(0, 0, 393, 852)
      ctx.fillStyle = "#b5d3f2"
      ctx.fillRect(0, 0, 393, 130)

      if (video) {
        ctx.fillStyle = "#0b0c0d"
        ctx.beginPath()
        ctx.roundRect(146, 13, 101, 33, 16)
        ctx.fill()
      }

      ctx.fillStyle = "#14295b"
      ctx.fillRect(23, 79, 148, 28)
      ctx.fillStyle = "white"
      ctx.font = "bold 17px sans-serif"
      ctx.fillText("Boarding pass", 31, 99)
      ctx.fillStyle = "#304658"
      ctx.fillRect(0, 640, 393, 212)

      if (cycle && scene === "departing") ctx.fillRect(0, 300, 393, 50)
      ctx.fillStyle = "#3da086"
      ctx.fillRect(277, 748, 64, 38)
      ctx.fillStyle = "white"
      ctx.fillRect(282, 751, 10, 8)

      if (field) {
        ctx.fillStyle = "#f6f6f7"
        ctx.fillRect(0, 106, 393, 534)
        ctx.fillStyle = "#f0f0f1"
        ctx.beginPath()
        ctx.roundRect(18, moved && !video ? 173 : 120, 357, 48, 8)
        ctx.fill()
        ctx.fillStyle = "#c1c1c3"
        ctx.font = "17px sans-serif"
        ctx.fillText("Search departures", 43, moved && !video ? 204 : 151)
        ctx.fillStyle = "#365a66"
        ctx.fillRect(18, 238, 357, 190)
        ctx.fillStyle = "#7ed8b8"
        const bars = [28, 145, 62, 112, 47, 163, 73, 135]

        for (let i = 0; i < bars.length; i++) {
          const height = bars[(i + (video ? 3 : 0)) % bars.length]
          ctx.fillRect(30 + i * 43, 414 - height, 30, height)
        }
      }

      const x = moved && (!video || scene === "certified") ? 87 : 224
      ctx.fillStyle = "#3f4251"
      ctx.fillRect(x - 78, 487, 156, 86)
      ctx.fillStyle = "#fbd256"
      ctx.fillRect(x - 64, 502, 128, 56)
      ctx.fillStyle = "#512064"
      ctx.fillRect(x - 13, 518, 8, 22)
      ctx.fillStyle = "#0e5051"
      ctx.fillRect(x + 4, 534, 11, 7)

      if (thinIcon) {
        ctx.fillStyle = "white"
        ctx.fillRect(0, 0, 393, 852)
        ctx.fillStyle = "#121625"
        ctx.resetTransform()
        // Even a two-point change must invalidate a touch on this glyph.
        const center = (moved && !video ? 222 : 224) * 3
        ctx.fillRect(center - 28, 1575, 56, 4)
        ctx.fillRect(center - 28, 1605, 56, 4)
        ctx.fillRect(center - 1, 1572, 4, 36)

        if (video) {
          const scaled = document.createElement("canvas")
          scaled.width = 472
          scaled.height = 1022
          const output = scaled.getContext("2d")!
          output.imageSmoothingQuality = "high"
          output.drawImage(canvas, 0, 0, scaled.width, scaled.height)

          return scaled.toDataURL("image/jpeg", 0.78)
        }
      }

      return canvas.toDataURL("image/jpeg", video ? 0.8 : 0.91)
    })
  }, sceneOptions)

  const certify = Promise.withResolvers<void>()
  const play = Promise.withResolvers<void>()
  const advance = Promise.withResolvers<void>()
  const stop = Promise.withResolvers<void>()
  const validation = Promise.withResolvers<void>()
  const pointers: IosSimulatorPointer.Input[] = []
  const actions: (typeof IosSimulator.Action.Type)[] = []
  let interactReady = false
  let calibrations = 0
  let anchor = ""
  await page.route("**/ios-simulator/devices", (r) => r.fulfill({ json: { devices: [{ udid, name: "Test Phone" }] } }))
  await page.route("**/ios-simulator/snapshot?*", (r) => r.fulfill({ status: 503, json: { message: "No inspection" } }))
  await page.route("**/ios-simulator/capabilities?*", (r) =>
    r.fulfill({ json: { capabilities: { frame: true, pointer: options.pointer ?? true } } }),
  )
  await page.route("**/ios-simulator/frame?*", async (r) => {
    if (new URL(r.request().url()).searchParams.get("mode") === "passive")
      return r.fulfill({
        json: { image: boarding, pixelWidth: 472, pixelHeight: 1022, capturedAt: new Date().toISOString() },
      })

    if ((await page.getByRole("button", { name: "Interact", exact: true }).getAttribute("aria-pressed")) === "true")
      calibrations++

    if (interactReady && (pointers.length > 0 || options.pointer === false)) {
      validation.resolve()
      await options.confirm
    }

    anchor = new Date().toISOString()
    await r.fulfill({
      json: {
        image: still,
        pixelWidth: 1179,
        pixelHeight: 2556,
        capturedAt: anchor,
        logicalWidth: 393,
        logicalHeight: 852,
        ...(options.pointer === false && options.recentNative && { pointerGeometry: geometry }),
        ...(options.pointer !== false && {
          pointer: true,
          pointerGeometry:
            options.incompleteCalibration === "always" ||
            (options.incompleteCalibration === "first" && calibrations === 1)
              ? undefined
              : geometry,
        }),
      },
    })
  })
  await page.route("**/ios-simulator/live-frame?*", async (r) => {
    const params = new URL(r.request().url()).searchParams
    const cursor = params.get("after")

    if (!params.has("responsive") || cursor === "returned" || (cursor === "departing" && !options.returnFrame)) {
      await stop.promise

      return r.abort()
    }

    let packet = { cursor: "boarding", image: boarding, ready: play.promise }

    if (options.recentNative && !cursor) {
      packet = { cursor: "certified", image: certified, ready: certify.promise }
    } else if (cursor === "boarding") {
      packet = { cursor: "departing", image: departing, ready: advance.promise }
    } else if (cursor === "departing" && options.returnFrame) {
      packet = { cursor: "returned", image: boarding, ready: options.returnFrame }
    }

    await packet.ready
    await r.fulfill({
      json: {
        kind: "frame",
        cursor: packet.cursor,
        image: packet.image,
        pixelWidth: 472,
        pixelHeight: 1022,
        capturedAt: new Date().toISOString(),
        ...((packet.cursor === "certified" ||
          packet.cursor === "returned" ||
          (options.renewReference && packet.cursor === "departing")) && {
          reference: { pixelWidth: 1179, pixelHeight: 2556, capturedAt: anchor },
        }),
      },
    })
  })
  await page.route("**/ios-simulator/pointer", async (r) => {
    const packet = Schema.decodeUnknownSync(IosSimulatorPointer.Input)(r.request().postDataJSON())
    expect(packet.udid).toBe(udid)
    pointers.push(packet)

    return r.fulfill({ json: (await options.onPointer?.(packet)) ?? { status: "accepted" } })
  })
  await page.route("**/ios-simulator/action", async (r) => {
    const packet = Schema.decodeUnknownSync(IosSimulator.ActionInput)(r.request().postDataJSON())
    expect(packet.udid).toBe(udid)
    actions.push(packet.action)
    await options.onAction?.(packet.action)
    await r.fulfill({ json: { ok: true } })
  })

  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  await panel.getByRole("button", { name: "Interact", exact: true }).click()
  const screen = panel.getByRole("region", { name: "Control simulator screen" })
  const image = panel.getByRole("img", { name: "Simulator screenshot" })
  await expect(screen).toHaveAttribute("aria-disabled", "false")
  interactReady = true
  const rect = await screen.boundingBox()

  if (!rect) throw new Error("Missing simulator control surface")
  const point = options.lowContrastField ? { x: 100, y: 145 } : { x: 224, y: 530 }
  const target = { x: rect.x + (rect.width * point.x) / 393, y: rect.y + (rect.height * point.y) / 852 }

  return {
    editor,
    prompts,
    panel,
    screen,
    image,
    departing,
    boarding,
    target,
    geometry,
    pointers,
    actions,
    validation: validation.promise,
    get calibrations() {
      return calibrations
    },
    async play() {
      if (options.recentNative) {
        certify.resolve()
        await expect(image).toHaveAttribute("src", certified)
      }

      play.resolve()
      await expect(image).toHaveAttribute("src", boarding)
      await expect
        .poll(() => image.evaluate((el) => el instanceof HTMLImageElement && el.complete && el.naturalWidth === 472))
        .toBe(true)
    },
    advance: advance.resolve,
    close() {
      certify.resolve()
      play.resolve()
      advance.resolve()
      stop.resolve()
    },
  }
}

// Hold a detached JPEG decoded during gesture validation. The
// visible simulator image must still be able to advance to the next frame.
export function holdGestureDecode(page: Page) {
  return page.evaluateHandle(() => {
    const decode = HTMLImageElement.prototype.decode
    let gate = Promise.withResolvers<void>()
    let pending = false
    HTMLImageElement.prototype.decode = async function () {
      if (!this.isConnected && !pending) {
        pending = true
        await gate.promise
      }

      return decode.call(this)
    }

    return {
      pending: () => pending,
      next() {
        pending = false
        gate.resolve()
        gate = Promise.withResolvers<void>()
      },
      release() {
        HTMLImageElement.prototype.decode = decode
        gate.resolve()
      },
    }
  })
}
