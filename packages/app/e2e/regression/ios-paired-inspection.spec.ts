import { expect, test, type Page } from "@playwright/test"
import { openSession } from "../utils/workspace"
import { mockIosReview, mockViewHierarchy } from "../utils/ios-review"
import { holdRoute, sessionHref } from "../utils/app"

async function motionFixture(page: Page, secondSession = false) {
  const sessionID = "ses_motion"
  await openSession(page, {
    name: "Motion",
    sessions: secondSession
      ? [
          { id: sessionID, title: "Motion" },
          { id: "ses_annex", title: "Annex" },
        ]
      : undefined,
    seed: { panes: { [sessionID]: { review: true } } },
  })
  await mockIosReview(page, sessionID)
  const fixture = await mockViewHierarchy(page, sessionID, { foregroundApp: true })
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const button = (name: string) => panel.getByRole("button", { name, exact: true })
  const image = panel.getByRole("img", { name: "Simulator screenshot", exact: true })

  const pictures = await page.evaluate(() =>
    [0, 1, 2, 3].map((i) => {
      const c = Object.assign(document.createElement("canvas"), { width: 160, height: 256 })
      const ctx = c.getContext("2d")!
      ctx.fillStyle = "#fff"
      ctx.fillRect(0, 0, 160, 256)
      ctx.fillStyle = ["#004488", "#ee7733", "#228833", "#884488"][i]
      ctx.fillRect(20, 30 + (i === 3 ? 0 : i) * 55, 100, 45)

      return c.toDataURL("image/jpeg")
    }),
  )

  let seq = 0
  let stable = false
  let replay = false
  const replayed = Promise.withResolvers<void>()
  let didReplay = false
  const nextRead = Promise.withResolvers<string | undefined>()
  await page.route("**/ios-simulator/action", async (route) => {
    expect(route.request().postDataJSON().action.type).toBe("swipe")
    seq = 1
    await route.fulfill({ json: { ok: true } })
  })
  await page.route("**/ios-simulator/inspection-frame", (route) => {
    const { after, udid, bundleId } = route.request().postDataJSON()

    if (udid !== fixture.udid) return route.fulfill({ json: { kind: "unavailable" } })
    expect(bundleId).toBe(fixture.bundleId)
    const i = replay ? 0 : seq

    if (replay) {
      replay = false
      didReplay = true
      replayed.resolve()
    } else if (didReplay) {
      nextRead.resolve(after)
    }

    const frame = packet(i)

    return route.fulfill({ json: after === frame.cursor ? { kind: "idle", cursor: after } : frame })
  })

  function packet(i: number) {
    const sequence = i + 1
    const cursor = fixture.scene.runtimeSessionId + ":" + sequence
    const item = stable ? 0 : i
    const y = 30 + item * 55
    const label = ["Initial", "Oak", "Elm"][item]

    const nodes = fixture.scene.nodes
      .filter((n) => n.instanceId !== fixture.backId)
      .map(({ texture, ...n }) =>
        n.instanceId !== fixture.frontId
          ? n
          : {
              ...n,
              label,
              identifier: "row." + label,
              bounds: { x: 0, y: 0, width: 100, height: 45 },
              quad: [
                { x: 20, y },
                { x: 120, y },
                { x: 120, y: y + 45 },
                { x: 20, y: y + 45 },
              ],
            },
      )

    return {
      kind: "frame",
      cursor,
      sequence,
      bundleId: fixture.bundleId,
      buildId: fixture.scene.buildId,
      runtimeSessionId: fixture.scene.runtimeSessionId,
      capturedAt: new Date().toISOString(),
      screen: fixture.scene.screen,
      pixelWidth: 160,
      pixelHeight: 256,
      image: pictures[stable ? 3 : i],
      nodes,
    }
  }

  return {
    panel,
    button,
    image,
    pictures,
    packet,
    fixture,
    advanceStable: () => {
      stable = true
      seq = 2
    },
    advance: () => {
      seq = 2
    },
    replayOld: async () => {
      replay = true
      await replayed.promise

      return nextRead.promise
    },
  }
}

