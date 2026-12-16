import { dismissSimulatorError, expectSimulatorError } from "../utils/ios-toast"
import { expect, test, type Page, type Request } from "@playwright/test"
import { IosReview } from "@opencode/schema/ios-review"
import { holdRoute, sessionHref } from "../utils/app"
import { mockReviewPhones, mockViewHierarchy } from "../utils/ios-review"
import { pinchTrackpad, webkitPinch } from "../utils/ios-viewport"
import { openSession } from "../utils/workspace"

const gates = [
  { label: "Gate 1", color: "#245780", frame: { x: 8, y: 22, width: 56, height: 30 } },
  { label: "Gate 2", color: "#25715a", frame: { x: 17, y: 78, width: 72, height: 32 } },
  { label: "Gate 3", color: "#ba5927", frame: { x: 28, y: 128, width: 64, height: 36 } },
  { label: "Platform B", color: "#774579", frame: { x: 4, y: 54, width: 91, height: 28 } },
]

function gateRow(index: number) {
  const { label, frame } = gates[index]

  return { identifier: "station.gate", label, role: "Button", path: [0], ...frame }
}

type Phone = "a" | "b"

type Rows = ReturnType<typeof gateRow>[]

type HierarchyFeed = { rows: Rows | undefined; revision: number; changed: PromiseWithResolvers<void> }

function station(index: number) {
  const hierarchy: HierarchyFeed = {
    rows: [gateRow(index)],
    revision: 0,
    changed: Promise.withResolvers<void>(),
  }

  return { index, changed: Promise.withResolvers<void>(), hierarchy }
}

async function openStation(
  page: Page,
  initialFrameAge = 0,
  screen = { width: 100, height: 200, pixelWidth: 100, pixelHeight: 200 },
  initialHierarchyAge?: number,
) {
  const initialTime = Date.now()
  await page.clock.install()
  const prompts: string[] = []
  const sessionID = "ses_station"

  const { editor } = await openSession(page, {
    name: "Station",
    sessions: [
      { id: sessionID, title: "Station" },
      { id: "ses_annex", title: "Annex" },
    ],
    seed: { panes: { [sessionID]: { review: true }, ses_annex: { review: true } } },
    onPrompt: ({ sessionID }) => prompts.push(sessionID),
  })

  await mockReviewPhones(page)

  const pictures = await page.evaluate(async (gates) => {
    const canvas = document.createElement("canvas")
    canvas.width = 100
    canvas.height = 200
    const ctx = canvas.getContext("2d")!

    const rendered = gates.map(({ label, color, frame }) => {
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

    return Promise.all(
      rendered.map(async (item, index) => {
        const jpeg = new Image()
        jpeg.src = item.jpeg
        await jpeg.decode()
        const { x, y, width, height } = gates[index].frame
        const crop = document.createElement("canvas")
        crop.width = width
        crop.height = height
        crop.getContext("2d")!.drawImage(jpeg, x, y, width, height, 0, 0, width, height)

        return { ...item, liveBadge: crop.toDataURL() }
      }),
    )
  }, gates)

  const devices = { a: station(0), b: station(3) }

  const snapshots: string[] = []
  const input: string[] = []
  const reads: string[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())
    const path = url.pathname

    if (request.method() === "GET" && /\/ios-simulator\/(live-frame|live-hierarchy|frame|snapshot)$/.test(path)) {
      reads.push(path)

      if (path.endsWith("/snapshot")) snapshots.push(device(request) + "/" + url.searchParams.get("detail"))
    }

    if (path === "/api/experimental/ios-simulator/inspection-frame") return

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
    const full = new URL(route.request().url()).searchParams.get("detail") === "full"

    return route.fulfill({
      json: {
        width: screen.width,
        height: screen.height,
        hierarchyKind: full ? "full" : "accessibility",
        image: pictures[index].png,
        elements: [{ ...gateRow(index), path: full ? [0, 1, 3] : [0] }],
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
        pixelWidth: screen.pixelWidth,
        pixelHeight: screen.pixelHeight,
        capturedAt: new Date(
          initialHierarchyAge !== undefined && state.index === 0
            ? initialTime
            : Date.now() - (state.index === 0 ? initialFrameAge : 0),
        ).toISOString(),
      },
    })
  })

  await page.route("**/ios-simulator/live-hierarchy?*", async (route) => {
    const id = device(route.request())
    const tree = devices[id].hierarchy
    const after = new URL(route.request().url()).searchParams.get("after")
    const cursor = () => id + "-tree-" + tree.revision

    if (after === cursor() && !stopped) await tree.changed.promise

    if (stopped) return route.abort()

    if (!tree.rows) return route.fulfill({ status: 503, json: { message: "Accessibility service unavailable" } })

    return route.fulfill({
      json:
        after === cursor()
          ? { kind: "idle", udid: id, cursor: cursor() }
          : {
              kind: "hierarchy",
              udid: id,
              cursor: cursor(),
              capturedAt: new Date(
                initialHierarchyAge !== undefined ? initialTime - initialHierarchyAge : Date.now(),
              ).toISOString(),
              width: screen.width,
              height: screen.height,
              hierarchyKind: "accessibility",
              elements: tree.rows,
            },
    })
  })

  function heartbeat(id: Phone) {
    const tree = devices[id].hierarchy
    tree.changed.resolve()
    tree.changed = Promise.withResolvers<void>()
  }

  function publishHierarchy(id: Phone, rows: Rows | undefined) {
    const tree = devices[id].hierarchy
    tree.rows = rows
    tree.revision++
    heartbeat(id)
  }

  function publishPixels(id: Phone, index: number) {
    const state = devices[id]
    state.index = index
    state.changed.resolve()
    state.changed = Promise.withResolvers<void>()
  }

  function publish(id: Phone, index: number) {
    publishHierarchy(id, [gateRow(index)])
    publishPixels(id, index)
  }

  function stop() {
    stopped = true

    for (const phone of Object.values(devices)) {
      phone.changed.resolve()
      phone.hierarchy.changed.resolve()
    }
  }

  const panel = page.getByRole("region", { name: "Simulator workspace" })

  return {
    editor,
    sessionID,
    prompts,
    input,
    snapshots,
    reads,
    pictures,
    publish,
    publishHierarchy,
    publishPixels,
    heartbeat,
    stop,
    panel,
    watch: panel.getByRole("button", { name: "Watch live simulator", exact: true }),
    capture: panel.getByRole("button", { name: "Capture to inspect", exact: true }),
    tree: panel.getByRole("region", { name: "View hierarchy" }),
    properties: panel.getByRole("region", { name: "Properties", exact: true }),
    photo: panel.getByRole("img", { name: "Simulator screenshot" }),
  }
}

for (const age of [2847, 30]) {
  test(`Live with an initial hierarchy ${age}ms older withholds actions on displaced pixels`, async ({ page }) => {
    const simulator = await openStation(page, 0, undefined, age)
    const row = { ...gateRow(0), x: 23, y: 32 }

    const moved = await page.evaluate(
      async ({ badge, x, y }) => {
        const image = new Image()
        image.src = badge
        await image.decode()
        const canvas = document.createElement("canvas")
        canvas.width = 100
        canvas.height = 200
        const ctx = canvas.getContext("2d")!
        ctx.fillStyle = "#e4edf0"
        ctx.fillRect(0, 0, 100, 200)
        ctx.drawImage(image, x, y)

        return canvas.toDataURL("image/jpeg")
      },
      { badge: simulator.pictures[0].badge, x: row.x, y: row.y },
    )

    if (age === 30) simulator.pictures[0].jpeg = moved

    const hit = simulator.panel.locator(".sim-hit")
    const click = simulator.properties.getByRole("button", { name: "Click selected element" })
    const comment = simulator.properties.getByRole("button", { name: "Add review comment" })

    const fresh = await holdRoute(page, /\/ios-simulator\/live-hierarchy\?[^#]*\bfresh=true\b/, { method: "GET" })

    try {
      await page.getByRole("button", { name: /^iOS Simulator/ }).click()
      await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].png)
      await simulator.watch.click()
      await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)
      expect(fresh.requests).toHaveLength(0)
      await simulator.tree.getByRole("treeitem", { name: /Gate 1/ }).click()
      await expect(simulator.properties.getByRole("heading", { name: "Gate 1" })).toBeVisible()

      if (age !== 30) {
        simulator.pictures[1].jpeg = moved
        simulator.publishPixels("a", 1)
      }

      await expect(simulator.photo).toHaveAttribute("src", moved)

      const firstBlue = await simulator.photo.evaluate(async (img: HTMLImageElement) => {
        await img.decode()
        const canvas = document.createElement("canvas")
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        const ctx = canvas.getContext("2d")!
        ctx.drawImage(img, 0, 0)
        const pixels = ctx.getImageData(0, 37, canvas.width, 1).data

        return Array.from({ length: canvas.width }, (_, x) => x).find((x) => pixels[x * 4] < 90)
      })

      expect(firstBlue).toBe(row.x)
      await expect(click.or(comment).and(page.locator(":enabled"))).toHaveCount(0)
      await expect(hit).toHaveCount(0)
      await expect.poll(() => fresh.requests.length).toBe(1)
      const query = new URL(fresh.requests[0].url()).searchParams
      expect(query.get("udid")).toBe("a")
      expect(query.has("after")).toBe(false)
      const pending = await holdRoute(page, "**/ios-simulator/live-hierarchy?*")
      simulator.publishHierarchy("a", [row])
      fresh.release()

      try {
        await pending.arrived
        simulator.publishHierarchy("a", [row])
      } finally {
        pending.release()
      }

      await expect(click).toBeEnabled()
      await expect(comment).toBeEnabled()
      await expect(hit.and(simulator.panel.getByRole("button", { name: "Gate 1", exact: true }))).toBeVisible()
      expect(fresh.requests).toHaveLength(1)
      expect(simulator.input).toEqual([])
      expect(simulator.prompts).toEqual([])
    } finally {
      fresh.release()
      simulator.stop()
    }
  })
}

test("replacement at the same index gets one new confirmation", async ({ page }) => {
  const sim = await openStation(page, 0, undefined, 2847)
  const fresh = await holdRoute(page, /live-hierarchy\?[^#]*\bfresh=true\b/)

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await expect(sim.photo).toHaveAttribute("src", sim.pictures[0].png)
    await sim.watch.click()
    await expect(sim.photo).toHaveAttribute("src", sim.pictures[0].jpeg)
    const a = sim.tree.getByRole("treeitem", { name: /Gate 1/ })
    await a.click()
    await expect.poll(() => fresh.requests.length).toBe(1)
    await a.click()
    expect(fresh.requests).toHaveLength(1)
    sim.publishPixels("a", 1)
    await expect(sim.photo).toHaveAttribute("src", sim.pictures[1].jpeg)
    sim.publishHierarchy("a", [gateRow(1)])
    fresh.release()
    const b = sim.tree.getByRole("treeitem", { name: /Gate 2/ })
    await b.click()
    await expect(sim.properties.getByRole("heading", { name: "Gate 2" })).toBeVisible()
    await expect.poll(() => fresh.requests.length).toBe(2)
  } finally {
    fresh.release()
    sim.stop()
  }
})

test("Live selects a carousel item that moves during a press", async ({ page }) => {
  const sim = await openStation(page)
  const target = sim.panel.getByRole("button", { name: "Gate 1", exact: true })

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await sim.watch.click()
    await expect(sim.photo).toHaveAttribute("src", sim.pictures[0].jpeg)
    await target.hover()
    const before = await target.boundingBox()

    if (!before) throw new Error("Missing carousel item")
    await page.mouse.down()

    try {
      sim.publishHierarchy("a", [{ ...gateRow(0), x: 12 }])
      await expect.poll(async () => (await target.boundingBox())?.x).toBeGreaterThan(before.x)
    } finally {
      await page.mouse.up()
    }

    await expect(sim.properties.getByRole("heading", { name: "Gate 1" })).toBeVisible()
    expect(sim.input).toEqual([])
  } finally {
    sim.stop()
  }
})

test("Live can reselect a recycled carousel slot even if its content changes on every press", async ({ page }) => {
  const sim = await openStation(page)
  const slot = gateRow(0)
  const heading = (name: string) => sim.properties.getByRole("heading", { name, exact: true })

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await sim.watch.click()
    await expect(sim.photo).toHaveAttribute("src", sim.pictures[0].jpeg)
    const viewport = sim.panel.getByRole("region", { name: "Simulator image viewport" })
    await viewport.getByRole("button", { name: slot.label, exact: true }).click()
    await expect(heading(slot.label)).toBeVisible()
    sim.publishHierarchy("a", [{ ...slot, label: "Slide B" }])
    await expect(heading(slot.label)).toHaveCount(0)

    for (const [from, to] of [
      ["Slide B", "Slide C"],
      ["Slide C", "Slide D"],
    ]) {
      await viewport.getByRole("button", { name: from, exact: true }).hover()
      await page.mouse.down()

      try {
        sim.publishHierarchy("a", [{ ...slot, label: to }])
        await expect(viewport.getByRole("button", { name: to, exact: true })).toBeVisible()
      } finally {
        await page.mouse.up()
      }

      await expect(heading(to)).toBeVisible()
    }

    expect(sim.input).toEqual([])
  } finally {
    sim.stop()
  }
})