for (const mode of ["Capture", "Live"] as const)
  test(`${mode} picks the UIKit button from the displayed frame while accessibility is delayed`, async ({ page }) => {
    const { panel, button, image, pictures, advance, replayOld, fixture } = await motionFixture(page)
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await expect(panel.getByText("UIKit view hierarchy", { exact: true })).toBeVisible()

    if (mode === "Live") await button("Watch live simulator").click()
    await button("Interact").click()
    const gate = await holdRoute(page, "**/ios-simulator/snapshot?*")
    const liveHierarchy = await holdRoute(page, "**/ios-simulator/live-hierarchy?*")
    const layers = await holdRoute(page, "**/ios-simulator/view-scene")

    try {
      const surface = panel.getByRole("region", { name: "Control simulator screen" })
      await expect(surface).toHaveAttribute("aria-disabled", "false")
      const swipe = page.waitForResponse("**/ios-simulator/action")
      await surface.hover()
      await page.mouse.wheel(0, 96)
      await (await swipe).finished()
      await button("Inspect").click()

      for (const [i, label] of [
        [1, "Oak"],
        [2, "Elm"],
      ] as const) {
        if (mode === "Capture" && i === 2) break

        if (i === 2) advance()
        await expect(image).toHaveAttribute("src", pictures[i])
        const box = (await image.boundingBox())!
        await page.mouse.click(box.x + box.width * 0.4, box.y + (box.height * (45 + i * 55)) / 256)
        await expect(
          panel.getByRole("region", { name: "Properties" }).getByRole("heading", { name: label, exact: true }),
        ).toBeVisible()
      }

      if (mode === "Live") {
        expect(await replayOld()).toBe(fixture.scene.runtimeSessionId + ":3")
        await expect(image).toHaveAttribute("src", pictures[2])
      }

      const properties = panel.getByRole("region", { name: "Properties" })
      await properties.getByRole("button", { name: "Add review comment", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Review comment", exact: true })
      await dialog.getByRole("textbox").fill("Check the selected row")
      await expect(dialog.getByRole("textbox")).toHaveValue("Check the selected row")
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
      await expect(dialog).toHaveCount(0)
    } finally {
      gate.release()
      liveHierarchy.release()
      layers.release()
    }
  })

for (const mode of ["Live", "Capture"] as const)
  test(`${mode} keeps its last SDK image and hierarchy when returning to a chat`, async ({ page }) => {
    await page.clock.install()
    const { panel, image, pictures, button, advance, packet } = await motionFixture(page, true)
    const tree = panel.getByRole("region", { name: "View hierarchy" })
    const properties = panel.getByRole("region", { name: "Properties" })
    const row = tree.getByRole("treeitem", { name: /Initial/ })
    const title = properties.getByRole("heading", { name: "Initial" })
    const positions = () => Promise.all([row, title].map((item) => item.evaluate((el) => el.getBoundingClientRect().y)))
    const inputs: string[] = []
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname

      if (/\/ios-simulator\/(?:action|pointer)$/.test(path)) inputs.push(path)
    })
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await expect(image).toHaveAttribute("src", pictures[0])

    if (mode === "Live") await button("Watch live simulator").click()
    await row.click()
    await expect(title).toBeVisible()
    const before = await positions()
    const previous = packet(0)
    await page.locator(`[data-titlebar-tab-link][href="${sessionHref("ses_annex")}"]`).click()
    await expect(page.getByRole("heading", { name: "Annex", exact: true })).toBeVisible()
    await expect(panel).toHaveCount(0)

    if (mode === "Live") await page.clock.fastForward(6000)

    const native = await holdRoute(
      page,
      mode === "Live" ? "**/ios-simulator/live-hierarchy?*" : "**/ios-simulator/snapshot?*",
    )

    const next = Promise.withResolvers<void>()
    const requested = Promise.withResolvers<{ after?: string; fresh?: boolean }>()
    await page.route("**/ios-simulator/inspection-frame", async (route) => {
      const query = route.request().postDataJSON()
      requested.resolve(query)

      // The previous publication can still be leased when the user returns to the same runtime.
      if (!query.fresh && !query.after) return route.fulfill({ json: previous })
      await next.promise

      return route.fallback()
    })

    try {
      await page.locator(`[data-titlebar-tab-link][href="${sessionHref("ses_motion")}"]`).click()
      const query = await requested.promise
      expect(query).toMatchObject({ fresh: true, after: previous.cursor })
      await expect(image).toHaveAttribute("src", pictures[0])
      await expect(row).toHaveAttribute("aria-selected", "true")
      await expect(title).toBeVisible()
      const after = await positions()
      expect(Math.max(...after.map((y, i) => Math.abs(y - before[i])))).toBeLessThanOrEqual(1)
      await expect(panel.locator(".sim-hit")).toHaveCount(0)
      await image.click()
      await page.keyboard.press("ArrowDown")
      advance()
      next.resolve()
      await expect(image).toHaveAttribute("src", pictures[2])
      await expect(tree.getByRole("treeitem", { name: /Elm/ })).toBeVisible()
      await expect(tree.getByRole("treeitem", { selected: true })).toHaveCount(0)
      expect(inputs).toEqual([])
    } finally {
      next.resolve()
      native.release()
    }
  })