for (const cancel of [false, true]) {
  test(`Live ${cancel ? "cancels" : "keeps"} a moving carousel selection before hierarchy confirmation`, async ({
    page,
  }) => {
    const sim = await openStation(page)
    const row = { ...gateRow(1), path: [1], identifier: "second" }
    sim.publishHierarchy("a", [gateRow(0), row])

    try {
      await page.getByRole("button", { name: /^iOS Simulator/ }).click()
      await sim.watch.click()
      await expect(sim.photo).toHaveAttribute("src", sim.pictures[0].jpeg)
      await sim.panel.getByRole("button", { name: "Gate 1", exact: true }).click()
      const comment = sim.properties.getByRole("button", { name: "Add review comment" })
      await expect(comment).toBeEnabled()
      sim.publishPixels("a", 1)
      await expect(sim.photo).toHaveAttribute("src", sim.pictures[1].jpeg)
      await expect(sim.panel.locator(".sim-hit")).toHaveCount(0)
      const box = await sim.photo.boundingBox()

      if (!box) throw new Error("Missing carousel")

      const moved = await sim.photo.evaluate((image: HTMLImageElement) => {
        const canvas = document.createElement("canvas")
        canvas.width = 100
        canvas.height = 200
        canvas.getContext("2d")!.drawImage(image, 8, 0)

        return canvas.toDataURL("image/jpeg")
      })

      const fresh = await holdRoute(page, /\/ios-simulator\/live-hierarchy\?[^#]*\bfresh=true\b/)

      try {
        await page.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.47)
        await fresh.arrived
        const outline = sim.panel.locator("[data-inspect-preview]")
        await expect(outline).toBeVisible()
        await expect(sim.properties.getByRole("heading", { name: "Gate 2" })).toBeVisible()
        await expect(comment).toBeDisabled()
        sim.pictures[2].jpeg = moved
        sim.publishPixels("a", 2)
        await expect(sim.photo).toHaveAttribute("src", moved)
        await expect
          .poll(async () => {
            const rect = await outline.boundingBox()

            return rect && Math.round(((rect.x - box.x) * 100) / box.width)
          })
          .toBe(row.x + 8)
        await expect(comment).toBeDisabled()

        if (cancel) {
          await page.mouse.click(box.x + box.width * 0.94, box.y + box.height * 0.47)
          await expect(outline).toHaveCount(0)
        }

        // A different item now occupies the original tap point.
        sim.publishHierarchy("a", [
          gateRow(0),
          { ...row, x: row.x + 8 },
          { ...gateRow(2), identifier: "third", path: [2], x: row.x, y: row.y, width: 8 },
        ])
      } finally {
        fresh.release()
      }

      await expect(sim.panel.locator("[data-inspect-preview]")).toHaveCount(0)
      await expect(sim.tree.getByRole("treeitem", { name: /^Gate 3/ })).toHaveAttribute("aria-selected", "false")
      await expect(sim.tree.getByRole("treeitem", { name: /^Gate 2/ })).toHaveAttribute(
        "aria-selected",
        String(!cancel),
      )
      expect(fresh.requests).toHaveLength(1)
      expect(sim.input).toEqual([])
    } finally {
      sim.stop()
    }
  })
}

for (const cancel of [false, true]) {
  test(`Live ${cancel ? "clears a repeated tap" : "selects a new item"} while the previous selection is tracking motion`, async ({
    page,
  }) => {
    const sim = await openStation(page)

    try {
      await page.getByRole("button", { name: /^iOS Simulator/ }).click()
      await sim.watch.click()
      await expect(sim.photo).toHaveAttribute("src", sim.pictures[0].jpeg)
      await sim.panel.getByRole("button", { name: "Gate 1", exact: true }).click()
      await expect(sim.properties.getByRole("button", { name: "Add review comment" })).toBeEnabled()
      sim.publishPixels("a", 1)
      await expect(sim.photo).toHaveAttribute("src", sim.pictures[1].jpeg)
      await expect(sim.panel.locator(".sim-hit")).toHaveCount(0)
      const box = await sim.photo.boundingBox()

      if (!box) throw new Error("Missing live screen")
      const fresh = await holdRoute(page, /\/ios-simulator\/live-hierarchy\?[^#]*\bfresh=true\b/)

      try {
        await page.mouse.click(box.x + box.width / 2, box.y + box.height * 0.47)
        await expect.poll(() => fresh.requests.length).toBe(1)

        if (cancel) {
          await page.mouse.click(box.x + box.width / 2, box.y + box.height * 0.47)
          await expect(sim.tree.getByRole("treeitem", { selected: true })).toHaveCount(0)
        }

        sim.publishHierarchy("a", [gateRow(1)])
      } finally {
        fresh.release()
      }

      const gate = sim.tree.getByRole("treeitem", { name: /^Gate 2\b/ })
      await expect(gate).toBeVisible()
      await expect(gate).toHaveAttribute("aria-selected", String(!cancel))

      if (cancel) {
        await expect(sim.tree.getByRole("treeitem", { selected: true })).toHaveCount(0)
        await expect(sim.properties.getByRole("heading", { name: /^Gate [12]$/ })).toHaveCount(0)
      } else await expect(sim.properties.getByRole("heading", { name: "Gate 2" })).toBeVisible()

      expect(fresh.requests).toHaveLength(1)
      expect(sim.input).toEqual([])
    } finally {
      sim.stop()
    }
  })
}

test("Live follows a fractionally scaled text label across independent video and accessibility updates", async ({
  page,
}) => {
  const screen = { width: 393, height: 852, pixelWidth: 472, pixelHeight: 1022 }
  const simulator = await openStation(page, 0, screen)

  const rows = [
    [80, 280],
    [83, 282],
    [87, 285],
    [91, 288],
    [94, 290],
    [98, 292],
    [101, 294],
  ].map(([x, y]) => ({
    ...gateRow(0),
    label: "A4  #  72",
    identifier: "qa-anchor",
    role: "XCUIElementTypeStaticText",
    width: 105,
    height: 44,
    x,
    y,
  }))

  const images = await page.evaluate(
    ({ rows, screen }) => {
      const canvas = document.createElement("canvas")
      canvas.width = screen.pixelWidth
      canvas.height = screen.pixelHeight
      const ctx = canvas.getContext("2d")!
      ctx.scale(screen.pixelWidth / screen.width, screen.pixelHeight / screen.height)

      return rows.map((row) => {
        ctx.fillStyle = "white"
        ctx.fillRect(0, 0, screen.width, screen.height)
        ctx.fillStyle = "#089924"
        ctx.fillRect(row.x, row.y, row.width, row.height)
        ctx.fillStyle = "white"
        ctx.font = "17px Helvetica"
        ctx.textAlign = "center"
        ctx.textBaseline = "middle"
        ctx.fillText(row.label, row.x + row.width / 2, row.y + row.height / 2)

        return canvas.toDataURL("image/jpeg", 0.7)
      })
    },
    { rows, screen },
  )

  const tracked = simulator.panel.locator("[data-sim-tracked]")
  const hit = simulator.panel.locator(".sim-hit")

  function show(index: number) {
    const slot = index % 2
    simulator.pictures[slot].jpeg = images[index]
    simulator.publishPixels("a", slot)
  }

  try {
    show(0)
    simulator.publishHierarchy("a", [rows[0]])
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].png)
    await simulator.watch.click()
    await expect(simulator.photo).toHaveAttribute("src", images[0])
    await hit.and(simulator.panel.getByRole("button", { name: rows[0].label })).click()

    for (let i = 1; i < rows.length; i++) {
      show(i)
      await expect(simulator.photo).toHaveAttribute("src", images[i])
      await expect(tracked).toBeVisible()

      const box = await tracked.boundingBox(),
        picture = await simulator.photo.boundingBox()

      if (!box || !picture) throw new Error("Missing tracked label")
      expect(Math.abs(((box.x - picture.x) * screen.width) / picture.width - rows[i].x)).toBeLessThanOrEqual(2)
      expect(Math.abs(((box.y - picture.y) * screen.height) / picture.height - rows[i].y)).toBeLessThanOrEqual(2)
      await expect(hit).toHaveCount(0)

      if (i % 2 === 0) simulator.publishHierarchy("a", [rows[i - 1]])
    }

    expect(simulator.input).toEqual([])
    expect(simulator.prompts).toEqual([])
  } finally {
    simulator.stop()
  }
})

for (const scenario of [
  "duplicate target",
  "disappeared target",
  "changed bounds",
  "sidebar selection",
  "return during motion",
] as const) {
  test(`Live follows selected pixels and verifies measured actions after ${scenario}`, async ({ page }) => {
    const simulator = await openStation(page, scenario === "disappeared target" ? 12_000 : 0)

    const second = { ...gateRow(2), identifier: "station.second", path: [2] }

    if (scenario === "sidebar selection") simulator.publishHierarchy("a", [gateRow(0), second])

    const frames = await page.evaluate(async (badge) => {
      const image = new Image()
      image.src = badge
      await image.decode()
      const canvas = document.createElement("canvas")
      canvas.width = 100
      canvas.height = 200
      const ctx = canvas.getContext("2d")!

      return [
        [[14, 30]],
        [
          [14, 15],
          [14, 45],
        ],
        [],
        [[20, 36]],
      ].map((positions) => {
        ctx.fillStyle = "#e4edf0"
        ctx.fillRect(0, 0, canvas.width, canvas.height)

        for (const [x, y] of positions) ctx.drawImage(image, x, y)

        return canvas.toDataURL("image/jpeg")
      })
    }, simulator.pictures[0].badge)

    const hit = simulator.panel.locator(".sim-hit")
    const tracked = simulator.panel.locator("[data-sim-tracked]")
    const review = simulator.properties.getByRole("button", { name: "Add review comment" })
    const click = simulator.properties.getByRole("button", { name: "Click selected element" })

    try {
      await page.getByRole("button", { name: /^iOS Simulator/ }).click()
      await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].png)
      await simulator.watch.click()
      await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)

      if (scenario === "disappeared target") {
        const arrived = page.waitForResponse(
          async (response) =>
            response.url().includes("/ios-simulator/live-hierarchy?") && (await response.json()).cursor === "a-tree-1",
        )

        simulator.publishHierarchy("a", [gateRow(0)])
        await arrived
      }

      await hit.and(simulator.panel.getByRole("button", { name: "Gate 1", exact: true })).click()
      await expect(review).toBeEnabled()

      const beforeMove =
        scenario === "changed bounds" ? await holdRoute(page, "**/ios-simulator/live-hierarchy?*") : undefined

      if (beforeMove) {
        simulator.heartbeat("a")
        await beforeMove.arrived
      }

      simulator.pictures[1].jpeg = frames[0]
      simulator.publishPixels("a", 1)
      await expect(simulator.photo).toHaveAttribute("src", frames[0])
      await expect(tracked).toBeVisible()
      await expect
        .poll(async () => {
          const box = await tracked.boundingBox()
          const screen = await simulator.photo.boundingBox()

          if (!box || !screen) return

          return Math.max(
            Math.abs(((box.x - screen.x) * 100) / screen.width - 14),
            Math.abs(((box.y - screen.y) * 200) / screen.height - 30),
          )
        })
        .toBeLessThanOrEqual(2)
      await expect(hit).toHaveCount(0)
      await expect(review.and(page.locator(":enabled"))).toHaveCount(0)
      await expect(click.and(page.locator(":enabled"))).toHaveCount(0)
      await expect(tracked).toHaveAttribute("aria-hidden", "true")
      await expect(tracked).toHaveCSS("pointer-events", "none")
      const outline = await tracked.boundingBox()

      if (!outline) throw new Error("Missing projected outline")
      await page.mouse.click(outline.x + outline.width / 2, outline.y + outline.height / 2, { button: "right" })
      await expect(page.getByRole("dialog", { name: "Review comment" })).toHaveCount(0)

      if (scenario === "sidebar selection") {
        const proof = await holdRoute(page, /\/ios-simulator\/live-hierarchy\?[^#]*\bfresh=true\b/)
        await simulator.tree.getByRole("treeitem", { name: /Gate 3/ }).click()
        await expect.poll(() => proof.requests.length).toBe(1)
        await expect(hit).toHaveCount(0)
        await expect(review.and(page.locator(":enabled"))).toHaveCount(0)
        await expect(click.and(page.locator(":enabled"))).toHaveCount(0)
        const pending = await holdRoute(page, "**/ios-simulator/live-hierarchy?*")
        simulator.publishHierarchy("a", [{ ...gateRow(0), x: 14, y: 30 }, second])
        proof.release()

        try {
          await pending.arrived
          simulator.publishHierarchy("a", [{ ...gateRow(0), x: 14, y: 30 }, second])
        } finally {
          pending.release()
        }

        await expect(hit.and(simulator.panel.getByRole("button", { name: "Gate 3", exact: true }))).toBeVisible()
        await expect(review).toBeEnabled()

        return
      }

      if (scenario === "changed bounds") {
        const pending = await holdRoute(page, "**/ios-simulator/live-hierarchy?*")
        simulator.publishHierarchy("a", [gateRow(0)])
        beforeMove?.release()

        try {
          expect(new URL((await pending.arrived).url()).searchParams.get("after")).toBe("a-tree-1")
          await expect(tracked).toBeVisible()
          await expect(hit).toHaveCount(0)
          simulator.publishHierarchy("a", [{ ...gateRow(0), x: 18, y: 30 }])
        } finally {
          pending.release()
        }

        await expect(tracked).toHaveCount(0)
        await expect(review).toBeEnabled()
        const target = hit.and(simulator.panel.getByRole("button", { name: "Gate 1", exact: true }))
        await expect(target).toBeVisible()
        const measured = await target.boundingBox()
        const screen = await simulator.photo.boundingBox()

        if (!measured || !screen) throw new Error("Missing measured gate")
        expect(((measured.x - screen.x) * 100) / screen.width).toBeCloseTo(18, 0)

        return
      }

      simulator.pictures[2].jpeg = frames[scenario === "duplicate target" ? 1 : 2]
      simulator.publishPixels("a", 2)
      await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[2].jpeg)
      await expect(tracked).toHaveCount(0)
      await expect(hit).toHaveCount(0)

      if (scenario === "return during motion") {
        const row = { ...gateRow(0), x: 14, y: 30 }
        const pending = await holdRoute(page, "**/ios-simulator/live-hierarchy?*")
        simulator.publishHierarchy("a", [row])

        try {
          await pending.arrived
          simulator.pictures[1].jpeg = frames[3]
          simulator.publishPixels("a", 1)
          await expect(simulator.photo).toHaveAttribute("src", frames[3])
          simulator.publishHierarchy("a", [row])
        } finally {
          pending.release()
        }

        await expect(tracked).toBeVisible()
        const marker = await tracked.boundingBox()
        const screen = await simulator.photo.boundingBox()

        if (!marker || !screen) throw new Error("Missing recovered outline")
        expect(Math.abs(((marker.x - screen.x) * 100) / screen.width - 20)).toBeLessThanOrEqual(2)
        expect(Math.abs(((marker.y - screen.y) * 200) / screen.height - 36)).toBeLessThanOrEqual(2)
        await expect(hit).toHaveCount(0)
        await expect(click.and(page.locator(":enabled"))).toHaveCount(0)
        await expect(review.and(page.locator(":enabled"))).toHaveCount(0)
        expect(simulator.input).toEqual([])

        return
      }

      if (scenario === "duplicate target") {
        simulator.publishPixels("a", 0)
        await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)
        const cursor = "a-tree-0"

        await page.route(
          "**/ios-simulator/live-hierarchy?*",
          (route) => {
            expect(new URL(route.request().url()).searchParams.get("after")).toBe(cursor)

            return route.fulfill({ json: { kind: "idle", udid: "a", cursor } })
          },
          { times: 1 },
        )

        const idle = page.waitForResponse(
          async (r) => r.url().includes("/live-hierarchy?") && (await r.json()).kind === "idle",
        )

        simulator.heartbeat("a")
        await idle
        await expect(hit.and(simulator.panel.getByRole("button", { name: "Gate 1", exact: true }))).toBeVisible()
        await expect(review).toBeEnabled()

        return
      }

      simulator.pictures[1].jpeg = frames[0]
      simulator.publishPixels("a", 1)
      await expect(simulator.photo).toHaveAttribute("src", frames[0])
      const measuredRows = [{ ...gateRow(0), label: "Measured gate", x: 14, y: 30 }]
      const stable = await holdRoute(page, "**/ios-simulator/live-hierarchy?*")
      simulator.publishHierarchy("a", measuredRows)

      try {
        await stable.arrived
        simulator.publishHierarchy("a", measuredRows)
      } finally {
        stable.release()
      }

      await hit.and(simulator.panel.getByRole("button", { name: "Measured gate", exact: true })).click()
      await expect(simulator.properties.getByRole("heading", { name: "Measured gate", exact: true })).toBeVisible()
      await expect(review).toBeEnabled()
      expect(simulator.input).toEqual([])
      expect(simulator.prompts).toEqual([])
    } finally {
      simulator.stop()
    }
  })
}

test("a flat Live target loses its measured actions when pixels change and recovers on confirmed idle", async ({
  page,
}) => {
  const simulator = await openStation(page)

  const [flat, distantChange] = await page.evaluate(() => {
    const c = document.createElement("canvas")
    c.width = 100
    c.height = 200
    const ctx = c.getContext("2d")!
    ctx.fillStyle = "#e4edf0"
    ctx.fillRect(0, 0, 100, 200)
    ctx.fillStyle = "#245780"
    ctx.fillRect(0, 10, 80, 54)

    const original = c.toDataURL("image/jpeg")
    ctx.fillStyle = "#c64060"
    ctx.fillRect(60, 170, 20, 15)

    return [original, c.toDataURL("image/jpeg")] as const
  })

  simulator.pictures[0].jpeg = flat
  simulator.pictures[2].jpeg = distantChange

  const hit = simulator.panel
    .locator(".sim-hit")
    .and(simulator.panel.getByRole("button", { name: "Gate 1", exact: true }))

  const review = simulator.properties.getByRole("button", { name: "Add review comment" })

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].png)
    await simulator.watch.click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)
    await hit.click()
    await expect(review).toBeEnabled()
    simulator.publishPixels("a", 2)
    await expect(simulator.photo).toHaveAttribute("src", distantChange)
    await expect(hit).toBeVisible()
    await expect(review).toBeEnabled()
    simulator.publishPixels("a", 1)
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[1].jpeg)
    await expect(hit).toHaveCount(0)
    await expect(review.and(page.locator(":enabled"))).toHaveCount(0)
    await expect(simulator.panel.locator("[data-sim-tracked]")).toHaveCount(0)
    simulator.publishPixels("a", 0)
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)
    await page.route(
      "**/ios-simulator/live-hierarchy?*",
      (route) => route.fulfill({ json: { kind: "idle", udid: "a", cursor: "a-tree-0" } }),
      { times: 1 },
    )
    simulator.heartbeat("a")
    await expect(hit).toBeVisible()
    await expect(review).toBeEnabled()
    expect(simulator.input).toEqual([])
  } finally {
    simulator.stop()
  }
})