for (const outcome of ["unavailable", "disconnected", "pending"] as const)
  test(`a returning Capture takes the new accessibility snapshot while the SDK is ${outcome}`, async ({ page }) => {
    const { image, pictures, panel, fixture } = await motionFixture(page, true)
    fixture.connection.available = false
    const tree = panel.getByRole("region", { name: "View hierarchy" })
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await expect(image).toHaveAttribute("src", pictures[0])
    await tree.getByRole("treeitem", { name: /Initial/ }).click()
    await page.locator(`[data-titlebar-tab-link][href="${sessionHref("ses_annex")}"]`).click()
    await expect(panel).toHaveCount(0)

    await page.route("**/ios-simulator/snapshot?*", (route) =>
      route.fulfill({
        json: {
          ...fixture.scene.screen,
          hierarchyKind: "full",
          image: fixture.images.background,
          elements: [
            {
              path: [],
              role: "Application",
              identifier: "",
              label: "Cards",
              x: 0,
              y: 0,
              ...fixture.scene.screen,
              attributes: { bundleIdentifier: fixture.bundleId },
            },
            {
              path: [0],
              role: "Button",
              identifier: "replacement",
              label: "Replacement",
              x: 20,
              y: 55,
              width: 90,
              height: 50,
            },
          ],
        },
      }),
    )
    const native = await holdRoute(page, "**/ios-simulator/snapshot?*")
    const retry = Promise.withResolvers<void>()
    let attempted = false
    await page.route("**/ios-simulator/inspection-frame", (route) => {
      if (attempted) retry.resolve()
      attempted = true

      return outcome === "disconnected" ? route.abort("failed") : route.fulfill({ json: { kind: "unavailable" } })
    })
    const sdk = await holdRoute(page, "**/ios-simulator/inspection-frame")

    try {
      await page.locator(`[data-titlebar-tab-link][href="${sessionHref("ses_motion")}"]`).click()
      await Promise.all([native.arrived, sdk.arrived])

      if (outcome !== "pending") {
        sdk.release()
        await retry.promise
      }

      await expect(image).toHaveAttribute("src", pictures[0])
      await expect(panel.locator(".sim-hit")).toHaveCount(0)
      await expect(panel.getByRole("button", { name: "Add review comment", exact: true })).toBeDisabled()
      native.release()
      await expect(image).toHaveAttribute("src", fixture.images.background)
      await expect(tree.getByRole("treeitem", { name: /Replacement/ })).toBeVisible()
      await panel.getByRole("button", { name: "Replacement", exact: true }).click()
      await expect(panel.getByRole("button", { name: "Add review comment", exact: true })).toBeEnabled()
    } finally {
      native.release()
      sdk.release()
    }
  })