test("trackpad pinch zooms Capture and Live without zooming the dashboard", async ({ page }) => {
  const simulator = await openStation(page)
  const reset = simulator.panel.getByRole("button", { name: "Reset image zoom" })

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()

    for (const mode of ["Capture", "Live"] as const) {
      if (mode === "Live") await simulator.watch.click()
      await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0][mode === "Live" ? "jpeg" : "png"])
      await expect(reset).toHaveText("100%")
      const fit = await simulator.photo.boundingBox()

      if (!fit) throw new Error("Missing simulator image")
      const point = { x: Math.round(fit.x + fit.width * 0.6), y: Math.round(fit.y + fit.height * 0.45) }

      expect(await pinchTrackpad(page, point, 1.65)).toBe(true)
      const percent = parseInt(await reset.innerText())
      expect(percent).toBeGreaterThan(150)
      expect(percent).toBeLessThan(180)
      expect(await page.evaluate(() => window.visualViewport?.scale)).toBe(1)
      await expect.poll(async () => (await simulator.photo.boundingBox())?.width ?? 0).toBeGreaterThan(fit.width * 1.5)

      if (mode === "Live") {
        simulator.publish("a", 1)
        await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[1].jpeg)
        await expect(reset).toHaveText(percent + "%")
      }

      expect(await pinchTrackpad(page, point, 0.8)).toBe(true)
      const smaller = parseInt(await reset.innerText())
      expect(smaller).toBeGreaterThan(100)
      expect(smaller).toBeLessThan(percent)
      expect(await page.evaluate(() => window.visualViewport?.scale)).toBe(1)
      await reset.click()
      expect(await webkitPinch(page, point, [1.12, 1.27, 1.4])).toEqual([true, true, true, true, true])
      await expect(reset).toHaveText("140%")
      await simulator.panel.getByRole("button", { name: "Zoom in", exact: true }).click()
      await expect(reset).toHaveText("190%")
      await simulator.panel.getByRole("button", { name: "Zoom out", exact: true }).click()
      await expect(reset).toHaveText("140%")
      await webkitPinch(page, point, [4])
      await expect(reset).toHaveText("400%")
      await expect(simulator.panel.getByRole("button", { name: "Zoom in", exact: true })).toBeDisabled()
      await webkitPinch(page, point, [0.2])
      await expect(reset).toHaveText("100%")
      await expect(simulator.panel.getByRole("button", { name: "Zoom out", exact: true })).toBeDisabled()
    }

    expect(simulator.snapshots).toEqual(["a/full"])

    // Live and Interact share the manual camera for this device.
    const plus = simulator.panel.getByRole("button", { name: "Zoom in", exact: true })
    const pan = simulator.panel.getByRole("button", { name: "Pan", exact: true })
    await plus.click()
    await plus.click()
    await expect(reset).toHaveText("200%")
    await pan.click()
    await expect(pan).toHaveAttribute("aria-pressed", "true")
    const interact = simulator.panel.getByRole("button", { name: "Interact", exact: true })
    await interact.click()
    await expect(interact).toHaveAttribute("aria-pressed", "true")
    await expect(reset).toHaveText("200%")
    await expect(pan).toHaveAttribute("aria-pressed", "true")
    await plus.click()
    await expect(reset).toHaveText("250%")
    await simulator.panel.getByRole("button", { name: "Inspect", exact: true }).click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[1].jpeg)
    await expect(reset).toHaveText("250%")
    await expect(pan).toHaveAttribute("aria-pressed", "true")

    expect([["a/full"], ["a/full", "a/quick"]]).toContainEqual(simulator.snapshots)
    expect(simulator.input).toEqual([])
  } finally {
    simulator.stop()
  }
})

test("the toolbar Refresh replaces a held Live hierarchy while the simulator video advances", async ({ page }) => {
  const simulator = await openStation(page)
  const pending = await holdRoute(page, /\/ios-simulator\/live-hierarchy\?[^#]*\bafter=a-tree-0\b/)
  const tree = simulator.tree
  const refresh = simulator.panel.getByRole("button", { name: "Refresh", exact: true })
  const cancelled: Request[] = []
  page.on("requestfailed", (request) => cancelled.push(request))

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].png)
    await simulator.watch.click()
    const previous = await pending.arrived
    await expect(tree.getByRole("treeitem", { name: /Gate 1/ })).toBeVisible()
    simulator.publish("a", 1)
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[1].jpeg)
    await expect(tree.getByRole("treeitem", { name: /Gate 1/ })).toBeVisible()

    await refresh.click()
    await expect(tree.getByRole("treeitem", { name: /Gate 2/ })).toBeVisible()
    await expect(tree.getByRole("treeitem", { name: /Gate 1/ })).toHaveCount(0)
    await expect(simulator.panel.getByRole("button", { name: "Gate 2", exact: true })).toBeVisible()
    await expect(simulator.capture).toHaveAttribute("aria-pressed", "true")
    await expect.poll(() => cancelled.includes(previous)).toBe(true)
    expect(simulator.input).toEqual([])
  } finally {
    pending.release()
    simulator.stop()
  }
})

test("Refresh elements replaces a stalled Live hierarchy and recovers from a failed read without guest input", async ({
  page,
}) => {
  const simulator = await openStation(page)
  const endpoint = "**/ios-simulator/live-hierarchy?*"
  const first = Promise.withResolvers<Request>()
  const release = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  await page.route(
    endpoint,
    async (route) => {
      first.resolve(route.request())
      await release.promise

      try {
        await route.fulfill({
          json: {
            kind: "hierarchy",
            udid: "a",
            cursor: "obsolete",
            capturedAt: new Date().toISOString(),
            width: 100,
            height: 200,
            hierarchyKind: "accessibility",
            elements: [gateRow(0)],
          },
        })
      } finally {
        finished.resolve()
      }
    },
    { times: 1 },
  )

  const refresh = simulator.panel.getByRole("button", { name: "Refresh elements", exact: true })

  const hit = (name: string) =>
    simulator.panel.locator(".sim-hit").and(simulator.panel.getByRole("button", { name, exact: true }))

  const expectRead = (request: Request, after: string | null, fresh: string | null) => {
    const url = new URL(request.url())
    expect(request.method()).toBe("GET")
    expect(url.pathname).toBe("/api/experimental/ios-simulator/live-hierarchy")
    expect(url.searchParams.get("udid")).toBe("a")
    expect(url.searchParams.get("after")).toBe(after)
    expect(url.searchParams.get("fresh")).toBe(fresh)
  }

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].png)
    await expect(simulator.panel.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled()
    await expect(refresh).toHaveCount(0)
    await simulator.watch.click()
    const original = await first.promise
    expectRead(original, null, null)
    await expect(refresh).toHaveText("Refresh elements")
    await expect(simulator.panel.getByRole("button", { name: "Refresh", exact: true })).toBeVisible()
    await expect(refresh).toBeEnabled()
    simulator.publish("a", 1)
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[1].jpeg)
    const replacement = await holdRoute(page, endpoint)

    try {
      const cancelled = page.waitForEvent("requestfailed", (request) => request === original)
      await refresh.click()
      expectRead(await replacement.arrived, null, "true")
      await cancelled
      await expect(refresh).toBeEnabled()
      await expect(hit("Gate 1")).toHaveCount(0)
    } finally {
      replacement.release()
    }

    await expect(simulator.tree.getByRole("treeitem", { name: /Gate 2/ })).toBeVisible()
    await expect(hit("Gate 2")).toBeVisible()
    await expect.poll(() => replacement.requests.length).toBeGreaterThan(1)
    expectRead(replacement.requests[1], "a-tree-1", null)
    release.resolve()
    await finished.promise
    await hit("Gate 2").click()
    await expect(simulator.properties.getByRole("heading", { name: "Gate 2", exact: true })).toBeVisible()
    await expect(simulator.tree.getByRole("treeitem", { name: /Gate 1/ })).toHaveCount(0)
    simulator.publishHierarchy("a", undefined)
    await expect(simulator.tree.getByRole("status")).toHaveText("Reconnecting. Showing the last measured hierarchy.")
    await expect(hit("Gate 2")).toHaveCount(0)
    const retry = await holdRoute(page, endpoint)

    try {
      await refresh.click()
      expectRead(await retry.arrived, null, "true")
      simulator.publish("a", 2)
    } finally {
      retry.release()
    }

    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[2].jpeg)
    await expect(hit("Gate 3")).toBeVisible()
    await expect(simulator.panel.getByRole("button", { name: "Inspect", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    await expect(simulator.capture).toHaveAttribute("aria-pressed", "true")
    expect(simulator.snapshots).toEqual(["a/full"])
    expect(simulator.input).toEqual([])
    expect(simulator.prompts).toEqual([])
  } finally {
    release.resolve()
    simulator.stop()
  }
})

for (const geometry of ["unchanged", "changed"] as const) {
  test(`Capture after a Live scroll keeps its selection when UIKit confirms ${geometry} geometry`, async ({ page }) => {
    const simulator = await openStation(page)
    const { scene, bundleId, frontId } = await mockViewHierarchy(page, simulator.sessionID)
    const screen = { width: 100, height: 200 }
    const app = { path: [], role: "Application", label: "Station", identifier: "", x: 0, y: 0, ...screen }
    let capture = 0
    await page.route("**/ios-simulator/snapshot?*", (route) =>
      route.fulfill({
        json: {
          ...screen,
          hierarchyKind: "full",
          image: simulator.pictures[capture].png,
          elements: [{ ...app, attributes: { bundleIdentifier: bundleId } }, gateRow(capture)],
        },
      }),
    )
    await page.route("**/ios-simulator/inspection-frame", (route) => route.fulfill({ json: { kind: "unavailable" } }))
    await page.route("**/ios-simulator/action", (route) => route.fulfill({ json: { ok: true } }))
    const pending = Promise.withResolvers<Request>()
    const release = Promise.withResolvers<void>()
    await page.route("**/ios-simulator/view-scene", async (route) => {
      const index = capture

      if (index === 1) {
        pending.resolve(route.request())
        await release.promise
      }

      return route.fulfill({
        json: {
          ...scene,
          screen,
          nodes: scene.nodes.map((node) => ({
            ...node,
            ...(node.instanceId === frontId && { label: "Native " + gates[index].label }),
            texture: { kind: "unavailable", reason: "Not requested" },
          })),
        },
      })
    })

    const hit = (name: string) => simulator.panel.getByRole("button", { name, exact: true })
    const selected = simulator.properties.getByRole("heading", { name: "Gate 2", exact: true })

    try {
      await page.getByRole("button", { name: /^iOS Simulator/ }).click()
      await expect(hit("Native Gate 1")).toBeVisible()
      await simulator.watch.click()
      await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)
      await expect(simulator.tree.getByRole("treeitem", { name: /Gate 1/ })).toBeVisible()
      const swipe = page.waitForResponse("**/ios-simulator/action")
      await simulator.panel.locator(".sim-center").press("ArrowDown")
      expect((await swipe).request().postDataJSON().action.type).toBe("swipe")

      capture = 1
      await simulator.capture.click()
      expect((await pending.promise).postDataJSON()).toMatchObject({ bundleId, includeTextures: false })
      await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[1].png)
      await simulator.photo.evaluate((image: HTMLImageElement) => image.decode())
      await expect(simulator.tree.getByRole("treeitem", { name: /^Gate 2\b/ })).toBeVisible()
      await expect(hit("Gate 1")).toHaveCount(0)
      await expect(hit("Native Gate 1")).toHaveCount(0)
      await hit("Gate 2").click()
      await expect(selected).toBeVisible()

      if (geometry === "changed") capture = 2
      const endpoint = /\/ios-simulator\/snapshot\?[^#]*\bdetail=full\b/
      const confirmation = await holdRoute(page, endpoint)
      const remeasured = page.waitForResponse(endpoint)

      try {
        release.resolve()
        await confirmation.arrived
        await expect(hit("Native Gate 2")).toHaveCount(0)
        await expect(hit("Gate 2")).toHaveAttribute("aria-pressed", "true")
      } finally {
        confirmation.release()
      }

      const snapshot = await (await remeasured).json()
      expect(snapshot.elements.at(-1).label).toBe(gates[capture].label)
      await expect(selected).toBeVisible()
      await hit("Gate 2").focus()
      await expect(hit("Gate 2")).toHaveAttribute("aria-pressed", "true")
      await expect(hit("Native Gate 2")).toHaveCount(0)

      await hit("Gate 2").click()
      await expect(selected).toHaveCount(0)

      if (geometry === "unchanged") {
        await expect(hit("Native Gate 2")).toHaveAttribute("aria-pressed", "false")
        await expect(hit("Gate 2")).toHaveCount(0)
      } else {
        await expect(hit("Gate 2")).toHaveAttribute("aria-pressed", "false")
        await expect(hit("Native Gate 2")).toHaveCount(0)
      }

      capture = 2
      await simulator.panel.getByRole("button", { name: "Refresh", exact: true }).click()
      await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[2].png)
      await expect(hit("Native Gate 3")).toBeVisible()
      await expect(hit("Gate 2")).toHaveCount(0)
    } finally {
      release.resolve()
      simulator.stop()
    }
  })
}

test("watching a moving screen is passive and a review keeps the frame measured by Capture to inspect", async ({
  page,
}) => {
  const simulator = await openStation(page)

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].png)
    await expect(simulator.tree.getByRole("button", { name: "Show focused hierarchy", exact: true })).toBeVisible()
    await simulator.tree.getByRole("treeitem", { name: /Gate 1/ }).click()
    await expect(simulator.panel.getByRole("heading", { name: "Gate 1" })).toBeVisible()
    const firstRead = await holdRoute(page, "**/ios-simulator/live-hierarchy?*")

    try {
      await simulator.watch.click()
      await firstRead.arrived
      await expect(simulator.capture).toHaveAttribute("aria-pressed", "true")
      await expect(simulator.panel.getByRole("button", { name: "Inspect", exact: true })).toHaveAttribute(
        "aria-pressed",
        "true",
      )
      await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)
      simulator.publish("a", 1)
      await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[1].jpeg)
      await expect(simulator.tree.getByRole("treeitem", { name: /Gate 1/ })).toBeVisible()
      await expect(simulator.tree.getByRole("status")).toHaveText("Updating live hierarchy…")
    } finally {
      firstRead.release()
    }

    await expect(simulator.tree.getByRole("treeitem", { name: /Gate 2/ })).toBeVisible()
    await expect(simulator.tree.getByRole("button", { name: "Show all nodes", exact: true })).toBeVisible()
    await expect(simulator.tree.getByRole("status")).toHaveCount(0)
    await expect(simulator.tree.getByRole("treeitem", { name: /Gate 1/ })).toHaveCount(0)
    await simulator.photo.evaluate((img: HTMLImageElement) => img.decode())
    await expect(simulator.photo).toBeInViewport()
    await page.clock.fastForward(10_000)
    const viewport = simulator.panel.getByRole("region", { name: "Simulator image viewport" })
    await expect(viewport.getByRole("region", { name: "Control simulator screen" })).toHaveCount(0)
    await simulator.photo.click({ button: "right", position: { x: 2, y: 2 } })
    await expect(page.getByRole("dialog", { name: "Review comment" })).toHaveCount(0)
    expect(simulator.snapshots).toEqual(["a/full"])
    expect(simulator.prompts).toEqual([])
    expect(simulator.input).toEqual([])

    // The independently observed live position and path differ from the next measured still.
    simulator.publishHierarchy("a", [{ ...gateRow(1), x: 23, path: [4] }])
    await simulator.tree
      .getByRole("treeitem", { name: /Gate 2/ })
      .and(simulator.tree.locator('[data-node-key="root/4"]'))
      .click()
    const x = simulator.properties.getByText("X", { exact: true }).locator("..").getByRole("definition")
    await expect(x).toHaveText("23 pt")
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
    await expect(simulator.tree.getByRole("treeitem", { name: /Gate 2/, selected: true })).toHaveAttribute(
      "data-node-key",
      "root/0/1/3",
    )
    await expect(x).toHaveText("17 pt")
    await viewport.getByRole("button", { name: "Gate 2", exact: true }).click({ button: "right" })
    const comment = page.getByRole("dialog", { name: "Review comment" })
    const preview = comment.getByRole("img", { name: /Gate 2/ })
    await expect(preview).toHaveAttribute("src", simulator.pictures[1].badge)
    const instruction = "Center the current gate label."
    await comment.getByRole("textbox", { name: "Review comment" }).fill(instruction)
    simulator.publish("a", 2)
    await comment.getByRole("button", { name: "Comment", exact: true }).click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[1].png)
    const composer = page.locator('[data-component="composer"]').filter({ has: simulator.editor })
    await expect(composer.getByText(instruction, { exact: true })).toBeVisible()
    await simulator.watch.click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[2].jpeg)
    expect(simulator.snapshots).toEqual(["a/full", "a/full"])
    expect(simulator.prompts).toEqual([])
    const sent = page.waitForRequest("**/api/session/" + simulator.sessionID + "/prompt")
    await composer.getByRole("button", { name: "Send", exact: true }).click()
    const { metadata, files } = (await sent).postDataJSON()
    expect(files).toEqual([
      expect.objectContaining({ uri: simulator.pictures[1].badge, name: metadata.comments[0].imageName }),
    ])
    expect(metadata.comments).toEqual([expect.objectContaining({ origin: "ios-simulator", comment: instruction })])
    const record = IosReview.composerDraft(metadata.comments[0])

    if (!record) throw new Error("Expected a simulator review on the ordinary Send request")
    expect(record).toMatchObject({
      udid: "a",
      identifier: "station.gate",
      accessibilityPath: { kind: "full", path: [0, 1, 3] },
      screen: { width: 100, height: 200 },
    })
    expect(JSON.parse(record.properties ?? "{}").ax).toMatchObject({
      label: "Gate 2",
      units: "pt",
      frame: gates[1].frame,
    })
    await expect.poll(() => simulator.prompts).toEqual([simulator.sessionID])

    await simulator.capture.click()
    await simulator.tree.getByRole("treeitem", { name: /Gate 3/ }).click()
    await expect(simulator.properties.getByRole("heading", { name: "Gate 3" })).toBeVisible()
    await expect(simulator.properties.getByText(instruction)).toHaveCount(0)
    await expect(composer.getByText(instruction)).toHaveCount(0)
  } finally {
    simulator.stop()
  }
})

test("Inspect retains measurements when the cursor leaves and clears them on the next tap in Capture and Live", async ({
  page,
}) => {
  const simulator = await openStation(page)
  const viewport = simulator.panel.getByRole("region", { name: "Simulator image viewport" })
  const gate = viewport.getByRole("button", { name: "Gate 1", exact: true })
  const measurements = viewport.getByRole("group", { name: "Element measurements" })

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()

    for (const mode of ["Capture", "Live"]) {
      if (mode === "Live") await simulator.watch.click()
      await gate.click()
      await expect(gate).toHaveAttribute("aria-pressed", "true")
      await simulator.properties.hover()
      await expect(measurements).toBeVisible()
      await expect(gate).toHaveAttribute("aria-pressed", "true")
      await gate.click()
      await expect(gate).toHaveAttribute("aria-pressed", "false")
      await expect(measurements).toHaveCount(0)
    }
  } finally {
    simulator.stop()
  }
})