test("Live resumes the last displayed app when its previous accessibility snapshot belongs to another app", async ({
  page,
}) => {
  const { panel, button, image, pictures, packet, fixture } = await motionFixture(page, true)
  fixture.connection.available = false
  const active = { udid: fixture.udid, bundleId: "com.example.active" }
  await mockLiveForeground(page, active)
  await page.route("**/ios-simulator/inspection-frame", (route) => {
    const { bundleId, after } = route.request().postDataJSON()

    if (bundleId !== active.bundleId) return route.fulfill({ json: { kind: "unavailable" } })
    const next = { ...packet(1), bundleId }

    return route.fulfill({ json: after === next.cursor ? { kind: "idle", cursor: after } : next })
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  await expect(panel.getByRole("button", { name: "Photos", exact: true })).toBeVisible()
  await button("Watch live simulator").click()
  await expect(image).toHaveAttribute("src", pictures[1])
  const row = panel.getByRole("treeitem", { name: /Oak/ })
  await expect(row).toBeVisible()
  await page.locator(`[data-titlebar-tab-link][href="${sessionHref("ses_annex")}"]`).click()
  await expect(panel).toHaveCount(0)
  const native = await holdRoute(page, "**/ios-simulator/live-hierarchy?*")
  const sdk = await holdRoute(page, "**/ios-simulator/inspection-frame")

  try {
    await page.locator(`[data-titlebar-tab-link][href="${sessionHref("ses_motion")}"]`).click()
    await Promise.all([native.arrived, sdk.arrived])
    await expect(image).toHaveAttribute("src", pictures[1])
    await expect(row).toBeVisible()
    await expect(panel.locator(".sim-hit")).toHaveCount(0)
    expect(sdk.requests.map((r) => r.postDataJSON().bundleId)).toEqual([active.bundleId])
  } finally {
    native.release()
    sdk.release()
  }
})

test("Refresh captures a new paired screenshot and hierarchy", async ({ page }) => {
  const { panel, button, image, pictures, advance } = await motionFixture(page)
  await page.route("**/ios-simulator/inspection-frame", (route) => {
    if (route.request().postDataJSON().fresh) advance()

    return route.fallback()
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  await expect(image).toHaveAttribute("src", pictures[0])
  await expect(panel.getByRole("treeitem", { name: /Initial/ })).toBeVisible()
  await button("Refresh").click()
  await expect(image).toHaveAttribute("src", pictures[2])
  await expect(panel.getByRole("treeitem", { name: /Elm/ })).toBeVisible()
})

test("a pending inspection frame from the previous device cannot replace the current view", async ({ page }) => {
  const { panel, button, image, pictures, advance } = await motionFixture(page)
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  await button("Watch live simulator").click()
  await expect(image).toHaveAttribute("src", pictures[0])
  await page.route("**/ios-simulator/view-scene", (route) =>
    route.request().postDataJSON().udid === "b"
      ? route.fulfill({ status: 503, json: { message: "Device B has no connected debug app" } })
      : route.fallback(),
  )
  const held = await holdRoute(page, "**/ios-simulator/inspection-frame", { method: "POST" })

  try {
    await held.arrived
    advance()
    const picker = panel.getByRole("button", { name: /^Simulator device/ })
    await picker.click()
    await page.getByRole("option", { name: "Phone B", exact: true }).click()
    await expect(picker).toContainText("Phone B")
    held.release()
    await button("Capture to inspect").click()
    await expect(image).toHaveAttribute("src", /^data:image\/png;/)
    await expect(image).not.toHaveAttribute("src", pictures[2])
  } finally {
    held.release()
  }
})

type MotionPacket = ReturnType<Awaited<ReturnType<typeof motionFixture>>["packet"]>

declare global {
  interface Window {
    __inspectionStream: {
      count(): number
      send(data: MotionPacket): void
    }
  }
}

async function installInspectionStream(page: Page) {
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window)
    let writer: ReadableStreamDefaultController<Uint8Array> | undefined
    let connections = 0

    const receive = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)

      if (new URL(url, location.href).pathname !== "/api/experimental/ios-simulator/inspection-frames")
        return fetch(input, init)
      const req = new Request(input, init)
      connections++

      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              writer = c
              req.signal.addEventListener(
                "abort",
                () => {
                  if (writer === c) writer = undefined
                  c.close()
                },
                { once: true },
              )
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
      )
    }

    Object.defineProperty(window, "fetch", { value: receive, configurable: true, writable: true })
    window.__inspectionStream = {
      count: () => connections,
      send: (data: MotionPacket) => writer?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`)),
    }
  })
}

test("Live keeps a UIKit carousel press on the same moving instance", async ({ page }) => {
  await installInspectionStream(page)
  const { panel, button, image, pictures, packet, fixture } = await motionFixture(page)
  const stream = await page.evaluateHandle(() => window.__inspectionStream)
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  await expect(image).toHaveAttribute("src", pictures[0])
  await button("Watch live simulator").click()
  await expect.poll(() => stream.evaluate((s) => s.count())).toBe(1)
  const moving = packet(1)

  for (const node of moving.nodes) {
    if (node.instanceId !== fixture.frontId) continue
    node.label = "Initial"
    node.identifier = "row.Initial"
  }

  const viewport = panel.getByRole("region", { name: "Simulator image viewport" })
  await viewport.getByRole("button", { name: "Initial", exact: true }).hover()
  await page.mouse.down()

  try {
    await stream.evaluate((s, frame) => s.send(frame), moving)
    await expect(image).toHaveAttribute("src", pictures[1])
  } finally {
    await page.mouse.up()
  }

  await expect(
    panel.getByRole("region", { name: "Properties" }).getByRole("heading", { name: "Initial", exact: true }),
  ).toBeVisible()

  const replacement = packet(2)
  await viewport.getByRole("button", { name: "Initial", exact: true }).hover()
  await page.mouse.down()

  try {
    await stream.evaluate((s, frame) => s.send(frame), replacement)
    await expect(image).toHaveAttribute("src", pictures[2])
  } finally {
    await page.mouse.up()
  }

  const heading = panel.getByRole("region", { name: "Properties" }).getByRole("heading", { name: "Elm", exact: true })
  await expect(heading).toHaveCount(0)
  await viewport.getByRole("button", { name: "Elm", exact: true }).click()
  await expect(heading).toBeVisible()
})

test("one inspection stream carries successive UIKit frames without another snapshot request", async ({ page }) => {
  await installInspectionStream(page)
  const { panel, button, image, pictures, packet } = await motionFixture(page)
  const stream = await page.evaluateHandle(() => window.__inspectionStream)
  const heads: string[] = []
  page.on("request", (req) => {
    if (new URL(req.url()).pathname.endsWith("/ios-simulator/inspection-frame")) heads.push(req.method())
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  await expect(image).toHaveAttribute("src", pictures[0])
  await button("Watch live simulator").click()
  await expect.poll(() => stream.evaluate((s) => s.count())).toBe(1)

  for (const [i, label] of [
    [1, "Oak"],
    [2, "Elm"],
  ] as const) {
    await stream.evaluate((s, frame) => s.send(frame), packet(i))
    await expect(image).toHaveAttribute("src", pictures[i])
    const box = (await image.boundingBox())!
    await page.mouse.click(box.x + box.width * 0.4, box.y + (box.height * (45 + i * 55)) / 256)
    await expect(
      panel.getByRole("region", { name: "Properties" }).getByRole("heading", { name: label, exact: true }),
    ).toBeVisible()
  }

  expect(heads).toEqual(["POST"])
})

for (const kind of ["unchanged", "recycled"] as const)
  test(`Live validates the ${kind} SDK target before sending simulator input`, async ({ page }) => {
    const { panel, button, image, pictures, fixture, packet, advance, advanceStable } = await motionFixture(page)
    const taps: unknown[] = []
    await page.route("**/ios-simulator/action", (route) => {
      taps.push(route.request().postDataJSON().action)

      return route.fulfill({ json: { ok: true } })
    })
    await page.route("**/ios-simulator/view-scene", (route) =>
      route.fulfill({
        json: {
          ...fixture.scene,
          nodes: packet(kind === "unchanged" ? 0 : 2).nodes.map((n) => ({
            ...n,
            texture: { kind: "unavailable", reason: "Not requested" },
          })),
        },
      }),
    )
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await expect(image).toHaveAttribute("src", pictures[0])
    await button("Watch live simulator").click()
    await button("Initial").click()
    const properties = panel.getByRole("region", { name: "Properties" })
    const click = properties.getByRole("button", { name: "Click selected element", exact: true })
    const held = await holdRoute(page, "**/ios-simulator/snapshot?*")

    try {
      await click.click()
      await held.arrived

      if (kind === "unchanged") advanceStable()
      else advance()
      await expect(image).toHaveAttribute("src", pictures[kind === "unchanged" ? 3 : 2])
      held.release()

      if (kind === "unchanged") {
        await expect.poll(() => taps).toEqual([{ type: "tap", x: 70, y: 53 }])
      } else {
        await button("Elm").click()
        await expect(properties.getByRole("heading", { name: "Elm", exact: true })).toBeVisible()
        expect(taps).toEqual([])
      }
    } finally {
      held.release()
    }
  })

test("cold Live discovers the foreground debug app while the initial Capture snapshot is pending", async ({ page }) => {
  const { panel, image, pictures, fixture } = await motionFixture(page)
  const gate = await holdRoute(page, "**/ios-simulator/snapshot?*")
  await mockLiveForeground(page, fixture)

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await gate.arrived
    await panel.getByRole("button", { name: "Watch live simulator", exact: true }).click()
    await expect(image).toHaveAttribute("src", pictures[0])
    const box = (await image.boundingBox())!
    await page.mouse.click(box.x + box.width * 0.4, box.y + (box.height * 45) / 256)
    await expect(
      panel.getByRole("region", { name: "Properties" }).getByRole("heading", { name: "Initial", exact: true }),
    ).toBeVisible()
  } finally {
    gate.release()
  }
})

test("Interact discards the pre-swipe stream and requests a fresh paired frame after input finishes", async ({
  page,
}) => {
  await installInspectionStream(page)
  const { panel, button, image, pictures, packet } = await motionFixture(page)
  const stream = await page.evaluateHandle(() => window.__inspectionStream)
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  await expect(image).toHaveAttribute("src", pictures[0])
  await button("Interact").click()
  const gate = await holdRoute(page, "**/ios-simulator/action")
  const fresh = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let acknowledged = false
  await page.route("**/ios-simulator/inspection-frame", async (r) => {
    if (!acknowledged || !r.request().postDataJSON().fresh) return r.fallback()
    fresh.resolve()
    await release.promise
    await r.fulfill({ json: packet(2) })
  })
  const ax = await holdRoute(page, "**/ios-simulator/snapshot?*")

  try {
    const surface = panel.getByRole("region", { name: "Control simulator screen" })
    await expect(surface).toHaveAttribute("aria-disabled", "false")
    await surface.hover()
    await page.mouse.wheel(0, 96)
    await gate.arrived
    await stream.evaluate((s, p) => s.send(p), packet(1))
    const ack = page.waitForResponse("**/ios-simulator/action")
    acknowledged = true
    gate.release()
    await (await ack).finished()
    await fresh.promise
    await button("Inspect").click()
    await expect(button("Oak")).toHaveCount(0)
    release.resolve()
    await expect(image).toHaveAttribute("src", pictures[2])
    const box = (await image.boundingBox())!
    await page.mouse.click(box.x + box.width * 0.4, box.y + (box.height * 155) / 256)
    await expect(
      panel.getByRole("region", { name: "Properties" }).getByRole("heading", { name: "Elm", exact: true }),
    ).toBeVisible()
  } finally {
    gate.release()
    release.resolve()
    ax.release()
  }
})

test("cold Interact discovers the running debug app before returning to Inspect", async ({ page }) => {
  const { panel, button, image, pictures, fixture } = await motionFixture(page)
  await mockLiveForeground(page, fixture)

  const initial = await holdRoute(
    page,
    (url) => url.pathname.endsWith("/ios-simulator/snapshot") && url.searchParams.get("detail") !== "quick",
  )

  const paired: string[] = []
  page.on("request", (req) => {
    if (new URL(req.url()).pathname.endsWith("/ios-simulator/inspection-frame"))
      paired.push(req.postDataJSON().bundleId)
  })

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await initial.arrived
    await button("Interact").click()
    await expect(panel.getByRole("region", { name: "Control simulator screen" })).toHaveAttribute(
      "aria-disabled",
      "false",
    )
    await expect.poll(() => paired).toContain("com.example.cards")
    await button("Inspect").click()
    await expect(image).toHaveAttribute("src", pictures[0])
    await button("Initial").click()
    await expect(
      panel.getByRole("region", { name: "Properties" }).getByRole("heading", { name: "Initial", exact: true }),
    ).toBeVisible()
  } finally {
    initial.release()
  }
})

async function mockLiveForeground(page: Page, fixture: { udid: string; bundleId: string }) {
  await page.route("**/ios-simulator/live-hierarchy?*", (r) =>
    r.fulfill({
      json: {
        kind: "hierarchy",
        cursor: "foreground",
        width: 160,
        height: 256,
        udid: fixture.udid,
        hierarchyKind: "accessibility",
        capturedAt: new Date().toISOString(),
        elements: [
          {
            path: [],
            role: "Application",
            identifier: "",
            label: "Cards",
            x: 0,
            y: 0,
            width: 160,
            height: 256,
            attributes: { bundleIdentifier: fixture.bundleId },
          },
        ],
      },
    }),
  )
}

test("returning to a hidden Live inspector reads a fresh target after an outstanding SDK frame", async ({ page }) => {
  const { button, image, panel, pictures, packet } = await motionFixture(page)
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  await expect(image).toHaveAttribute("src", pictures[0])
  await button("Watch live simulator").click()
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const served = Promise.withResolvers<void>()
  let old = true
  await page.route("**/ios-simulator/inspection-frame", async (route) => {
    if (!old) return route.fulfill({ json: packet(2) })
    old = false
    arrived.resolve()
    await release.promise

    try {
      await route.fulfill({ json: packet(1) })
    } finally {
      served.resolve()
    }
  })
  await arrived.promise

  const visibility = (hidden: boolean) =>
    page.evaluate((value) => {
      Object.defineProperty(document, "hidden", { value, configurable: true })
      Object.defineProperty(document, "visibilityState", { value: value ? "hidden" : "visible", configurable: true })
      document.dispatchEvent(new Event("visibilitychange"))
    }, hidden)

  try {
    await visibility(true)
    release.resolve()
    await served.promise
    await expect(button("Oak")).toHaveCount(0)
    await visibility(false)
    await expect(image).toHaveAttribute("src", pictures[2])
    const box = (await image.boundingBox())!
    await page.mouse.click(box.x + box.width * 0.4, box.y + (box.height * 155) / 256)
    await expect(
      panel.getByRole("region", { name: "Properties" }).getByRole("heading", { name: "Elm", exact: true }),
    ).toBeVisible()
  } finally {
    release.resolve()
    await visibility(false)
  }
})