test("live inspection keeps measuring the moving screen while its review stays on the selected target", async ({
  page,
}) => {
  const simulator = await openStation(page)
  const viewport = simulator.panel.getByRole("region", { name: "Simulator image viewport" })
  const zoom = simulator.panel.getByRole("group", { name: "Image zoom and pan" })
  const popup = page.getByRole("dialog", { name: "Review comment" })
  const composer = page.locator('[data-component="composer"]').filter({ has: simulator.editor })

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].png)
    await simulator.watch.click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)
    const gate = viewport.getByRole("button", { name: "Gate 1", exact: true })
    await gate.click()
    await expect(viewport.getByRole("group", { name: "Element measurements" })).toContainText("56 × 30 pt")
    await zoom.getByRole("button", { name: "Zoom in" }).click()
    await expect(zoom.getByRole("button", { name: "Reset image zoom" })).toHaveText("150%")
    const pan = zoom.getByRole("button", { name: "Pan", exact: true })
    await pan.click()
    await expect(pan).toHaveAttribute("aria-pressed", "true")
    await pan.click()
    // The frame and hierarchy cursors remain parked while the user verifies one target.
    const fresh = await holdRoute(page, "**/ios-simulator/snapshot?*")
    const text = popup.getByRole("textbox", { name: "Review comment" })
    const preview = popup.getByRole("figure")
    const caption = preview.locator("figcaption")

    async function expectGatePreview() {
      await expect(preview.getByRole("img", { name: /Gate 1/ })).toHaveAttribute("src", simulator.pictures[0].liveBadge)
      await expect(caption.getByText("Gate 1", { exact: true })).toBeVisible()
      await expect(caption.getByText("56 × 30 pt", { exact: true })).toBeVisible()
      await expect(caption.getByText("X 8 pt · Y 22 pt", { exact: true })).toBeVisible()
    }

    const save = popup.getByRole("button", { name: "Comment", exact: true })

    try {
      await gate.click({ button: "right" })
      await fresh.arrived
      await expectGatePreview()
      await text.fill("Move this gate")
      await expect(save).toBeDisabled()
    } finally {
      fresh.release()
    }

    await expect(save).toBeEnabled()
    simulator.publish("a", 1)
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[1].jpeg)
    await simulator.photo.evaluate((image: HTMLImageElement) => image.decode())
    await expect(simulator.tree.getByRole("treeitem", { name: /Gate 2/ })).toBeVisible()
    await expect(text).toHaveValue("Move this gate")
    await expectGatePreview()
    await text.press("End")
    await text.pressSequentially(" left.")
    const instruction = "Move this gate left."
    await popup.getByRole("button", { name: "Comment", exact: true }).click()
    await expect(composer.getByText(instruction, { exact: true })).toBeVisible()
    await expect(popup).toHaveCount(0)
    await expect(simulator.capture).toHaveAttribute("aria-pressed", "true")
    await viewport.getByRole("button", { name: "Gate 2", exact: true }).click()
    await expect(viewport.getByRole("group", { name: "Element measurements" })).toContainText("72 × 32 pt")
    await composer.getByText(instruction, { exact: true }).click()
    const editing = page.getByRole("dialog", { name: "Edit review comment" })
    const revised = "Align the original gate left."
    await editing.getByRole("textbox", { name: "Edit review comment" }).fill(revised)
    await editing.getByRole("button", { name: "Save", exact: true }).click()
    await expect(composer.getByText(revised, { exact: true })).toBeVisible()
    const sent = page.waitForRequest("**/api/session/" + simulator.sessionID + "/prompt")
    await composer.getByRole("button", { name: "Send", exact: true }).click()
    const { metadata, files } = (await sent).postDataJSON()
    expect(files).toEqual([
      expect.objectContaining({ uri: simulator.pictures[0].liveBadge, name: metadata.comments[0].imageName }),
    ])
    expect(metadata.comments).toEqual([expect.objectContaining({ origin: "ios-simulator", comment: revised })])
    const record = IosReview.composerDraft(metadata.comments[0])
    expect(record).toMatchObject({
      udid: "a",
      identifier: "station.gate",
      accessibilityPath: { kind: "full", path: [0, 1, 3] },
    })
    expect(JSON.parse(record?.properties ?? "{}").ax).toMatchObject({ label: "Gate 1", frame: gates[0].frame })
    expect(simulator.snapshots).toEqual(["a/full", "a/full"])
    expect(simulator.input).toEqual([])
  } finally {
    simulator.stop()
  }
})

test("live review checks the measured app, device and orientation before saving a matching control", async ({
  page,
}) => {
  const simulator = await openStation(page)
  const popup = page.getByRole("dialog", { name: "Review comment" })
  const text = popup.getByRole("textbox", { name: "Review comment" })
  const save = popup.getByRole("button", { name: "Comment", exact: true })
  const thumb = popup.getByRole("img", { name: /Gate 1/ })

  const app = (bundleIdentifier: string, interfaceOrientation = "portrait") => ({
    ...gateRow(0),
    role: "Application",
    label: "Station",
    identifier: "",
    path: [],
    x: 0,
    y: 0,
    width: 100,
    height: 200,
    attributes: { bundleIdentifier, interfaceOrientation },
  })

  const source = "org.opencode.station"
  const other = "org.opencode.departures"
  let measured = app(source)
  let udid = "a"

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].png)
    simulator.publishHierarchy("a", [app(source), gateRow(0)])
    await simulator.watch.click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)
    await simulator.tree.getByRole("treeitem", { name: /Gate 1/ }).click()
    await page.route("**/ios-simulator/snapshot?*", (route) =>
      route.fulfill({
        json: {
          udid,
          width: 100,
          height: 200,
          hierarchyKind: "full",
          image: simulator.pictures[0].png,
          elements: [measured, { ...gateRow(0), path: [0, 1, 3] }],
        },
      }),
    )
    const comment = simulator.properties.getByRole("button", { name: "Add review comment" })

    for (const mismatch of ["app", "orientation", "device"]) {
      measured =
        mismatch === "app" ? app(other) : app(source, mismatch === "orientation" ? "portraitUpsideDown" : "portrait")
      udid = mismatch === "device" ? "b" : "a"
      await comment.click()
      await text.fill("Keep this draft")
      const toast = await expectSimulatorError(popup, "The live target changed. Select it again to comment.")
      await expect(save).toBeDisabled()
      await expect(text).toHaveValue("Keep this draft")
      await text.press("Escape")
      await expect(popup).toHaveCount(0)
      await dismissSimulatorError(toast)
    }

    udid = "a"
    measured = app(source)
    await comment.click()
    await text.fill("Pinned to Station")
    await expect(save).toBeEnabled()
    simulator.publish("a", 1)
    simulator.publishHierarchy("a", [app(other), gateRow(1)])
    await expect(simulator.tree.getByRole("treeitem", { name: /Gate 2/ })).toBeVisible()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[1].jpeg)
    await expect(thumb).toHaveAttribute("src", simulator.pictures[0].liveBadge)
    await expect(text).toHaveValue("Pinned to Station")
    await save.click()
    const sent = page.waitForRequest("**/api/session/" + simulator.sessionID + "/prompt")
    await page
      .getByRole("button", { name: "Send", exact: true })
      .and(page.locator('[data-action="composer-submit"]'))
      .click()
    const comments = (await sent).postDataJSON().metadata.comments
    expect(comments).toHaveLength(1)
    const record = IosReview.composerDraft(comments[0])
    expect(record?.bundleId).toBe(source)
    expect(JSON.parse(record?.properties ?? "{}").ax).toMatchObject({
      label: "Gate 1",
      application: { bundleIdentifier: source },
      frame: gates[0].frame,
    })
    expect(simulator.input).toEqual([])
    expect(simulator.snapshots).toEqual(Array(5).fill("a/full"))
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
  const firstTree = page.waitForRequest(/\/live-hierarchy\?[^#]*\bafter=a-tree-0\b/)
  const incoming = await holdRoute(page, /\/(?:live-frame|live-hierarchy|frame|snapshot)\?[^#]*\budid=b\b/)
  const active = await holdRoute(page, /\/live-frame\?[^#]*\bafter=b-3\b/)

  try {
    await simulator.watch.click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)
    await expect(simulator.tree.getByRole("treeitem", { name: /Gate 1/ })).toBeVisible()
    const leaving = await Promise.all([old.arrived, firstTree])
    const leftA = Promise.all(leaving.map((held) => page.waitForEvent("requestfailed", (request) => request === held)))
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
    const nextTree = page.waitForRequest(/\/live-hierarchy\?[^#]*\bafter=b-tree-0\b/)
    incoming.release()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[3].jpeg)
    await expect(simulator.tree.getByRole("treeitem", { name: /Platform B/ })).toBeVisible()
    await expect(simulator.tree.getByRole("treeitem", { name: /Gate [12]/ })).toHaveCount(0)
    const closing = await Promise.all([active.arrived, nextTree])
    const closed = Promise.all(closing.map((held) => page.waitForEvent("requestfailed", (request) => request === held)))
    const tab = side.getByRole("tab", { name: "iOS Simulator", exact: true })
    await tab.locator("..").getByRole("button", { name: "Close tab", exact: true }).click()
    await closed
    await expect(simulator.panel).toHaveCount(0)
    const requestsAtClose = simulator.reads.length
    simulator.publish("b", 2)
    active.release()
    await page.clock.fastForward(10_000)
    expect(simulator.reads).toHaveLength(requestsAtClose)
    const reopened = page.waitForRequest(/\/live-hierarchy\?[^#]*\bafter=b-tree-1\b/)
    await add.click()
    await launcher.click()
    await expect(simulator.capture).toHaveAttribute("aria-pressed", "true")
    await expect(simulator.panel.getByRole("button", { name: /^Simulator device/ })).toContainText("Phone B")
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[2].jpeg)
    await expect(simulator.tree.getByRole("treeitem", { name: /Gate 3/ })).toBeVisible()
    const reading = await reopened
    const hidden = page.waitForEvent("requestfailed", (request) => request === reading)
    const review = side.getByRole("tab", { name: "Review", exact: true })
    await review.click()
    await hidden
    await expect(review).toHaveAttribute("aria-selected", "true")
    const requestsAtHide = simulator.reads.length
    simulator.publishHierarchy("b", [{ ...gateRow(2), label: "Boarding on B" }])
    await page.clock.fastForward(10_000)
    expect(simulator.reads).toHaveLength(requestsAtHide)
    const resume = await holdRoute(page, "**/ios-simulator/live-hierarchy?*")

    try {
      await tab.click()
      await resume.arrived
      await expect(simulator.tree.getByRole("treeitem", { name: /Gate 3/ })).toBeVisible()
      await expect(simulator.tree.getByRole("status")).toHaveText("Updating live hierarchy…")
    } finally {
      resume.release()
    }

    await expect(simulator.tree.getByRole("treeitem", { name: /Boarding on B/ })).toBeVisible()
    await expect(simulator.tree.getByRole("status")).toHaveCount(0)
    await page.reload()
    await expect(simulator.capture).toHaveAttribute("aria-pressed", "true")
    await expect(simulator.panel.getByRole("button", { name: /^Simulator device/ })).toContainText("Phone B")
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[2].jpeg)
    await expect(simulator.tree.getByRole("treeitem", { name: /Boarding on B/ })).toBeVisible()
    expect(simulator.snapshots).toEqual(["a/full"])
    expect(simulator.input).toEqual([])
    expect(simulator.prompts).toEqual([])
  } finally {
    old.release()
    incoming.release()
    active.release()
    simulator.stop()
  }
})

test("a selected Live action reaches its measured gate and continues watching the changed screen", async ({ page }) => {
  const simulator = await openStation(page)
  const actions: unknown[] = []

  try {
    await page.route("**/ios-simulator/action", async (route) => {
      actions.push(route.request().postDataJSON())
      await route.fulfill({ json: { ok: true } })
      simulator.publish("a", 1)
    })
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()

    const pending = ["live-frame", "live-hierarchy"].map((endpoint) =>
      page.waitForRequest((request) => {
        const url = new URL(request.url())

        return url.pathname.endsWith("/" + endpoint) && url.searchParams.has("after")
      }),
    )

    await simulator.watch.click()
    await Promise.all(pending)
    await simulator.tree.getByRole("treeitem", { name: /Gate 1/ }).click()
    await expect(simulator.properties.getByRole("heading", { name: "Gate 1", exact: true })).toBeVisible()
    await simulator.properties.getByRole("button", { name: "Click selected element", exact: true }).click()
    await expect(simulator.tree.getByRole("treeitem", { name: /Gate 2/ })).toBeVisible()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[1].jpeg)
    await expect(simulator.panel.getByRole("button", { name: "Inspect", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    expect(actions).toEqual([{ udid: "a", action: { type: "tap", x: 36, y: 37 } }])
  } finally {
    simulator.stop()
  }
})

test("Interact keeps Live's selected sidebar item until fresh inspection observes a recycled cell", async ({
  page,
}) => {
  const simulator = await openStation(page)
  const original = { ...gateRow(0), label: "Harbor East", path: [0, 1] }

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    simulator.publishHierarchy("a", [gateRow(0), original])
    await simulator.watch.click()
    const row = simulator.tree.getByRole("treeitem", { name: /Harbor East/ })
    const detail = simulator.properties.getByRole("heading", { name: "Harbor East", exact: true })
    await row.click()
    await expect(row).toHaveAttribute("aria-selected", "true")
    await expect(detail).toBeVisible()
    await simulator.panel.getByRole("button", { name: "Interact", exact: true }).click()
    await expect(simulator.panel.getByRole("region", { name: "Control simulator screen" })).toBeVisible()
    await expect(row).toHaveAttribute("aria-selected", "true")
    await expect(detail).toBeVisible()

    simulator.publishHierarchy("a", [gateRow(0), { ...original, label: "River West" }])
    await simulator.panel.getByRole("button", { name: "Inspect", exact: true }).click()
    const replacement = simulator.tree.getByRole("treeitem", { name: /River West/ })
    await expect(replacement).toBeVisible()
    await expect(replacement).not.toHaveAttribute("aria-selected", "true")
    await expect(row).toHaveCount(0)
    await expect(detail).toHaveCount(0)
  } finally {
    simulator.stop()
  }
})

test("a recycled Live item clears selection when its identifier and path now name another record", async ({ page }) => {
  const simulator = await openStation(page)
  const original = { ...gateRow(0), identifier: "reusable.item", label: "Harbor East", path: [1] }

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    simulator.publishHierarchy("a", [original])
    await simulator.watch.click()
    const selected = simulator.tree.getByRole("treeitem", { selected: true })
    await simulator.tree.getByRole("treeitem", { name: /Harbor East/ }).click()
    await expect(selected).toContainText("Harbor East")
    simulator.publishHierarchy("a", [{ ...original, x: 36 }])
    await expect(simulator.properties.getByRole("heading", { name: "Harbor East" })).toBeVisible()
    simulator.publishHierarchy("a", [{ ...original, x: 50, label: "River West" }])
    await expect(simulator.tree.getByRole("treeitem", { name: /River West/ })).toBeVisible()
    await expect(selected).toHaveCount(0)
    await expect(simulator.properties.getByRole("heading", { name: "River West" })).toHaveCount(0)
  } finally {
    simulator.stop()
  }
})

test("a live tree follows accessibility changes with stationary pixels and clears an ambiguous selection", async ({
  page,
}) => {
  const simulator = await openStation(page)
  const first = { ...gateRow(0), identifier: "station.exit", label: "Side exit", path: [1] }
  const second = { ...first, x: 36, path: [2] }
  const status = { ...gateRow(0), identifier: "station.status", role: "StaticText", label: "Side exit open", path: [3] }
  const exits = simulator.tree.getByRole("treeitem", { name: /^Side exit Button/ })
  const chosen = exits.and(simulator.tree.locator('[data-node-key="root/1"]'))
  const selected = simulator.tree.getByRole("treeitem", { selected: true })
  const heading = simulator.properties.getByRole("heading", { name: "Side exit", exact: true })
  const filter = simulator.tree.getByRole("textbox", { name: "Filter by name, identifier or source file" })
  const cursor = /\/live-hierarchy\?[^#]*\bafter=a-tree-2\b/

  const still = await holdRoute(page, "**/ios-simulator/snapshot?*")

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await still.arrived
    simulator.publishHierarchy("a", undefined)
    await simulator.watch.click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)
    await expectSimulatorError(simulator.panel, "Live hierarchy unavailable. Capture the screen to inspect it.")
    await expect(simulator.panel.getByRole("button", { name: "Refresh elements", exact: true })).toBeVisible()
    await expect(simulator.tree.getByRole("treeitem")).toHaveCount(0)
    const observing = page.waitForRequest(cursor)
    simulator.publishHierarchy("a", [gateRow(0), first, second])
    await observing
    await filter.fill("Side exit")
    await expect(exits).toHaveCount(2)
    await expect(simulator.tree.getByRole("treeitem", { name: /Gate 1/ })).toHaveCount(0)
    await chosen.click()
    await expect(chosen).toHaveAttribute("aria-selected", "true")
    await expect(heading).toBeVisible()
    await expect(simulator.properties.getByRole("button", { name: "Add review comment" })).toBeEnabled()
    const next = page.waitForRequest(cursor)
    simulator.heartbeat("a")
    await next
    await expect(chosen).toHaveAttribute("aria-selected", "true")

    // Only accessibility changes. Reordering the array must keep the same selected path.
    simulator.publishHierarchy("a", [second, status, first])
    await expect(simulator.tree.getByRole("treeitem", { name: /Side exit open/ })).toBeVisible()
    await expect(chosen).toHaveAttribute("aria-selected", "true")
    await expect(filter).toHaveValue("Side exit")
    simulator.publishHierarchy("a", undefined)
    await expect(simulator.tree.getByRole("status")).toHaveText("Reconnecting. Showing the last measured hierarchy.")
    await expect(chosen).toHaveAttribute("aria-selected", "true")
    await expect(simulator.properties.getByRole("button", { name: "Add review comment" })).toBeDisabled()
    await expect(simulator.panel.locator(".sim-inspection-overlay")).toHaveCount(0)

    // The surviving identical sibling inherits the departed sibling's path.
    simulator.publishHierarchy("a", [
      { ...second, path: first.path },
      { ...status, label: "Side exit closed" },
    ])
    await expect(simulator.tree.getByRole("treeitem", { name: /Side exit closed/ })).toBeVisible()
    await expect(exits).toHaveCount(1)
    await expect(simulator.tree.getByRole("status")).toHaveCount(0)
    await expect(selected).toHaveCount(0)
    await expect(heading).toHaveCount(0)
    simulator.publishHierarchy("a", [first, second, status])
    await expect(exits).toHaveCount(2)
    await expect(selected).toHaveCount(0)
    await expect(heading).toHaveCount(0)
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)
    expect(simulator.snapshots).toEqual(["a/full"])
    expect(simulator.input).toEqual([])
    expect(simulator.prompts).toEqual([])
  } finally {
    still.release()
    simulator.stop()
  }
})

test("switching sessions on the same phone isolates live rows from the previous session and a delayed still", async ({
  page,
}) => {
  const simulator = await openStation(page)
  const launch = page.getByRole("button", { name: /^iOS Simulator/ })
  const rows = simulator.tree.getByRole("treeitem")
  await page.route(/\/ios-review\?[^#]*\bsessionID=ses_annex\b/, (route) => route.fulfill({ json: { comments: [] } }))
  await launch.click()
  await expect(rows.filter({ hasText: "Gate 1" })).toBeVisible()
  simulator.publishHierarchy("a", [{ ...gateRow(0), label: "Departure board" }])
  const oldTree = await holdRoute(page, /\/live-hierarchy\?[^#]*\bafter=a-tree-1\b/)
  await simulator.watch.click()
  await rows.filter({ hasText: "Departure board" }).click()
  await expect(simulator.properties.getByRole("heading", { name: "Departure board" })).toBeVisible()
  await oldTree.arrived

  const still = await holdRoute(page, "**/ios-simulator/snapshot?*")
  const firstRead = await holdRoute(page, /\/live-hierarchy\?(?![^#]*\bafter=)[^#]*\budid=a\b/)

  try {
    await page.locator(`[data-titlebar-tab-link][href="${sessionHref("ses_annex")}"]`).click()
    await launch.click()
    const request = await still.arrived
    await expect(rows).toHaveCount(0)
    const canceled = page.waitForEvent("requestfailed", (other) => other === request)
    simulator.publishHierarchy("a", [{ ...gateRow(1), label: "Arrivals board" }])
    await simulator.watch.click()
    await firstRead.arrived
    await expect(rows).toHaveCount(0)
    await expect(simulator.properties.getByRole("heading", { name: "Departure board" })).toHaveCount(0)
    firstRead.release()
    await expect(rows.filter({ hasText: "Arrivals board" })).toBeVisible()
    oldTree.release()
    still.release()
    await canceled
    simulator.publishHierarchy("a", [{ ...gateRow(2), label: "Annex open" }])
    await expect(rows.filter({ hasText: "Annex open" })).toBeVisible()
    await expect(rows.filter({ hasText: /Gate 1|Departure board|Arrivals board/ })).toHaveCount(0)
    await expect(simulator.tree.getByRole("treeitem", { selected: true })).toHaveCount(0)
    expect(simulator.snapshots).toEqual(["a/full", "a/full"])
    expect(simulator.prompts).toEqual([])
  } finally {
    oldTree.release()
    still.release()
    firstRead.release()
    simulator.stop()
  }
})

test("Live can comment on the pinned anonymous toolbar after its AX path changes", async ({ page }) => {
  const simulator = await openStation(page)
  const toolbar = { identifier: "", label: "", role: "XCUIElementTypeToolbar", x: 0, y: 0, width: 100, height: 200 }

  const rows = [
    { ...toolbar, path: [0, 0] },
    { ...toolbar, path: [1] },
  ]

  const draft = "Align this toolbar"

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].png)
    simulator.publishHierarchy("a", rows)
    await simulator.watch.click()
    await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)

    const pinned = await simulator.photo.evaluate(async (image: HTMLImageElement) => {
      await image.decode()
      const canvas = document.createElement("canvas")
      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight
      canvas.getContext("2d")!.drawImage(image, 0, 0)

      return canvas.toDataURL("image/png")
    })

    await simulator.tree
      .getByRole("treeitem", { name: /Toolbar/i })
      .last()
      .click()
    await page.route("**/ios-simulator/snapshot?*", (route) =>
      route.fulfill({
        json: {
          udid: "a",
          width: 100,
          height: 200,
          hierarchyKind: "accessibility",
          image: simulator.pictures[0].png,
          elements: [rows[0], { ...toolbar, path: [2] }],
        },
      }),
    )
    await simulator.properties.getByRole("button", { name: "Add review comment" }).click()
    const popup = page.getByRole("dialog", { name: "Review comment" })
    await popup.getByRole("textbox").fill(draft)
    const save = popup.getByRole("button", { name: "Comment", exact: true })

    const expectTarget = async (preview: typeof popup) => {
      await expect(preview.getByRole("img")).toHaveAttribute("src", pinned)
      await expect(preview.locator("p[title], strong").filter({ hasText: toolbar.role })).toBeVisible()

      for (const [label, value] of Object.entries({
        Size: "100 × 200 pt",
        Position: "X 0 pt · Y 0 pt",
        Screen: "100 × 200 pt",
        Coverage: "Matches screen bounds",
        Source: "Accessibility snapshot",
        Role: toolbar.role,
        Identifier: "No identifier",
        "Hierarchy path": "root / 1",
      })) {
        await expect(preview.getByRole("term").filter({ hasText: label }).locator("+ dd")).toHaveText(value)
      }
    }

    const shellSelector = '[data-slot="line-comment-v2-shell"]'

    const expectComposerColors = async (shell: typeof popup, panel: typeof popup, textbox: typeof popup) => {
      const colors = await simulator.editor.evaluate((editor) => {
        const composer = editor.closest('[data-component="composer"]')!
        let surface = composer.closest('[data-component="session-composer-dock"]')!

        while (getComputedStyle(surface).backgroundColor === "rgba(0, 0, 0, 0)" && surface.parentElement) {
          surface = surface.parentElement
        }

        return {
          panel: getComputedStyle(surface).backgroundColor,
          field: getComputedStyle(composer).backgroundColor,
          text: getComputedStyle(editor).color,
          placeholder: getComputedStyle(editor.nextElementSibling!).color,
        }
      })

      await expect(panel).toHaveCSS("background-color", colors.panel)
      await expect(shell).toHaveCSS("background-color", colors.field)
      await expect(textbox).toHaveCSS("color", colors.text)
      expect(await textbox.evaluate((el) => getComputedStyle(el, "::placeholder").color)).toBe(colors.placeholder)
    }

    const figure = popup.getByRole("figure")
    const shell = popup.locator(shellSelector)

    for (const [width, scheme] of [
      [480, "dark"],
      [390, "light"],
    ] as const) {
      await popup.evaluate((el, width) => {
        el.style.width = width + "px"
      }, width)
      await page.emulateMedia({ colorScheme: scheme })
      await expect(page.locator("html")).toHaveAttribute("data-color-scheme", scheme)

      const insets = await shell.evaluate((el) => {
        const box = el.getBoundingClientRect()
        const dialog = el.closest('[role="dialog"]')!.getBoundingClientRect()

        return [box.left - dialog.left, dialog.right - box.right]
      })

      expect(Math.abs(insets[0] - insets[1])).toBeLessThan(2)
      expect(insets[0]).toBeGreaterThan(0)
      await expectComposerColors(shell, popup, popup.getByRole("textbox"))
    }

    await expectTarget(figure)
    await expect(save).toBeEnabled()
    await save.click()
    const composer = page.locator('[data-component="composer"]').filter({ has: simulator.editor })
    await expect(composer.getByText(draft, { exact: true })).toBeVisible()
    await composer.getByText(draft, { exact: true }).click()
    const editing = page.getByRole("dialog", { name: "Edit review comment" })

    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme })
      await expect(page.locator("html")).toHaveAttribute("data-color-scheme", scheme)
      await expectComposerColors(editing.locator(shellSelector), editing.locator(".."), editing.getByRole("textbox"))
    }

    await expectTarget(editing.getByRole("region", { name: "Comment target", exact: true }))
    await editing.getByRole("button", { name: "Cancel", exact: true }).click()
    const sent = page.waitForRequest("**/api/session/" + simulator.sessionID + "/prompt")
    await composer.getByRole("button", { name: "Send", exact: true }).click()
    const { metadata, files } = (await sent).postDataJSON()
    expect(files).toEqual([expect.objectContaining({ uri: pinned, name: metadata.comments[0].imageName })])
    expect(IosReview.composerDraft(metadata.comments[0])).toMatchObject({
      note: draft,
      accessibilityPath: { kind: "accessibility", path: [1] },
    })
  } finally {
    simulator.stop()
  }
})

for (const interruption of ["switching browser tabs", "clicking outside"] as const) {
  test(`Live keeps an unsaved review while ${interruption} until Cancel`, async ({ page }) => {
    const simulator = await openStation(page)
    const popup = page.getByRole("dialog", { name: "Review comment" })
    const draft = "Keep my unfinished note"

    try {
      await page.getByRole("button", { name: /^iOS Simulator/ }).click()
      await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].png)
      await simulator.watch.click()
      await expect(simulator.photo).toHaveAttribute("src", simulator.pictures[0].jpeg)
      await simulator.tree.getByRole("treeitem", { name: /Gate 1/ }).click()

      const pending =
        interruption === "switching browser tabs" ? await holdRoute(page, "**/ios-simulator/snapshot?*") : undefined

      await simulator.properties.getByRole("button", { name: "Add review comment" }).click()
      await popup.getByRole("textbox").fill(draft)
      const save = popup.getByRole("button", { name: "Comment", exact: true })

      if (pending) {
        await pending.arrived
        await expect(save).toBeDisabled()

        for (const hidden of [true, false]) {
          await page.evaluate((hidden) => {
            Object.defineProperty(document, "hidden", { configurable: true, value: hidden })
            Object.defineProperty(document, "visibilityState", {
              configurable: true,
              value: hidden ? "hidden" : "visible",
            })
            document.dispatchEvent(new Event("visibilitychange"))
          }, hidden)

          if (hidden) {
            pending.release()
            await expect(save).toBeEnabled()
          }
        }
      } else {
        await expect(save).toBeEnabled()
        await page.mouse.click(2, 2)
      }

      await expect(popup.getByRole("textbox")).toHaveValue(draft)
      await popup.getByRole("button", { name: "Cancel", exact: true }).click()
      await expect(popup).toHaveCount(0)
      await expect(page.locator('[data-component="composer"]').getByText(draft)).toHaveCount(0)
      expect(simulator.prompts).toHaveLength(0)
    } finally {
      simulator.stop()
    }
  })
}

test("returning to a chat restores its Live preview and selection while rechecking the device", async ({ page }) => {
  const sim = await openStation(page)
  const launch = page.getByRole("button", { name: /^iOS Simulator/ })
  const row = sim.tree.getByRole("treeitem", { name: /Departure board/ })

  try {
    await launch.click()
    sim.publishHierarchy("a", [{ ...gateRow(0), label: "Departure board" }])
    await sim.watch.click()
    await row.click()
    await expect(row).toHaveAttribute("aria-selected", "true")
    await expect(sim.photo).toHaveAttribute("src", sim.pictures[0].jpeg)
    await expect(sim.tree.getByRole("status")).toHaveCount(0)
    const rowY = await row.evaluate((element) => element.getBoundingClientRect().y)
    await page.locator(`[data-titlebar-tab-link][href="${sessionHref("ses_annex")}"]`).click()
    await launch.click()
    await expect(sim.watch).toBeVisible()
    await expect(row).toHaveCount(0)
    const read = await holdRoute(page, "**/ios-simulator/live-hierarchy?*")
    const video = await holdRoute(page, "**/ios-simulator/live-frame?*")

    try {
      await page.locator(`[data-titlebar-tab-link][href="${sessionHref(sim.sessionID)}"]`).click()
      await read.arrived
      await expect(sim.capture).toBeVisible()
      await expect(sim.photo).toHaveAttribute("src", sim.pictures[0].jpeg)
      await expect(row).toHaveAttribute("aria-selected", "true")
      await expect(sim.properties.getByRole("button", { name: "Add review comment" })).toBeDisabled()
      expect(Math.abs((await row.evaluate((element) => element.getBoundingClientRect().y)) - rowY)).toBeLessThanOrEqual(
        1,
      )
      sim.publish("a", 1)
    } finally {
      video.release()
      read.release()
    }

    await expect(sim.tree.getByRole("treeitem", { name: /Gate 2/ })).toBeVisible()
    await expect(sim.tree.getByRole("treeitem", { selected: true })).toHaveCount(0)
  } finally {
    sim.stop()
  }
})

test("Live keeps collapsed branches through insertions and a selected row through a transient empty measurement", async ({
  page,
}) => {
  const sim = await openStation(page)

  const app = {
    x: 0,
    y: 0,
    width: 100,
    height: 200,
    identifier: "station",
    label: "Station",
    role: "Application",
    path: [],
  }

  const branch = { ...gateRow(1), identifier: "station.platform", label: "Platforms", role: "Group", path: [1] }
  const child = { ...gateRow(2), path: [1, 0] }
  const exit = { ...gateRow(0), identifier: "station.exit", path: [2] }
  const group = sim.tree.getByRole("treeitem", { name: /^Platforms/ })
  const selected = sim.tree.getByRole("treeitem", { selected: true })
  const click = sim.properties.getByRole("button", { name: "Click selected element" })
  const comment = sim.properties.getByRole("button", { name: "Add review comment" })

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    sim.publishHierarchy("a", [app, branch, child, exit])
    await sim.watch.click()
    await group.locator(".sim-node-toggle").click()
    await expect(group).toHaveAttribute("aria-expanded", "false")
    await sim.tree.getByRole("treeitem", { name: /^Gate 1/ }).click()
    await expect(comment).toBeEnabled()
    const shifted = [app, gateRow(3), { ...branch, path: [2] }, { ...child, path: [2, 0] }, { ...exit, path: [3] }]
    sim.publishHierarchy("a", shifted)
    await expect(group).toHaveAttribute("data-node-key", "root/2")
    await expect(group).toHaveAttribute("aria-expanded", "false")
    await expect(selected).toContainText("Gate 1")

    const waiting = page.waitForRequest(/live-hierarchy\?.*after=a-tree-3\b/)
    sim.publishHierarchy("a", [app])
    await waiting
    await expect(selected).toContainText("Gate 1")
    await expect(comment).toBeDisabled()
    await expect(click).toBeDisabled()
    await expect(sim.panel.locator(".sim-hit")).toHaveCount(0)
    sim.publishHierarchy("a", shifted)
    await expect(comment).toBeEnabled()
    await expect(selected).toContainText("Gate 1")
    await expect(group).toHaveAttribute("aria-expanded", "false")

    // If AX confirms the empty screen, the old targets really are gone.
    const pending = page.waitForRequest(/live-hierarchy\?.*after=a-tree-5\b/)
    sim.publishHierarchy("a", [app])
    await pending
    await expect(comment).toBeDisabled()
    sim.heartbeat("a")
    await expect(selected).toHaveCount(0)
    await expect(group).toHaveCount(0)
    await expect(sim.tree.getByRole("treeitem", { name: /^Station/ })).toBeVisible()
  } finally {
    sim.stop()
  }
})
