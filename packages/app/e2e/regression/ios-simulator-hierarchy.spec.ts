import { dismissSimulatorError, expectSimulatorError } from "../utils/ios-toast"
import { expect, test, type Locator, type Page } from "@playwright/test"
import { IosReview } from "@opencode/schema/ios-review"
import {
  composerColors,
  mockIosReview,
  mockReviewPhones,
  openInspectActionTarget,
  mockTimetableCapture,
  mockViewHierarchy,
} from "../utils/ios-review"
import { holdRoute } from "../utils/app"
import { openSession } from "../utils/workspace"
import { installNativeVideo } from "../utils/ios-live-video"
import { mockKeyboardScroll, observeScrollPixels } from "../utils/ios-keyboard-scroll"

const content = [0, 0, 0, 0, 0]

const labelPath = [...content, 1, 0]

const titlePath = [...content, 3, 1]

const titleFrames: [number, number, number, number][] = [
  [27, 78, 46, 28],
  [31, 82, 38, 20],
  [36, 87, 28, 11],
  [36, 87, 28, 11],
  [36, 87, 28, 11],
]

const deepPath = [1, 0, 0, 1, 0, 2, 0, 0]

function element(
  path: number[],
  identifier: string,
  label: string,
  [x, y, width, height]: [number, number, number, number],
  role = "",
) {
  return { path, identifier, label, role, x, y, width, height }
}

async function openHierarchy(page: Page, extraRows = 0) {
  const sessionID = "ses_hierarchyfixture"
  const prompts: string[] = []

  const { editor } = await openSession(page, {
    name: "HierarchyFixture",
    seed: { panes: { [sessionID]: { review: true } } },
    onPrompt: ({ sessionID }) => prompts.push(sessionID),
  })

  const image = await mockReviewPhones(page)

  // Full AX captures can omit roles, repeat the button title on a child, and expose each SwiftUI modifier separately.
  const elements = [
    element([0], "", "Demo", [0, 0, 100, 200]),
    element([...content, 0], "demo.badge", "Badge", [2, 12, 30, 15]),
    element([...content, 0, 0], "", "Badge", [4, 15, 22, 9]),
    element([...content, 1], "demo.sibling", "Review", [2, 30, 30, 15]),
    element(labelPath, "", "Review", [4, 33, 21, 9]),
    ...titleFrames.map((frame, i) => element([...content, 3, i], "demo.title", i === 4 ? "SwiftUI review" : "", frame)),
    element([...content, 4, 0], "demo.action", "More", [2, 118, 26, 14], "Button"),
    element([...content, 4, 1], "demo.action", "More", [40, 118, 26, 14], "Button"),
    element([...content, 4, 2], "demo.link", "More", [2, 140, 26, 14], "Link"),
    ...Array.from({ length: extraRows }, (_, i) => element([0, i + 1], "", "Row " + i, [0, i, 10, 1])),
    element(deepPath, "fixture.deep.element", "Nested indicator", [16, 2, 9, 4], "StaticText"),
  ]

  await page.route("**/ios-simulator/snapshot?*", (route) =>
    route.fulfill({ json: { image, width: 100, height: 200, hierarchyKind: "full", elements } }),
  )
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const hierarchy = panel.getByRole("region", { name: "View hierarchy" })
  const tree = hierarchy.getByRole("tree", { name: "View hierarchy" })
  const filter = hierarchy.getByRole("textbox", { name: "Filter by name, identifier or source file" })

  return { panel, hierarchy, tree, filter, editor, prompts, sessionID }
}

test("the focused hierarchy preserves each raw accessibility target through search, keyboard selection and a review", async ({
  page,
}) => {
  const { panel, hierarchy, tree, filter, editor, prompts, sessionID } = await openHierarchy(page)
  const viewport = panel.getByRole("region", { name: "Simulator image viewport" })
  const properties = panel.getByRole("region", { name: "Properties", exact: true })
  const row = (path: number[]) => tree.locator('[role="treeitem"][data-node-key="root/' + path.join("/") + '"]')
  const all = hierarchy.getByRole("button", { name: "Show all nodes", exact: true })
  const focused = hierarchy.getByRole("button", { name: "Show focused hierarchy", exact: true })
  const group = tree.getByRole("treeitem", { name: "SwiftUI review 5", exact: true })
  await focused.click()
  await expect(all).toBeVisible()
  await expect(row([...content, 0]).locator(".sim-node-identifier")).toHaveText("demo.badge")
  await expect(tree.getByRole("treeitem", { name: "Badge", exact: true })).toHaveCount(1)
  await expect(tree.getByRole("treeitem", { name: "Review", exact: true })).toHaveCount(1)
  await expect(tree.getByRole("treeitem", { name: "Container", exact: true })).toHaveCount(0)
  await expect(group).toHaveAttribute("aria-expanded", "false")
  await expect(group.locator(".sim-node-identifier")).toHaveText("demo.title")
  await expect(row(titlePath)).toHaveCount(0)

  const buttons = tree.getByRole("treeitem", { name: /^More Button/ })
  await expect(buttons).toHaveCount(2)
  await expect(buttons.locator(".sim-node-role")).toHaveText(["Button", "Button"])
  await expect(buttons.locator(".sim-node-path")).toHaveText(["#1 · 26 × 14 pt", "#2 · 26 × 14 pt"])
  await expect(tree.getByRole("treeitem", { name: "More Link", exact: true })).toHaveAccessibleDescription("demo.link")

  await all.click()
  await expect(focused).toBeVisible()
  await expect(tree.getByRole("treeitem", { name: "Badge", exact: true })).toHaveCount(2)
  await expect(row(labelPath)).toBeVisible()
  await expect(row(titlePath)).toBeVisible()
  await expect(row(content)).toHaveAccessibleName("Container")
  await focused.click()
  await expect(row(labelPath)).toHaveCount(0)
  await expect(row(deepPath)).toHaveCount(0)
  await tree.getByRole("treeitem", { name: "More Link", exact: true }).press("Enter")
  await filter.fill("fixture.deep.element")
  await expect(filter).toHaveValue("fixture.deep.element")
  await expect(row(deepPath)).toBeVisible()
  await expect(row(deepPath)).toHaveAccessibleName("Nested indicator StaticText")
  await expect(row(deepPath.slice(0, -1))).toBeVisible()
  await expect(row([...content, 0])).toHaveCount(0)
  await filter.fill("root/" + labelPath.join("/"))
  await expect(row(labelPath)).toBeVisible()
  await row(labelPath).press("Enter")
  await expect(row(labelPath)).toHaveAttribute("aria-selected", "true")
  await filter.fill("")
  await expect(row(labelPath)).toHaveAttribute("aria-selected", "true")
  await expect(viewport.getByRole("button", { name: "Review", exact: true, pressed: true })).toBeVisible()

  await group.focus()
  await group.press("ArrowRight")
  await expect(group).toHaveAttribute("aria-expanded", "true")
  await group.press("ArrowRight")
  const first = row([...content, 3, 0])
  await expect(first).toBeFocused()
  await first.press("ArrowDown")
  const member = row(titlePath)
  await expect(member).toBeFocused()
  await member.press("Enter")
  await expect(member).toHaveAttribute("aria-selected", "true")
  await expect(properties.getByRole("heading", { name: "demo.title", exact: true })).toBeVisible()
  const hit = viewport.getByRole("button", { name: "demo.title", exact: true, pressed: true })
  // The inner text occupies the center. The padded edge belongs to this specific modifier's original AX frame.
  await hit.click({ button: "right", position: { x: 2, y: 2 } })
  const comment = page.getByRole("dialog", { name: "Review comment", exact: true })
  const note = "Adjust only this title frame."
  await comment.getByRole("textbox", { name: "Review comment" }).fill(note)
  await comment.getByRole("button", { name: "Comment", exact: true }).click()
  const composer = page.locator('[data-component="composer"]').filter({ has: editor })
  const cards = composer.locator('[data-component="attachment-card"]')
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText(note)
  expect(prompts).toEqual([])
  const sent = page.waitForRequest("**/api/session/" + sessionID + "/prompt")
  await composer.getByRole("button", { name: "Send", exact: true }).click()
  const { metadata, text } = (await sent).postDataJSON()
  expect(metadata.comments).toHaveLength(1)
  const [draft] = IosReview.composerDrafts(metadata.comments)
  expect(draft).toMatchObject({
    note,
    identifier: "demo.title",
    udid: "a",
    accessibilityPath: { kind: "full", path: titlePath },
  })
  expect(JSON.parse(draft.properties!).ax).toMatchObject({
    path: titlePath,
    frame: { x: 31, y: 82, width: 38, height: 20 },
  })
  expect(text.split(note)).toHaveLength(2)
  await expect.poll(() => prompts).toEqual([sessionID])
  await expect(cards).toHaveCount(0)
})

for (const released of [true, false]) {
  test(`cold Inspect takes one immediate step when the arrow is ${released ? "released before calibration" : "held through calibration"}`, async ({
    page,
  }) => {
    const sim = await mockKeyboardScroll(page, { pointer: true })
    const lease = await holdRoute(page, "**/ios-simulator/frame?*mode=calibrated*")
    sim.deliver.resolve()
    const panel = page.getByRole("region", { name: "Simulator workspace" })

    try {
      await page.getByRole("button", { name: /^iOS Simulator/ }).click()
      await panel.getByRole("button", { name: "Line Chart", exact: true }).click()
      await lease.arrived
      await page.keyboard.down("ArrowDown")

      if (released) await page.keyboard.up("ArrowDown")
      await expect.poll(() => sim.actions.length).toBe(1)
      expect(sim.actions[0]).toMatchObject({ type: "swipe", durationMs: 400 })
      expect(sim.actions[0].fromY - sim.actions[0].toY).toBe(24)
      expect(sim.pointers).toHaveLength(0)
      const delivered = page.waitForResponse((response) => response.request() === lease.requests[0])
      lease.release()
      await (await delivered).finished()

      if (released) {
        await expect(panel.getByRole("button", { name: "Alphabet", exact: true })).toBeVisible()
        expect(sim.pointers).toHaveLength(0)
        await panel.locator(".sim-center").focus()
        await page.keyboard.down("ArrowUp")
      }

      await expect.poll(() => sim.pointers.some((packet) => packet.phase === "move")).toBe(true)
      await page.keyboard.up(released ? "ArrowUp" : "ArrowDown")
      await expect.poll(() => sim.pointers.at(-1)?.phase).toBe("up")
      const first = sim.pointers[0]
      const move = sim.pointers.find((packet) => packet.phase === "move")!
      expect(Math.sign(move.y - first.y)).toBe(released ? 1 : -1)
      expect(sim.pointers.filter((p) => p.phase === "scrollBegin")).toHaveLength(1)
      expect(sim.actions).toHaveLength(1)
    } finally {
      lease.release()
      await page.keyboard.up("ArrowDown")
      await page.keyboard.up("ArrowUp")
    }
  })
}

test("a calibrated pointer host without scrollBegin uses one legacy swipe", async ({ page }) => {
  const sim = await mockKeyboardScroll(page, { pointer: true, oldPointerHost: true })
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const calibrated = page.waitForResponse((r) => r.url().includes("mode=calibrated"))
  sim.deliver.resolve()
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  await panel.getByRole("button", { name: "Line Chart", exact: true }).click()
  await (await calibrated).finished()
  await page.keyboard.press("ArrowDown")
  await expect(panel.getByRole("button", { name: "Alphabet", exact: true })).toBeVisible()
  expect(sim.actions).toHaveLength(1)
  expect(sim.actions[0]).toMatchObject({ type: "swipe", durationMs: 400 })
  expect(sim.pointers).toHaveLength(0)
})

test("legacy Inspect scrolling skips a fixed button above the scroll view", async ({ page }) => {
  const sim = await mockKeyboardScroll(page)
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  sim.deliver.resolve()
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  await panel.getByRole("button", { name: "Fixed header", exact: true }).click()
  await page.keyboard.press("ArrowDown")
  await panel.getByRole("button", { name: "Alphabet", exact: true }).click()
  await page.keyboard.press("ArrowDown")
  await expect.poll(() => sim.actions.map((action) => action.fromY)).toEqual([expect.any(Number)])
  expect(sim.actions[0].fromY).toBeGreaterThan(62)
  expect(sim.pointers).toHaveLength(0)
})

test("Inspect moves a scroll-view button gesture into a neutral side margin", async ({ page }) => {
  const sim = await mockKeyboardScroll(page)
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  sim.deliver.resolve()
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  await panel.getByRole("button", { name: "Wide offer", exact: true }).click()
  await page.keyboard.press("ArrowDown")
  await expect.poll(() => sim.actions.length).toBe(1)
  const swipe = sim.actions[0]
  expect(swipe.fromX).toBe(swipe.toX)
  expect(swipe.fromX < 48 || swipe.fromX > 348).toBe(true)
  expect(swipe.fromY - swipe.toY).toBe(24)
})

for (const status of ["unavailable", "rejected"] as const) {
  test(`Inspect handles the ${status} first pointer contact without duplicating the scroll`, async ({ page }) => {
    const sim = await mockKeyboardScroll(page, { pointer: true, beginStatus: status })
    const panel = page.getByRole("region", { name: "Simulator workspace" })
    sim.deliver.resolve()
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    await panel.getByRole("button", { name: "Line Chart", exact: true }).click()
    const response = page.waitForResponse("**/ios-simulator/pointer")
    await page.keyboard.press("ArrowDown")
    await (await response).finished()

    if (status === "unavailable") {
      await expect(panel.getByRole("button", { name: "Alphabet", exact: true })).toBeVisible()
      expect(sim.actions).toHaveLength(1)
      expect(sim.actions[0]).toMatchObject({ type: "swipe", durationMs: 400 })
    } else {
      await expect(panel.getByRole("button", { name: "Line Chart", exact: true })).toBeVisible()
      expect(sim.actions).toHaveLength(0)
    }

    expect(sim.pointers.filter((packet) => packet.phase === "scrollBegin")).toHaveLength(1)
    expect(sim.pointers.filter((packet) => packet.phase === "move")).toHaveLength(0)
  })
}

for (const released of [false, true]) {
  test(`Inspect coalesces a queued reverse arrow when its key is ${released ? "released" : "still held"}`, async ({
    page,
  }) => {
    const ack = Promise.withResolvers<void>()
    const sim = await mockKeyboardScroll(page, { pointer: true, holdTerminal: ack.promise })
    sim.deliver.resolve()
    const panel = page.getByRole("region", { name: "Simulator workspace" })

    try {
      await page.getByRole("button", { name: /^iOS Simulator/ }).click()
      await panel.getByRole("button", { name: "Line Chart", exact: true }).click()
      await page.keyboard.down("ArrowDown")
      await expect.poll(() => sim.pointers.some((packet) => packet.phase === "move")).toBe(true)
      await page.keyboard.down("ArrowUp")
      await expect.poll(() => sim.pointers.at(-1)?.phase).toBe("up")
      await page.keyboard.up("ArrowDown")
      await page.keyboard.down("ArrowUp")

      if (released) await page.keyboard.up("ArrowUp")
      expect(sim.pointers.filter((packet) => packet.phase === "scrollBegin")).toHaveLength(1)
      ack.resolve()

      if (!released) {
        await expect
          .poll(() =>
            sim.pointers.some((packet) => packet.phase === "move" && packet.gesture !== sim.pointers[0].gesture),
          )
          .toBe(true)
        await page.keyboard.up("ArrowUp")
      }

      await expect(panel.getByRole("button", { name: "Alphabet", exact: true })).toBeVisible()
      const contacts = sim.pointers.filter((packet) => packet.phase === "scrollBegin")
      expect(contacts).toHaveLength(released ? 1 : 2)

      if (!released) {
        const moves = sim.pointers.filter((packet) => packet.gesture === contacts[1].gesture && packet.phase === "move")
        expect(moves[0].y).toBeGreaterThan(contacts[1].y)
      }

      expect(sim.actions).toHaveLength(0)
    } finally {
      ack.resolve()
      await page.keyboard.up("ArrowDown")
      await page.keyboard.up("ArrowUp")
    }
  })
}

for (const mode of ["Capture", "Live"]) {
  test(`Inspect crops only adjacent Shift selections into one review in ${mode}`, async ({ page }) => {
    const sim = await mockKeyboardScroll(page)
    const panel = page.getByRole("region", { name: "Simulator workspace" })
    const hit = (name: string) => panel.getByRole("button", { name, exact: true })
    sim.deliver.resolve()
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()

    if (mode === "Live") await hit("Watch live simulator").click()
    await hit("Line Chart").click()
    await page.keyboard.press("ArrowDown")
    await expect(panel.getByRole("img", { name: "Simulator screenshot" })).toHaveAttribute(
      "src",
      mode === "Live" ? sim.pictures[1].jpeg : sim.pictures[1].png,
    )

    // Alphabet and META are 24 pt tall with a 24 pt edge gap. Wide offer ends 177 pt above Alphabet.
    await hit("Wide offer").click()
    await hit("Alphabet").click({ modifiers: ["Shift"] })
    await hit("META").click({ modifiers: ["Shift"] })
    const selected = panel.getByRole("treeitem", { selected: true })
    const group = panel.locator(".sim-selection-group")
    await expect(selected).toHaveCount(3)
    await expect(group).toHaveCount(1)
    await expect(group).toBeVisible()
    const box = await group.boundingBox()

    if (!box) throw new Error("Missing selection overlay")

    for (const name of ["Alphabet", "META", "Wide offer"]) {
      const row = await hit(name).boundingBox()

      if (!row) throw new Error("Missing " + name)
      const x = row.x + row.width / 2
      const y = row.y + row.height / 2
      expect(x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height).toBe(name !== "Wide offer")
    }

    await hit("META").click({ modifiers: ["Shift"] })
    await expect(selected).toHaveCount(2)
    await expect(group).toHaveCount(0)
    await hit("META").click({ modifiers: ["Shift"] })
    await expect(selected).toHaveCount(3)
    await expect(group).toHaveCount(1)
    await hit("Add review comment").click()
    const dialog = page.getByRole("dialog", { name: "Review comment", exact: true })
    const crop = dialog.getByRole("img")
    await expect(crop).toHaveJSProperty("naturalWidth", 110)
    await expect(crop).toHaveJSProperty("naturalHeight", 72)

    const preview = await crop.evaluate((image: HTMLImageElement) => {
      const canvas = document.createElement("canvas")
      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight
      const context = canvas.getContext("2d")!
      context.drawImage(image, 0, 0)

      const ink = [0, 24, 48].map((y) =>
        context.getImageData(0, y, 110, 24).data.some((value, index) => index % 4 === 0 && value < 100),
      )

      return { src: image.src, ink }
    })

    expect(preview.ink).toEqual([true, false, true])
    await dialog.getByRole("textbox").fill("Compare the rows.")
    await dialog.getByRole("button", { name: "Comment", exact: true }).click()
    const cards = page.locator('[data-component="composer-attachments"] [data-component="attachment-card"]')
    await expect(cards).toHaveCount(1)
    await cards.click()
    const edit = page.getByRole("dialog", { name: "Edit review comment" })
    await expect(edit.getByRole("img")).toHaveAttribute("src", preview.src)
    expect(sim.actions).toHaveLength(1)
  })

  for (const surface of ["screen", "hierarchy", "screen with held hierarchy reads"]) {
    test(`Inspect rapidly selects and deselects on the ${surface} in ${mode}`, async ({ page }) => {
      const sim = await mockKeyboardScroll(page, { pointer: true })
      const panel = page.getByRole("region", { name: "Simulator workspace" })
      await page.getByRole("button", { name: /^iOS Simulator/ }).click()

      const header = panel.getByRole("button", { name: "Fixed header", exact: true })
      await expect(header).toBeVisible()

      // Allow the first tree through, then hold both cursor reads and click verification before either can confirm it.
      const read =
        surface === "screen with held hierarchy reads"
          ? await holdRoute(
              page,
              mode === "Live"
                ? /\/ios-simulator\/live-hierarchy\?[^#]*\b(?:after=|fresh=true)/
                : "**/ios-simulator/snapshot?*",
            )
          : undefined

      if (mode === "Live") await panel.getByRole("button", { name: "Watch live simulator" }).click()
      const selected = panel.getByRole("treeitem", { selected: true })
      await expect(header).toBeVisible()
      const target = surface === "hierarchy" ? panel.getByRole("treeitem", { name: /^Fixed header/ }) : header
      await target.hover()
      const box = await target.boundingBox()

      if (!box) throw new Error("Missing header")
      const x = box.x + box.width / 2
      const y = box.y + box.height / 2

      try {
        if (read && mode === "Capture") await panel.getByRole("button", { name: "Refresh", exact: true }).click()

        if (read) await read.arrived

        for (const details of [
          [1, 1, 1, 1],
          [1, 2, 3, 4],
        ]) {
          const counts: number[] = []

          for (const clickCount of details) {
            // mouse.click with a higher count emits an entire burst. Send exactly one event at each detail.
            if (clickCount === 1) await page.mouse.click(x, y, { clickCount })
            else {
              await page.mouse.down({ clickCount })
              await page.mouse.up({ clickCount })
            }

            counts.push(await selected.count())
          }

          expect(counts).toEqual([1, 0, 1, 0])
        }
      } finally {
        read?.release()
      }

      await expect(header).toHaveAttribute("aria-pressed", "false")
      await expect(selected).toHaveCount(0)
      await header.click()
      const offer = panel.getByRole("button", { name: "Wide offer", exact: true })
      await offer.click({ modifiers: ["Shift"] })
      await expect(selected).toHaveCount(2)
      await offer.click({ modifiers: ["Shift"] })
      await expect(selected).toHaveCount(1)
      await expect(header).toHaveAttribute("aria-pressed", "true")
      expect(sim.actions).toEqual([])
      expect(sim.pointers).toEqual([])
    })
  }

  test(`Inspect selects multiple elements with Shift in ${mode}`, async ({ page }) => {
    const sim = await mockKeyboardScroll(page, { pointer: true })
    const panel = page.getByRole("region", { name: "Simulator workspace" })
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()

    if (mode === "Live") await panel.getByRole("button", { name: "Watch live simulator" }).click()
    const header = panel.getByRole("button", { name: "Fixed header", exact: true })
    const offer = panel.getByRole("button", { name: "Wide offer", exact: true })
    const selected = panel.getByRole("treeitem", { selected: true })
    await header.click()
    await offer.click({ modifiers: ["Shift"] })
    await expect(selected).toHaveCount(2)
    await expect(header).toHaveAttribute("aria-pressed", "true")
    await expect(offer).toHaveAttribute("aria-pressed", "true")
    await selected.filter({ hasText: "Wide offer" }).click({ modifiers: ["Shift"] })
    await expect(selected).toHaveCount(1)
    await expect(header).toHaveAttribute("aria-pressed", "true")
    await offer.click({ modifiers: ["Shift"] })
    await expect(selected).toHaveCount(2)
    await header.click()
    await expect(selected).toHaveCount(1)
    await expect(header).toHaveAttribute("aria-pressed", "false")
    await expect(offer).toHaveAttribute("aria-pressed", "true")
    await offer.click()
    await expect(selected).toHaveCount(0)
    expect(sim.actions).toEqual([])
    expect(sim.pointers).toEqual([])
  })
}

test("Live accepts the latest selection during Refresh without enabling old targets", async ({ page }) => {
  const sim = await mockKeyboardScroll(page, { pointer: true })
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  await panel.getByRole("button", { name: "Watch live simulator" }).click()
  const header = panel.getByRole("button", { name: "Fixed header", exact: true })
  const offer = panel.getByRole("button", { name: "Wide offer", exact: true })
  await expect(header).toBeVisible()
  const bounds = await offer.boundingBox()

  if (!bounds) throw new Error("Missing offer")
  const fresh = await holdRoute(page, /\/ios-simulator\/live-hierarchy\?[^#]*\bfresh=true\b/)

  try {
    await panel.getByRole("button", { name: "Refresh elements", exact: true }).click()
    await fresh.arrived
    await expect(panel.locator(".sim-hit")).toHaveCount(0)
    await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
    await expect.poll(() => fresh.requests.length).toBe(2)
    await expect(panel.locator(".sim-hit")).toHaveCount(0)
  } finally {
    fresh.release()
  }

  await expect(panel.getByRole("heading", { name: "Wide offer", exact: true })).toBeVisible()
  expect(sim.actions).toEqual([])
  expect(sim.pointers).toEqual([])
})

test("Inspect can select and deselect a stationary header during unrelated animation after scrolling", async ({
  page,
}) => {
  await installNativeVideo(page)
  const sim = await mockKeyboardScroll(page, { pointer: true, coast: true })
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const image = panel.getByRole("img", { name: "Simulator screenshot" })
  sim.deliver.resolve()
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  await panel.getByRole("button", { name: "Watch live simulator", exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__nativeVideo.ready)).toBe(true)
  await page.evaluate(({ image, size }) => window.__nativeVideo.send(image, size), {
    image: sim.pictures[0].jpeg,
    size: sim.size,
  })
  await panel.getByRole("button", { name: "Line Chart", exact: true }).hover()
  const box = await image.boundingBox()

  if (!box) throw new Error("Missing screen")
  const x = box.x + (box.width * 40) / 402
  await page.mouse.move(x, box.y + (box.height * 407) / 874)
  await panel.locator(".sim-center").focus()
  await page.keyboard.press("ArrowDown")
  await expect.poll(() => sim.pointers.at(-1)?.phase).toBe("up")
  const frames = [await sim.publishCoast(1), await sim.publishCoast(9)]

  const stop = await page.evaluateHandle(
    ({ frames, size }) => {
      let n = 0
      const timer = setInterval(() => window.__nativeVideo.send(frames[++n % 2], size), 30)

      return () => clearInterval(timer)
    },
    { frames, size: sim.size },
  )

  try {
    for (const src of frames) await expect(image).toHaveAttribute("src", src)
    const title = panel.getByRole("heading", { name: "Fixed header", exact: true })
    const y = box.y + (box.height * 32) / 874
    await page.mouse.click(x, y)
    await expect(title).toBeVisible()
    await expect(panel.getByRole("button", { name: "Add review comment" })).toBeDisabled()
    await expect(panel.locator(".sim-hit")).toHaveCount(0)
    const selected = panel.getByRole("treeitem", { selected: true })
    await panel.getByRole("treeitem", { name: /^Wide offer/ }).click({ modifiers: ["Shift"] })
    await expect(selected).toHaveCount(2)
    await expect(panel.getByRole("heading", { name: "Wide offer", exact: true })).toBeVisible()
    await page.mouse.click(x, y)
    await expect(title).toHaveCount(0)
    await expect(selected).toHaveCount(1)
    await expect(selected).toContainText("Wide offer")
    await selected.click()
    await expect(selected).toHaveCount(0)
    expect(sim.actions).toEqual([])
  } finally {
    await stop.evaluate((dispose) => dispose())
  }
})

test("Live withholds stale measured rows while the viewport coasts after keyup", async ({ page }) => {
  await installNativeVideo(page)
  const sim = await mockKeyboardScroll(page, { pointer: true, coast: true })
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const image = panel.getByRole("img", { name: "Simulator screenshot" })
  sim.deliver.resolve()
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  await panel.getByRole("button", { name: "Watch live simulator", exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__nativeVideo.ready)).toBe(true)
  await page.evaluate(({ image, size }) => window.__nativeVideo.send(image, size), {
    image: sim.pictures[0].jpeg,
    size: sim.size,
  })
  await expect(panel.getByRole("button", { name: "Line Chart", exact: true })).toBeVisible()
  const bounds = await image.boundingBox()

  if (!bounds) throw new Error("Missing simulator viewport")
  await page.mouse.move(bounds.x + (bounds.width * 40) / 402, bounds.y + (bounds.height * 407) / 874)
  await panel.locator(".sim-center").focus()
  const monitor = await observeScrollPixels(panel, "stock")

  try {
    await page.keyboard.press("ArrowDown")
    await expect.poll(() => sim.pointers.at(-1)?.phase).toBe("up")

    for (let i = 0; i < 12; i++) {
      const frame = await sim.publishCoast(i)
      await expect(image).toHaveAttribute("src", frame)
    }

    await expect.poll(() => monitor.evaluate((m) => m.read().distinct)).toBeGreaterThanOrEqual(8)
    expect((await monitor.evaluate((m) => m.read())).wrong).toBe(0)
    const frames = [await sim.publishCoast(12), await sim.publishCoast(0)]

    const animation = await page.evaluateHandle(
      ({ frames, size }) => {
        let i = 0
        const timer = setInterval(() => window.__nativeVideo.send(frames[++i % 2], size), 40)

        return () => clearInterval(timer)
      },
      { frames, size: sim.size },
    )

    try {
      await expect.poll(() => monitor.evaluate((m) => m.read().colors)).toBe(2)
      await expect(panel.getByRole("button", { name: "Alphabet", exact: true })).toBeVisible()
    } finally {
      await animation.evaluate((stop) => stop())
    }
  } finally {
    await monitor.evaluate((m) => m.stop())
  }
})

for (const phase of ["scrollBegin", "move"] as const) {
  test(`leaving Inspect during unacknowledged keyboard ${phase} ends its contact`, async ({ page }) => {
    const ack = Promise.withResolvers<void>()

    const sim = await mockKeyboardScroll(page, {
      pointer: true,
      ...(phase === "move" ? { holdMove: ack.promise } : { holdBegin: ack.promise }),
    })

    const panel = page.getByRole("region", { name: "Simulator workspace" })

    try {
      await page.getByRole("button", { name: /^iOS Simulator/ }).click()
      await panel.getByRole("button", { name: "Line Chart", exact: true }).click()
      await page.keyboard.down("ArrowDown")
      await expect.poll(() => sim.pointers.at(-1)?.phase).toBe(phase)
      await page.keyboard.up("ArrowDown")
      await panel.getByRole("button", { name: "Interact", exact: true }).click()
      ack.resolve()
      await expect.poll(() => sim.pointers.at(-1)?.phase).toMatch(/^(up|cancel)$/)
      expect(sim.pointers.filter((packet) => packet.phase === "move")).toHaveLength(phase === "move" ? 1 : 0)
      expect(new Set(sim.pointers.map((packet) => packet.gesture)).size).toBe(1)
      expect(sim.actions).toHaveLength(0)
    } finally {
      ack.resolve()
      sim.deliver.resolve()
      await page.keyboard.up("ArrowDown")
    }
  })
}

for (const mode of ["Capture", "Live"] as const) {
  test(`holding one arrow advances calibrated Inspect pixels until keyup in ${mode}`, async ({ page }) => {
    const simulator = await mockKeyboardScroll(page, { pointer: true })
    const panel = page.getByRole("region", { name: "Simulator workspace" })
    const image = panel.getByRole("img", { name: "Simulator screenshot" })
    const chart = panel.getByRole("button", { name: "Line Chart", exact: true })

    await page.getByRole("button", { name: /^iOS Simulator/ }).click()

    if (mode === "Live") await panel.getByRole("button", { name: "Watch live simulator", exact: true }).click()
    await chart.click()
    await expect(panel.getByRole("heading", { name: "Line Chart", exact: true })).toBeVisible()

    const monitor = await observeScrollPixels(panel, "chart")

    simulator.deliver.resolve()
    simulator.pauseMetadata()

    try {
      await page.keyboard.down("ArrowDown")
      await expect.poll(() => monitor.evaluate((m) => m.read().distinct)).toBeGreaterThanOrEqual(3)
      await expect(chart).toHaveCount(0)
      await page.keyboard.up("ArrowDown")
      await expect.poll(() => simulator.pointers.at(-1)?.phase).toBe("up")
      const length = simulator.pointers.length
      const first = simulator.pointers[0]
      expect(first.phase).toBe("scrollBegin")
      const moves = simulator.pointers.filter((p) => p.phase === "move" && p.gesture === first.gesture)
      expect(moves.length).toBeGreaterThan(1)
      expect(moves.every((p) => p.x === first.x && p.y <= first.y)).toBe(true)
      await expect(image).toBeVisible()
      await expect(chart).toHaveCount(0)
      simulator.metadata.resolve()
      await expect(panel.getByRole("button", { name: "Alphabet", exact: true })).toBeVisible()
      expect(simulator.pointers).toHaveLength(length)
      await panel.locator(".sim-center").focus()
      await page.keyboard.press("ArrowUp")
      await expect.poll(() => simulator.pointers.slice(length).at(-1)?.phase).toBe("up")
      const tap = simulator.pointers.slice(length)
      expect(tap[0].phase).toBe("scrollBegin")
      expect(tap.at(-1)?.phase).toBe("up")
      expect(tap.slice(1, -1).every((packet) => packet.phase === "move")).toBe(true)
      expect(tap.at(-1)!.y - tap[0].y).toBe(24)
      expect(simulator.actions).toHaveLength(0)
    } finally {
      simulator.metadata.resolve()
      await page.keyboard.up("ArrowDown")
      await monitor.evaluate((m) => m.stop())
    }
  })

  test(`keyboard scrolling keeps the image visible and drops stale chart hits on stock rows in ${mode}`, async ({
    page,
  }) => {
    const { size, stocks, pictures, actions, deliver, metadata, reading, pauseMetadata } =
      await mockKeyboardScroll(page)

    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    const panel = page.getByRole("region", { name: "Simulator workspace" })

    if (mode === "Live") await panel.getByRole("button", { name: "Watch live simulator", exact: true }).click()
    const image = panel.getByRole("img", { name: "Simulator screenshot" })
    const chart = panel.getByRole("button", { name: "Line Chart", exact: true })
    const properties = panel.getByRole("region", { name: "Properties", exact: true })
    const encoding = mode === "Live" ? "jpeg" : "png"
    await expect(image).toHaveAttribute("src", pictures[0][encoding])
    await chart.click()
    await expect(properties.getByRole("heading", { name: "Line Chart", exact: true })).toBeVisible()
    const inspect = panel.getByRole("button", { name: "Inspect", exact: true })
    const box = await image.boundingBox()

    if (!box) throw new Error("Missing simulator image")

    const point = (x: number, y: number) => ({
      x: box.x + (box.width * x) / size.width,
      y: box.y + (box.height * y) / size.height,
    })

    async function pressAndWaitForAck(key: string) {
      const received = page.waitForResponse(
        (response) => new URL(response.url()).pathname.endsWith("/ios-simulator/action") && response.ok(),
      )

      await page.keyboard.press(key)
      await (await received).finished()
    }

    const sample = await panel.evaluateHandle((el) => {
      let blank = 0
      let frames = 0
      let timer = 0

      function paint() {
        frames++
        const pictures = el.querySelectorAll<HTMLImageElement>('img[alt="Simulator screenshot"]')

        if (
          ![...pictures].some(
            (img) => img.complete && img.naturalWidth && img.getBoundingClientRect().width && img.checkVisibility(),
          )
        )
          blank++
        timer = requestAnimationFrame(paint)
      }

      paint()

      return () => {
        cancelAnimationFrame(timer)

        return { blank, frames }
      }
    })

    try {
      pauseMetadata()
      await page.keyboard.down("ArrowDown")
      await expect.poll(() => actions.length).toBe(1)

      for (let i = 0; i < 5; i++) await page.keyboard.down("ArrowDown")
      await page.keyboard.up("ArrowDown")
      await expect
        .poll(() => image.getAttribute("src").then((src) => [pictures[0].jpeg, pictures[0].png].includes(src ?? "")))
        .toBe(true)
      await expect(image).toBeVisible()
      expect(actions).toHaveLength(1)
      const swipe = actions[0]
      expect(swipe.type).toBe("swipe")
      expect(swipe.durationMs).toBeGreaterThanOrEqual(400)
      expect(swipe.fromX).toBe(swipe.toX)
      expect(swipe.fromY - swipe.toY).toBeGreaterThan(0)
      expect(swipe.fromY - swipe.toY).toBeLessThanOrEqual(24)
      expect([swipe.fromY, swipe.toY].every((y) => y >= 62 && y < 786)).toBe(true)
      deliver.resolve()
      await expect
        .poll(() => image.getAttribute("src").then((src) => [pictures[1].jpeg, pictures[1].png].includes(src ?? "")))
        .toBe(true)
      await expect(inspect).toHaveAttribute("aria-pressed", "true")
      await expect(chart).toHaveCount(0)
      await expect(page.getByText("Loading simulator…", { exact: true })).toHaveCount(0)
      await expect(image).toBeVisible()
      await reading
      await pressAndWaitForAck("ArrowDown")
      await expect.poll(() => actions.length).toBe(2)
      expect(actions[1]).toEqual(swipe)
      const padding = point(200, 410)
      await page.mouse.click(padding.x, padding.y)
      await expect(
        properties
          .getByRole("button", { name: "Click selected element", exact: true })
          .filter({ visible: true })
          .and(panel.locator("button:enabled")),
      ).toHaveCount(0)
      const center = point(170, 590)
      await page.mouse.move(center.x, center.y)
      // The selected chart disappeared. Scrolling must still reach the nested carousel under the pointer.
      await pressAndWaitForAck("ArrowRight")
      await expect.poll(() => actions.length).toBe(3)
      const nested = actions[2]
      expect(nested.type).toBe("swipe")
      expect(nested.durationMs).toBeGreaterThanOrEqual(400)
      expect(nested.fromX - nested.toX).toBeGreaterThan(0)
      expect(nested.fromX - nested.toX).toBeLessThanOrEqual(24)
      expect(nested.fromY).toBe(nested.toY)
      expect(nested.fromY).toBeGreaterThanOrEqual(560)
      expect(nested.fromY).toBeLessThan(622)
      expect([nested.fromX, nested.toX].every((x) => x >= 30 && x < 350)).toBe(true)
      await expect(chart).toHaveCount(0)
    } finally {
      deliver.resolve()
      metadata.resolve()
    }

    await expect(panel.getByRole("button", { name: "Alphabet", exact: true })).toBeVisible()
    const observed = await sample.evaluate((stop) => stop())
    expect(observed.frames).toBeGreaterThan(1)
    expect(observed.blank).toBe(0)
    const padding = point(200, 410)
    await page.mouse.move(padding.x, padding.y)
    await expect
      .poll(() =>
        page.evaluate(
          ({ x, y }) => document.elementFromPoint(x, y)?.closest(".sim-hit")?.getAttribute("aria-label"),
          padding,
        ),
      )
      .not.toBe("Line Chart")
    await expect(chart).toHaveCount(0)
    await expect(panel.getByRole("button", { name: "Alphabet", exact: true })).toBeVisible()
    await pressAndWaitForAck("ArrowLeft")
    await expect.poll(() => actions.length).toBe(4)
    expect(actions[3].toX - actions[3].fromX).toBeGreaterThan(0)
    expect(actions[3].toY).toBe(actions[3].fromY)
    await expect(panel.getByRole("button", { name: "Alphabet", exact: true })).toBeVisible()
    const feed = point(200, 410)
    await page.mouse.move(feed.x, feed.y)
    await pressAndWaitForAck("ArrowUp")
    await expect.poll(() => actions.length).toBe(5)
    expect(actions[4].toY - actions[4].fromY).toBeGreaterThan(0)
    expect(actions[4].toX).toBe(actions[4].fromX)
    await expect(panel.getByRole("button", { name: "Alphabet", exact: true })).toBeVisible()

    for (const [i, name] of stocks.entries()) {
      const stock = point(60, 407 + i * 48)
      await page.mouse.click(stock.x, stock.y)
      await expect(properties.getByRole("heading", { name, exact: true })).toBeVisible()
    }

    const sliver = point(200, 72)
    await page.mouse.click(sliver.x, sliver.y)
    await expect(properties.getByRole("heading", { name: "Chart host", exact: true })).toBeVisible()
  })
}

test("Live waits for the displayed stock pixels before enabling the refreshed hierarchy's hit targets", async ({
  page,
}) => {
  const { deliver, pixels, pictures } = await mockKeyboardScroll(page, { delayLivePixels: true })
  deliver.resolve()
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  await panel.getByRole("button", { name: "Watch live simulator", exact: true }).click()
  const image = panel.getByRole("img", { name: "Simulator screenshot" })
  const chart = panel.getByRole("button", { name: "Line Chart", exact: true })
  const stock = panel.getByRole("button", { name: "Alphabet", exact: true })
  await expect(image).toHaveAttribute("src", pictures[0].jpeg)
  await chart.click()

  const settled = page.waitForRequest((request) => {
    const url = new URL(request.url())

    return url.pathname.endsWith("/ios-simulator/live-hierarchy") && url.searchParams.get("after") === "stocks"
  })

  try {
    await page.keyboard.press("ArrowDown")
    await settled
    await expect(image).toHaveAttribute("src", pictures[0].jpeg)
    await expect(image).toBeVisible()
    await expect(chart).toHaveCount(0)
    await expect(stock).toHaveCount(0)
  } finally {
    pixels.resolve()
  }

  await expect(image).toHaveAttribute("src", pictures[1].jpeg)
  await stock.click()
  await expect(
    panel
      .getByRole("region", { name: "Properties", exact: true })
      .getByRole("heading", { name: "Alphabet", exact: true }),
  ).toBeVisible()
})

test("Inspect can scroll again after a background Capture hierarchy read fails", async ({ page }) => {
  const { actions, deliver, pictures } = await mockKeyboardScroll(page, {
    rejectFirstRefresh: true,
  })

  deliver.resolve()
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const image = panel.getByRole("img", { name: "Simulator screenshot" })
  const chart = panel.getByRole("button", { name: "Line Chart", exact: true })
  await chart.focus()
  await expect(chart).toHaveAttribute("aria-pressed", "false")

  const failed = page.waitForResponse(
    (response) => new URL(response.url()).pathname.endsWith("/ios-simulator/snapshot") && response.status() === 503,
  )

  await page.keyboard.press("ArrowDown")
  await failed
  await expect(image).toHaveAttribute("src", pictures[1].jpeg)
  await expect(chart).toHaveCount(0)
  await page.keyboard.press("ArrowDown")
  await expect.poll(() => actions.length).toBe(2)
  await expect(panel.getByRole("button", { name: "Alphabet", exact: true })).toBeVisible()
})

test("Inspect keeps arrow navigation in the hierarchy and filter and validates a separate selected click", async ({
  page,
}) => {
  const { actions, panel, tree, target, properties } = await openInspectActionTarget(page)
  const filter = panel.getByRole("textbox", { name: "Filter by name, identifier or source file" })
  await filter.fill("Reserve")
  await filter.press("ArrowLeft")
  await expect(filter).toBeFocused()
  await filter.fill("")
  const row = tree.getByRole("treeitem", { name: /^Reserve/ })
  await row.press("ArrowDown")
  await expect(row).not.toBeFocused()
  const hit = panel.locator(".sim-hit").and(panel.getByRole("button", { name: "Reserve", exact: true }))
  await hit.focus()
  await page.keyboard.press("Alt+ArrowRight")
  await page.keyboard.press("Shift+ArrowLeft")
  await properties.getByRole("button", { name: "Add review comment", exact: true }).click()
  const dialog = page.getByRole("dialog", { name: "Review comment", exact: true })
  const input = dialog.getByRole("textbox", { name: "Review comment" })
  await input.fill("Market")
  await input.press("ArrowLeft")
  await expect(input).toBeFocused()
  await input.press("X")
  await expect(input).toHaveValue("MarkeXt")
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(properties.getByRole("button", { name: /^Scroll (up|down|left|right)$/ })).toHaveCount(0)
  target.x = 40
  target.y = 85
  await properties.getByRole("button", { name: "Click selected element", exact: true }).click()
  await expect(tree.getByRole("treeitem", { name: /^Updates 1/ })).toBeVisible()
  expect(actions).toEqual([{ type: "tap", x: target.x + target.width / 2, y: target.y + target.height / 2 }])
})

test("Inspect guards the selected action when fresh geometry belongs to a replacement", async ({ page }) => {
  const { actions, target, tree, panel, properties } = await openInspectActionTarget(page)
  const refresh = await holdRoute(page, "**/ios-simulator/snapshot?*")

  try {
    await properties.getByRole("button", { name: "Click selected element", exact: true }).click()
    await refresh.arrived
    expect(actions).toEqual([])
    target.label = "Departed"
  } finally {
    refresh.release()
  }

  await expect(tree.getByRole("treeitem", { name: /Departed/ })).toBeVisible()
  await expect(properties.getByRole("heading", { name: "Reserve", exact: true })).toHaveCount(0)
  await expect(panel.getByRole("button", { name: "Inspect", exact: true })).toHaveAttribute("aria-pressed", "true")
  expect(actions).toEqual([])
})

test("Interact keeps the filtered hierarchy and selected properties until the simulator changes", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 620 })
  const { panel, hierarchy, tree, filter } = await openHierarchy(page, 80)
  const properties = panel.getByRole("region", { name: "Properties", exact: true })
  const selected = tree.getByRole("treeitem", { name: /^Row 24\b/ })
  const detail = properties.getByRole("heading", { name: "Row 24", exact: true })

  const bounds = properties
    .getByRole("region", { name: "Element details", exact: true })
    .locator(":scope > section")
    .filter({ has: page.getByRole("heading", { name: "Bounds", exact: true }) })
    .getByRole("definition")

  const port = hierarchy.locator(".sim-tree-scroll")
  await filter.fill("Row")
  await selected.click()
  await expect(selected).toHaveAttribute("aria-selected", "true")
  await expect(detail).toBeVisible()
  await expect(bounds).toHaveText(["0 pt", "24 pt", "10 pt", "1 pt"])
  await expect.poll(() => port.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  const treeTop = await port.evaluate((el) => el.scrollTop)
  await properties.evaluate((el) => el.scrollTo({ top: 160, behavior: "instant" }))
  await expect.poll(() => properties.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  const propertiesTop = await properties.evaluate((el) => el.scrollTop)
  await panel.getByRole("button", { name: "Interact", exact: true }).click()
  await expect(panel.getByRole("region", { name: "Control simulator screen" })).toBeVisible()
  await expect(filter).toHaveValue("Row")
  await expect(selected).toHaveAttribute("aria-selected", "true")
  await expect(detail).toBeVisible()
  await expect(bounds).toHaveText(["0 pt", "24 pt", "10 pt", "1 pt"])
  await expect(port).toHaveJSProperty("scrollTop", treeTop)
  await expect(properties).toHaveJSProperty("scrollTop", propertiesTop)

  const held = await holdRoute(page, /\/ios-simulator\/(?:frame|snapshot)\?/)

  try {
    const device = panel.getByRole("button", { name: /^Simulator device/ })
    await device.click()
    await page.getByRole("option", { name: "Phone B", exact: true }).click()
    await expect(device).toContainText("Phone B")
    await expect.poll(() => held.requests.some((r) => new URL(r.url()).searchParams.get("udid") === "b")).toBe(true)
    await expect(selected).toHaveCount(0)
    await expect(detail).toHaveCount(0)
  } finally {
    held.release()
  }
})

test("Inspect publishes the complete hierarchy together and retries a failed capture without showing quick rows", async ({
  page,
}) => {
  await openSession(page, { name: "Trail", seed: { panes: { ses_trail: { review: true } } } })
  await mockReviewPhones(page)
  await mockIosReview(page, "ses_trail")

  const images = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = 100
    canvas.height = 200
    const ctx = canvas.getContext("2d")!
    ctx.fillStyle = "white"
    ctx.fillRect(0, 0, 100, 200)
    ctx.fillStyle = "#245780"
    ctx.fillText("Trail map", 12, 20)
    ctx.fillText("Routes", 12, 54)
    ctx.fillText("Guide", 12, 104)
    ctx.fillText("Trail status", 12, 153)
    const quick = canvas.toDataURL()
    ctx.fillRect(8, 111, 68, 2)

    return { quick, full: canvas.toDataURL() }
  })

  const root = element([], "", "Trail map", [0, 0, 100, 200], "AXApplication")
  const routes = element([0], "fixture.routes", "Routes", [8, 36, 78, 26], "AXButton")
  const guide = element([1], "fixture.guide", "Guide", [8, 84, 78, 30], "AXButton")
  const status = element([2], "fixture.status", "Trail status", [8, 140, 60, 20], "AXStaticText")
  const quick = [root, routes, guide, status]

  const full = [
    element([0], "", "Trail map", [0, 0, 100, 200]),
    element([0, 1, 0], "fixture.region", "Map controls", [4, 30, 90, 96]),
    { ...routes, path: [0, 1, 0, 0], role: "" },
    element([0, 1, 0, 1], "", "", [6, 74, 84, 44]),
    { ...guide, path: [0, 1, 0, 1, 3], role: "" },
    element([0, 2], "fixture.other", "Guide", [5, 156, 62, 20]),
    { ...status, path: [0, 4], role: "" },
  ]

  const requests: string[] = []
  const release = Promise.withResolvers<void>()
  await page.route("**/ios-simulator/snapshot?*", async (route) => {
    const params = new URL(route.request().url()).searchParams
    const detail = params.get("detail")
    requests.push(params.get("udid") + "/" + detail)

    if (detail === "full" && requests.length === 1) await release.promise

    if (detail === "full" && requests.length === 2) {
      return route.fulfill({ status: 503, json: { message: "Detailed inspection temporarily unavailable" } })
    }

    const snapshot =
      detail === "quick"
        ? { image: images.quick, hierarchyKind: "accessibility", elements: quick }
        : { image: images.full, hierarchyKind: "full", elements: full }

    return route.fulfill({ json: { ...snapshot, width: 100, height: 200 } })
  })

  try {
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    const panel = page.getByRole("region", { name: "Simulator workspace" })
    const hierarchy = panel.getByRole("region", { name: "View hierarchy" })
    const viewport = panel.getByRole("region", { name: "Simulator image viewport" })
    const image = viewport.getByRole("img", { name: "Simulator screenshot" })
    const properties = panel.getByRole("region", { name: "Properties", exact: true })
    const rows = hierarchy.getByRole("treeitem")
    const parent = hierarchy.getByRole("treeitem", { name: "Map controls", exact: true })
    const statusRow = hierarchy.getByRole("treeitem", { name: /^Trail status(?: AXStaticText)?$/ })
    await expect.poll(() => requests).toEqual(["a/full"])
    await expect(image).toHaveAttribute("src", /^data:image\/jpeg;base64,/)
    await expect(rows).toHaveCount(0)
    await expect(viewport.getByRole("button", { name: "Routes", exact: true })).toHaveCount(0)
    release.resolve()
    await expect(parent).toBeVisible()
    await expect(image).toHaveAttribute("src", images.full)
    await expect(statusRow).toHaveCount(1)
    const wrapper = hierarchy.locator('[role="treeitem"][data-node-key="root/0/1/0/1"]')
    await expect(wrapper).toBeVisible()
    await expect(hierarchy.getByRole("button", { name: "Show focused hierarchy", exact: true })).toBeEnabled()
    const measuredKeys = full.map((element) => "root/" + element.path.join("/"))
    expect(await rows.evaluateAll((items) => items.map((row) => row.getAttribute("data-node-key")))).toEqual(
      expect.arrayContaining(measuredKeys),
    )
    const guideRow = hierarchy.locator('[role="treeitem"][data-node-key="root/0/1/0/1/3"]')
    await guideRow.click()
    const selected = hierarchy.getByRole("treeitem", { selected: true })
    await expect(selected).toHaveAttribute("data-node-key", "root/0/1/0/1/3")
    await expect(selected).toHaveAccessibleDescription("fixture.guide")
    await expect(viewport.getByRole("button", { name: "Guide", exact: true, pressed: true })).toBeVisible()
    expect(requests).toEqual(["a/full"])
    await panel.getByRole("button", { name: "Refresh", exact: true }).click()
    const retry = panel.getByRole("button", { name: "Retry full hierarchy", exact: true })
    await expect(retry).toBeEnabled()
    await expectSimulatorError(panel, "Detailed inspection temporarily unavailable")
    await expect(selected).toHaveAccessibleDescription("fixture.guide")
    await expect(image).toHaveAttribute("src", images.full)
    expect(requests).toEqual(["a/full", "a/full"])
    await retry.click()
    await expect(retry).toHaveCount(0)
    await expect(selected).toHaveAttribute("data-node-key", "root/0/1/0/1/3")
    await selected.hover()
    const outline = viewport.locator(".sim-parent-outline")
    await expect(outline).toBeVisible()
    const outlinedParent = await outline.boundingBox()
    await expect(wrapper).toHaveAccessibleName("Container")
    await wrapper.press("Enter")
    await expect(wrapper).toHaveAttribute("aria-selected", "true")
    const selectedHit = viewport.getByRole("button", { name: "Container", exact: true, pressed: true })
    await expect(selectedHit).toBeVisible()
    expect(await selectedHit.boundingBox()).toEqual(outlinedParent)

    const bounds = properties
      .getByRole("region", { name: "Element details", exact: true })
      .locator(":scope > section")
      .filter({ has: page.getByRole("heading", { name: "Bounds", exact: true }) })

    await expect(bounds.getByRole("definition")).toHaveText(["6 pt", "74 pt", "84 pt", "44 pt"])
    expect(requests).toEqual(["a/full", "a/full", "a/full"])
  } finally {
    release.resolve()
  }
})

test("keyboard navigation survives a folded AX label disappearing and a whitespace-only filter", async ({ page }) => {
  const { panel, hierarchy, tree, filter } = await openHierarchy(page)
  await hierarchy.getByRole("button", { name: "Show focused hierarchy", exact: true }).click()
  const child = tree.locator('[data-node-key="root/0/0/0/0/0/0/0"]')
  const review = tree.getByRole("treeitem", { name: "Review", exact: true })
  const group = tree.getByRole("treeitem", { name: "SwiftUI review 5", exact: true })
  await expect(review).toBeVisible()
  await expect(child).toHaveCount(0)
  const image = await panel.getByRole("img", { name: "Simulator screenshot" }).boundingBox()

  if (!image) throw new Error("Missing simulator screenshot")
  // The label is smaller than its control. Select it on the image to reveal its original tree row.
  await page.mouse.click(image.x + (15 * image.width) / 100, image.y + (19 * image.height) / 200)
  await expect(child).toHaveAttribute("aria-selected", "true")
  await child.focus()
  await page.keyboard.press("ArrowDown")
  await expect(review).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(review).toHaveAttribute("aria-selected", "true")
  await expect(child).toHaveCount(0)
  // Dispatch to the page so the test never refocuses a replacement row on the user's behalf.
  await page.keyboard.press("ArrowDown")
  await expect(group).toBeFocused()

  await filter.fill("   ")
  await group.focus()
  await page.keyboard.press("ArrowRight")
  await expect(group).toHaveAttribute("aria-expanded", "true")
  await page.keyboard.press("ArrowLeft")
  await expect(group).toHaveAttribute("aria-expanded", "false")
})

for (const theme of ["light", "dark"] as const) {
  test(`the ${theme} hierarchy filter has gutters in a narrow desktop pane and the mobile drawer`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 1280, height: 850 })
    await page.emulateMedia({ colorScheme: theme })
    const { panel, hierarchy, tree, filter, editor } = await openHierarchy(page)
    const colors = await composerColors(editor)

    const field = hierarchy
      .locator('[data-slot="input-wrapper"]')
      .filter({ has: page.getByRole("textbox", { name: "Filter by name, identifier or source file" }) })

    async function checkGutters(view: "desktop" | "drawer") {
      await expect(tree.getByRole("treeitem", { name: "Demo", exact: true })).toBeVisible()
      await expect(field).toBeInViewport()
      const side = await hierarchy.boundingBox()
      const box = await field.boundingBox()

      if (!side || !box) throw new Error("Missing visible hierarchy search field")
      expect(box.x - side.x).toBeGreaterThanOrEqual(10)
      expect(side.x + side.width - box.x - box.width).toBeGreaterThanOrEqual(10)
      await expect(filter).toHaveAttribute("placeholder", "Filter elements")
      await expect(field).toHaveCSS("background-color", colors.background)
      await expect(filter).toHaveCSS("color", colors.text)
      expect(await filter.evaluate((el) => getComputedStyle(el, "::placeholder").color)).toBe(colors.placeholder)
      await hierarchy.screenshot({ path: info.outputPath(view + "-" + theme + ".png") })
    }

    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", theme)
    await expect(panel.getByRole("region", { name: "Properties", exact: true })).toBeVisible()
    await checkGutters("desktop")
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole("tab", { name: "More...", exact: true }).click()
    await page
      .getByRole("dialog", { name: "More options" })
      .getByRole("button", { name: /^iOS Simulator/ })
      .click()
    await panel.getByRole("button", { name: "Hierarchy", exact: true }).click()
    await expect(panel.getByRole("region", { name: "Properties", exact: true })).toBeHidden()
    await checkGutters("drawer")
  })
}

for (const view of ["desktop", "drawer"] as const) {
  test(`scrolled hierarchy rows stay outside the focused filter in the ${view}`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1280, height: 850 })
    const { panel, hierarchy, tree, filter } = await openHierarchy(page, view === "desktop" ? 260 : 60)

    if (view === "drawer") {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.getByRole("tab", { name: "More...", exact: true }).click()
      await page
        .getByRole("dialog", { name: "More options" })
        .getByRole("button", { name: /^iOS Simulator/ })
        .click()
      await panel.getByRole("button", { name: "Hierarchy", exact: true }).click()
    }

    const row = tree.getByRole("treeitem").first()
    await expect(row).toBeVisible()
    await filter.focus()
    const start = (await row.boundingBox())!
    const field = (await filter.boundingBox())!
    await page.mouse.move(field.x + field.width / 2, start.y + 48)
    await page.mouse.wheel(0, 180)
    await expect.poll(async () => start.y - (await row.boundingBox())!.y).toBeGreaterThan(100)
    await expect(filter).toBeFocused()
    await hierarchy.screenshot({ path: info.outputPath("scrolled-filter.png") })

    const hits = await filter.evaluate((input) => {
      const box = input.getBoundingClientRect()
      const pane = input.closest('[role="region"], section, aside')!.getBoundingClientRect()
      const rows = new Set<string>()

      for (let y = Math.ceil(box.top); y < box.bottom; y++) {
        for (let x = Math.ceil(pane.left); x < pane.right; x++) {
          const hit = document.elementFromPoint(x, y)?.closest('[role="treeitem"]')

          if (hit) rows.add(hit.textContent ?? "")
        }
      }

      return [...rows]
    })

    expect(hits).toEqual([])

    if (view === "desktop") {
      await row.focus()
      await page.keyboard.press("End")
      const last = tree.getByRole("treeitem", { name: /Nested indicator/ })
      await expect(last).toBeFocused()
      await expect(last).toBeInViewport({ ratio: 1 })
      await page.keyboard.press("Home")
      await expect(row).toBeFocused()
      expect((await row.boundingBox())!.y).toBeGreaterThan(field.y + field.height)
    }
  })
}

async function openLayerWorkspace(page: Page, mobile = false) {
  const sessionID = "ses_viewlayers"
  const prompts: string[] = []

  const { editor } = await openSession(page, {
    name: "ViewLayers",
    seed: { panes: { [sessionID]: { review: true } } },
    onPrompt: ({ sessionID }) => prompts.push(sessionID),
  })

  await mockIosReview(page, sessionID)
  const fixture = await mockViewHierarchy(page, sessionID)

  if (mobile) await page.getByRole("tab", { name: "More...", exact: true }).click()

  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const viewport = panel.getByRole("region", { name: "Simulator image viewport" })
  const properties = panel.getByRole("region", { name: "Properties", exact: true })
  const hierarchy = panel.getByRole("region", { name: "View hierarchy", exact: true })
  const toggle = panel.getByRole("button", { name: "3D View Hierarchy", exact: true })
  const stage = panel.getByRole("region", { name: "3D view hierarchy", exact: true })
  const comment = page.getByRole("dialog", { name: "Review comment", exact: true })
  const composer = page.locator('[data-component="composer"]').filter({ has: editor })
  const cards = composer.locator('[data-component="attachment-card"]')
  await expect(viewport.getByRole("img", { name: "Simulator screenshot" })).toHaveAttribute(
    "src",
    fixture.images.screen,
  )

  return {
    ...fixture,
    sessionID,
    prompts,
    panel,
    viewport,
    properties,
    hierarchy,
    toggle,
    stage,
    comment,
    composer,
    cards,
  }
}

test("selecting Photos keeps review explicit and its SDK actions readable in a narrow Properties pane", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const { viewport, properties, comment, cards, prompts, lookups, bundleId } = await openLayerWorkspace(page)
  const photo = viewport.getByRole("button", { name: "Photos", exact: true })
  await photo.click()
  await expect(properties.getByRole("heading", { name: "Photos", exact: true })).toBeVisible()
  await expect(photo).toHaveAttribute("aria-pressed", "true")

  // Compare the edge with its adjacent fill on the fixture's uniform background.
  async function edgeContrast() {
    const screenshot = await photo.screenshot()

    return page.evaluate(
      async (source) => {
        const image = new Image()
        image.src = source
        await image.decode()
        const canvas = document.createElement("canvas")
        canvas.width = image.naturalWidth
        canvas.height = image.naturalHeight
        const context = canvas.getContext("2d")!
        context.drawImage(image, 0, 0)
        const { data } = context.getImageData(0, Math.floor(canvas.height / 2), 6, 1)

        const luminance = Array.from({ length: 6 }, (_, i) => {
          const [r, g, b] = Array.from(data.subarray(i * 4, i * 4 + 3), (byte) => {
            const channel = byte / 255

            return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
          })

          return 0.2126 * r + 0.7152 * g + 0.0722 * b
        })

        return (Math.max(...luminance) + 0.05) / (Math.min(...luminance) + 0.05)
      },
      "data:image/png;base64," + screenshot.toString("base64"),
    )
  }

  await photo.hover()
  expect(await edgeContrast()).toBeGreaterThanOrEqual(3)
  await properties.getByRole("heading", { name: "Photos", exact: true }).hover()
  expect(await edgeContrast()).toBeGreaterThanOrEqual(3)
  await expect(photo).toHaveAttribute("aria-pressed", "true")
  await photo.hover()
  expect(await edgeContrast()).toBeGreaterThanOrEqual(3)
  await expect(comment).toHaveCount(0)
  await expect(cards).toHaveCount(0)
  await properties.getByText("Choose instrumented app", { exact: true }).click()
  const bundle = properties.getByLabel("App bundle ID")
  const saved = properties.getByRole("button", { name: /Find constraints and source.*Saved SDK capture/ })
  const fresh = properties.getByRole("button", { name: "Request fresh SDK capture", exact: true })
  await expect(bundle).toHaveValue("")
  await expect(saved).toBeDisabled()
  await expect(fresh).toBeDisabled()
  await page.evaluate(() => document.fonts.ready.then(() => undefined))

  for (const [width, min, max] of [
    [1050, 160, 174],
    [1300, 215, 235],
    [1750, 305, 320],
  ]) {
    await page.setViewportSize({ width, height: 900 })
    await expect
      .poll(async () => {
        const box = await properties.boundingBox()

        return !!box && box.width >= min && box.width <= max
      })
      .toBe(true)
    await fresh.scrollIntoViewIfNeeded()

    const bounds = await Promise.all(
      [saved, fresh].map((button) =>
        button.evaluate((el) => {
          const box = el.getBoundingClientRect()
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
          const text: DOMRect[] = []

          while (walker.nextNode()) {
            if (!walker.currentNode.textContent?.trim()) continue
            const range = document.createRange()
            range.selectNodeContents(walker.currentNode)
            text.push(...range.getClientRects())
          }

          return {
            left: box.left,
            right: box.right,
            top: box.top,
            bottom: box.bottom,
            spill: text.map((rect) =>
              Math.max(box.left - rect.left, rect.right - box.right, box.top - rect.top, rect.bottom - box.bottom),
            ),
          }
        }),
      ),
    )

    const pane = (await properties.boundingBox())!

    for (const action of bounds) {
      expect(action.spill.length).toBeGreaterThan(0)
      expect(Math.max(...action.spill)).toBeLessThanOrEqual(1)
      expect(action.left).toBeGreaterThanOrEqual(pane.x)
      expect(action.right).toBeLessThanOrEqual(pane.x + pane.width)
    }

    const [a, b] = bounds
    expect(a.bottom <= b.top || a.right <= b.left || b.bottom <= a.top || b.right <= a.left).toBe(true)
    expect(await properties.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)

    if (width === 1050) await page.screenshot({ path: info.outputPath("photos-narrow.png") })
  }

  expect(lookups).toHaveLength(0)
  await bundle.fill(bundleId)
  await saved.click()
  await expect(properties.getByText("Saved SDK capture · 2026-11-29T10:01:00Z")).toBeVisible()
  await fresh.click()
  await expect(properties.getByText("Fresh SDK capture · 2026-11-29T10:02:00Z")).toBeVisible()
  expect(lookups.map((query) => [query.get("identifier"), query.get("capture")])).toEqual([
    ["Photos", null],
    ["Photos", "fresh"],
  ])
  await bundle.fill(" ")
  await expect(saved).toBeDisabled()
  await expect(fresh).toBeDisabled()
  await properties.getByRole("button", { name: "Add review comment", exact: true }).click()
  await expect(comment.getByRole("textbox", { name: "Review comment", exact: true })).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(comment).toHaveCount(0)
  await photo.click({ button: "right" })
  await expect(comment.getByRole("textbox", { name: "Review comment", exact: true })).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(comment).toHaveCount(0)
  await expect(cards).toHaveCount(0)
  expect(prompts).toEqual([])
})

async function center(locator: Locator) {
  const box = await locator.boundingBox()

  if (!box) throw new Error("Missing projected layer")

  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

type FacePoint = [index: number, u: number, v: number]

// With a straight-on camera or a purely horizontal orbit, local x/y fractions map to the projected box.
async function facePixels(stage: Locator, probes: FacePoint[], path: string) {
  const points = await stage.evaluate((el, probes) => {
    const origin = el.getBoundingClientRect()

    return probes.map(([index, u, v]) => {
      const face = el.querySelector(`.sim-vd-plane[data-index="${index}"]`)

      if (!face) throw new Error(`Layer ${index} is missing`)
      const box = face.getBoundingClientRect()

      return { x: Math.floor(box.x - origin.x + u * box.width), y: Math.floor(box.y - origin.y + v * box.height) }
    })
  }, probes)

  const png = await stage.screenshot({ path, scale: "css" })

  return stage.page().evaluate(
    async ({ image, points }) => {
      const bitmap = new Image()
      bitmap.src = image
      await bitmap.decode()
      const canvas = document.createElement("canvas")
      canvas.width = bitmap.naturalWidth
      canvas.height = bitmap.naturalHeight
      const ctx = canvas.getContext("2d")!
      ctx.drawImage(bitmap, 0, 0)

      function rgb(x: number, y: number) {
        if (x < 0 || x >= canvas.width || y < 0 || y >= canvas.height)
          throw new Error(`Point outside stage: ${x}, ${y}`)
        const bytes = ctx.getImageData(x, y, 1, 1).data

        return "#" + Array.from(bytes.subarray(0, 3), (byte) => byte.toString(16).padStart(2, "0")).join("")
      }

      return { samples: points.map((p) => rgb(p.x, p.y)), background: rgb(6, 6) }
    },
    { image: "data:image/png;base64," + png.toString("base64"), points },
  )
}

test("3D accessibility contents carry the captured button, ink and badge on their own planes", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1700, height: 1000 })
  const sessionID = "ses_timetable"
  const prompts: string[] = []

  const { editor } = await openSession(page, {
    name: "Timetable",
    seed: { panes: { [sessionID]: { review: true } } },
    onPrompt: ({ sessionID }) => prompts.push(sessionID),
  })

  await mockIosReview(page, sessionID)
  const { colors, elements, image } = await mockTimetableCapture(page)
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  await expect(panel.getByRole("img", { name: "Simulator screenshot" })).toHaveAttribute("src", image)
  await panel.getByRole("button", { name: "3D View Hierarchy", exact: true }).click()
  const stage = panel.getByRole("region", { name: "3D view hierarchy", exact: true })
  const mode = panel.getByRole("combobox", { name: "Display mode" })
  await mode.selectOption({ label: "Contents" })
  const button = stage.locator('.sim-vd-plane[data-index="3"]')
  const card = stage.locator('.sim-vd-plane[data-index="0"]')
  await expect(button).toBeVisible()
  await expect(stage.locator('[data-texture="true"]')).toHaveCount(0)

  function at(index: number, x: number, y: number): FacePoint {
    const box = elements[index]

    return [index, (x - box.x) / box.width, (y - box.y) / box.height]
  }

  const fill = at(3, 82, 119),
    letter = at(3, 51, 129),
    badge = at(4, 111, 141)

  const coveredCorner = at(3, 111, 141)
  const paint = [fill, letter, badge, at(0, 110, 52), at(0, 8, 220)]
  const palette = [colors.button, colors.ink, colors.badge, colors.card, colors.screen]
  const underlying = [0, 1, 2].map((i) => at(i, 82, 119))
  const sample = (points: FacePoint[], name: string) => facePixels(stage, points, info.outputPath(name + ".png"))
  // The screenshot is solid card color across the coincident transparent groups' left edge.
  const edge = [17.5, 18, 18.5].map((x) => at(0, x, 100))
  const straight = await sample([...paint, coveredCorner, ...edge], "straight")
  expect(straight.samples).toEqual([...palette, colors.badge, ...edge.map(() => colors.card)])
  await expect(
    panel.getByRole("status").filter({ hasText: "Visible screen pixels on accessibility bounds" }),
  ).toBeVisible()

  const depth = panel.getByRole("slider", { name: "Maximum depth" })
  await depth.press("ArrowLeft")
  await expect(button).toHaveCount(0)
  const flatSlice = await sample([at(0, 82, 119), at(0, 111, 141), at(0, 110, 52)], "straight-clipped")
  expect(flatSlice.samples).toEqual([flatSlice.background, flatSlice.background, colors.card])
  await depth.press("End")
  await expect(button).toBeVisible()

  await panel.getByRole("slider", { name: "Layer spacing" }).press("End")
  const mid = await center(stage)
  await page.mouse.move(mid.x - 75, mid.y)
  await page.mouse.down()
  await page.mouse.move(mid.x + 75, mid.y, { steps: 5 })
  await page.mouse.up()
  await expect
    .poll(async () => {
      const a = await card.boundingBox(),
        b = await button.boundingBox()

      return !!a && !!b && b.x > a.x + a.width
    })
    .toBe(true)

  for (const display of ["Contents", "Contents and wireframe", "Wireframe"]) {
    await mode.selectOption({ label: display })
    const { samples, background } = await sample([...paint, coveredCorner, ...underlying], display)
    const visible = display === "Wireframe" ? paint.map(() => background) : palette
    expect(samples, display).toEqual([...visible, background, ...underlying.map(() => background)])
  }

  await mode.selectOption({ label: "Contents" })
  await page.screenshot({ path: info.outputPath("exploded-workspace.png") })
  await depth.press("ArrowLeft")
  await expect(button).toHaveCount(0)
  const clipped = await sample([at(0, 110, 52), ...underlying], "clipped")
  expect(clipped.samples).toEqual([colors.card, ...underlying.map(() => clipped.background)])

  await depth.press("End")
  const row = panel.getByRole("treeitem", { name: "Reserve Button", exact: true })
  await row.click()
  await panel.getByRole("button", { name: "Focus subtree", exact: true }).click()
  await expect(stage.locator('.sim-vd-plane[data-index="4"]')).toHaveCount(0)
  await expect(row).toHaveAttribute("aria-selected", "true")
  const focused = await sample([fill, letter, coveredCorner], "focused")
  expect(focused.samples).toEqual([colors.button, colors.ink, focused.background])

  const point = await center(button)
  await page.mouse.click(point.x, point.y, { button: "right" })
  const popup = page.getByRole("dialog", { name: "Review comment", exact: true })
  const note = "Increase the contrast of Reserve."
  await popup.getByRole("textbox", { name: "Review comment" }).fill(note)
  await popup.getByRole("button", { name: "Comment", exact: true }).click()
  const composer = page.locator('[data-component="composer"]').filter({ has: editor })
  const notes = composer.locator('[data-component="attachment-card"]')
  await expect(notes).toHaveCount(1)
  expect(prompts).toEqual([])
  const sent = page.waitForRequest("**/api/session/" + sessionID + "/prompt")
  await composer.getByRole("button", { name: "Send", exact: true }).click()
  const { metadata, text } = (await sent).postDataJSON()
  expect(IosReview.composerDrafts(metadata.comments)).toMatchObject([
    {
      note,
      udid: "a",
      identifier: "fixture.reserve",
      accessibilityPath: { kind: "full", path: [0, 0, 0] },
      viewHierarchy: {
        kind: "accessibility",
        path: [0, 0, 0],
        parentPath: [0, 0],
        hierarchyKind: "full",
        frame: { x: 28, y: 110, width: 92, height: 38 },
        coordinateSpace: "screen-points",
      },
    },
  ])
  expect(text.split(note)).toHaveLength(2)
  await expect.poll(() => prompts).toEqual([sessionID])
  await expect(notes).toHaveCount(0)
})

test("3D accessibility slices survive a full-screen toolbar and stop at the collection viewport", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1700, height: 1000 })
  const sessionID = "ses_collection"
  await openSession(page, { name: "Collection", seed: { panes: { [sessionID]: { review: true } } } })
  await mockIosReview(page, sessionID)
  const { colors } = await mockTimetableCapture(page, true)
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  await panel.getByRole("button", { name: "3D View Hierarchy", exact: true }).click()
  const stage = panel.getByRole("region", { name: "3D view hierarchy", exact: true })
  await panel.getByRole("combobox", { name: "Display mode" }).selectOption({ label: "Contents" })
  await expect(stage.locator('.sim-vd-plane[data-index="4"]')).toBeVisible()
  await panel.getByRole("slider", { name: "Layer spacing" }).press("End")
  const mid = await center(stage)
  await page.mouse.move(mid.x - 50, mid.y)
  await page.mouse.down()
  await page.mouse.move(mid.x + 50, mid.y, { steps: 5 })
  await page.mouse.up()
  await stage.screenshot({ path: info.outputPath("collection-rotated.png") })
  const tree = panel.getByRole("tree", { name: "View hierarchy", exact: true })

  for (const [label, index, color] of [
    ["Available StaticText", 4, colors.badge],
    ["Trips Toolbar", 8, colors.ink],
  ] as const) {
    await tree.getByRole("treeitem", { name: label, exact: true }).click()
    await panel.getByRole("button", { name: "Focus subtree", exact: true }).click()
    await expect(stage.locator(".sim-vd-plane")).toHaveCount(1)
    const face = await facePixels(stage, [[index, 0.5, 0.5]], info.outputPath("collection-" + index + ".png"))
    expect(face.samples).toEqual([color])
    await panel.getByRole("button", { name: "Show entire hierarchy", exact: true }).click()
  }

  await tree.getByRole("treeitem", { name: "Reserve Button", exact: true }).click()
  await panel.getByRole("button", { name: "Focus subtree", exact: true }).click()
  await expect(stage.locator(".sim-vd-plane")).toHaveCount(1)

  const slice = await facePixels(
    stage,
    [
      [3, 0.8, 0.15],
      [3, 0.8, 0.85],
    ],
    info.outputPath("collection-clipped.png"),
  )

  expect(slice.samples).toEqual([colors.button, slice.background])
})

test("3D hierarchy picks overlapping runtime instances and sends only the reviewed layer's measured context", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1700, height: 1000 })

  const {
    viewport,
    properties,
    hierarchy,
    panel,
    stage,
    toggle,
    comment,
    composer,
    cards,
    prompts,
    sessionID,
    bundleId,
    scene,
    images,
    frame,
    backId,
    frontId,
    captures,
    lookups,
  } = await openLayerWorkspace(page)

  await viewport.getByRole("button", { name: "Review", exact: true }).click()
  await properties.getByText("Choose instrumented app", { exact: true }).click()
  await properties.getByLabel("App bundle ID").fill(bundleId)
  await properties.getByRole("button", { name: /Find constraints and source/ }).click()
  await expect(properties.getByText(/Saved SDK capture ·/)).toBeVisible()
  expect(captures).toHaveLength(0)
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-pressed", "true")
  const backIndex = scene.nodes.findIndex((node) => node.instanceId === backId)
  const frontIndex = scene.nodes.findIndex((node) => node.instanceId === frontId)
  const back = stage.locator(`[data-index="${backIndex}"]`)
  const front = stage.locator(`[data-index="${frontIndex}"]`)
  const backRow = hierarchy.getByRole("treeitem", { name: /Balance/ })
  const frontRow = hierarchy.getByRole("treeitem", { name: /Review/ })
  await expect(back.locator("img")).toHaveAttribute("src", images.back)
  await expect(front.locator("img")).toHaveAttribute("src", images.front)
  const native = await facePixels(stage, [[frontIndex, 0.8, 0.2]], info.outputPath("native-front.png"))
  expect(native.samples).toEqual(["#284f97"])
  await expect(panel.getByRole("status").filter({ hasText: "Captured view contents" })).toBeVisible()
  const spacing = panel.getByRole("slider", { name: "Layer spacing" })
  await spacing.press("End")
  await expect(spacing).toHaveValue("80")
  const pivot = await center(stage)
  await page.mouse.move(pivot.x - 55, pivot.y)
  await page.mouse.down()
  await page.mouse.move(pivot.x + 55, pivot.y, { steps: 5 })
  await page.mouse.up()

  const separated = await facePixels(
    stage,
    [
      [backIndex, 0.15, 0.2],
      [frontIndex, 0.8, 0.2],
    ],
    info.outputPath("native-separated.png"),
  )

  expect(separated.samples).toEqual(["#227966", "#284f97"])
  await panel.getByRole("button", { name: "Reset view", exact: true }).click()
  await spacing.press("Home")
  await expect(spacing).toHaveValue("0")

  const distance = async () => {
    const rear = await center(back)
    const forward = await center(front)

    return Math.hypot(forward.x - rear.x, forward.y - rear.y)
  }

  await expect.poll(distance).toBeLessThan(1)
  const overlap = await center(back)
  await page.mouse.click(overlap.x, overlap.y)
  await expect(frontRow).toHaveAttribute("aria-selected", "true")
  await expect(stage).toHaveAttribute("data-selected-index", String(frontIndex))
  await expect(properties.getByRole("heading", { name: "Review", exact: true })).toBeVisible()
  await expect.poll(() => lookups.at(-1)?.get("nativeInstanceId")).toBe(frontId)

  await backRow.click()
  await expect(stage).toHaveAttribute("data-selected-index", String(backIndex))
  await expect(back).toHaveAttribute("data-selected", "true")
  await expect(properties.getByRole("heading", { name: "Balance", exact: true })).toBeVisible()
  await expect.poll(() => lookups.at(-1)?.get("nativeInstanceId")).toBe(backId)

  const section = (name: string) =>
    properties.getByRole("heading", { name, exact: true }).locator("xpath=ancestor::section[1]")

  await expect(section("Screen frame")).toContainText("UIKit runtime · screen points")
  const measurements = section("Screen frame").locator("dd")
  await expect(measurements).toContainText(["30 pt", "102 pt", "100 pt", "52 pt"])
  await expect(section("Local bounds").locator("dd")).toHaveText(["0 pt", "0 pt", "100 pt", "52 pt"])
  const original = await measurements.allTextContents()
  const maxDepth = panel.getByRole("slider", { name: "Maximum depth" })
  await maxDepth.press("ArrowLeft")
  await expect(front).toHaveCount(0)
  await expect(back).toBeVisible()
  const transform = () => back.evaluate((el) => getComputedStyle(el).transform)
  const straight = await transform()
  const stageCenter = await center(stage)
  await page.mouse.move(stageCenter.x, stageCenter.y)
  await page.mouse.down()
  await page.mouse.move(stageCenter.x + 50, stageCenter.y - 20, { steps: 5 })
  await page.mouse.up()
  await expect.poll(transform).not.toBe(straight)
  const angled = await transform()
  await spacing.press("End")
  await expect.poll(transform).not.toBe(angled)
  await expect(backRow).toHaveAttribute("aria-selected", "true")
  await expect(properties.getByRole("heading", { name: "Balance", exact: true })).toBeVisible()
  await expect(measurements).toHaveText(original)
  await page.screenshot({ path: info.outputPath("native-hidden-front.png") })
  await maxDepth.press("End")
  await expect(front).toBeVisible()
  await expect.poll(distance).toBeGreaterThan(1)
  await page.screenshot({ path: info.outputPath("native-exploded-workspace.png") })
  await maxDepth.press("ArrowLeft")
  await expect(front).toHaveCount(0)
  const revealed = await center(back)
  await page.mouse.click(revealed.x, revealed.y, { button: "right" })
  const note = "Increase contrast for the Balance card behind Review."
  await comment.getByRole("textbox", { name: "Review comment", exact: true }).fill(note)
  await comment.getByRole("button", { name: "Comment", exact: true }).click()
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText(note)
  expect(prompts).toEqual([])
  await page.screenshot({ path: info.outputPath("native-review-draft.png") })
  const sent = page.waitForRequest("**/api/session/" + sessionID + "/prompt")
  await composer.getByRole("button", { name: "Send", exact: true }).click()
  const { metadata, text } = (await sent).postDataJSON()
  expect(metadata.comments).toHaveLength(1)
  const [draft] = IosReview.composerDrafts(metadata.comments)
  expect(draft).toMatchObject({
    note,
    viewHierarchy: {
      kind: "sdk",
      bundleId,
      buildId: scene.buildId,
      runtimeSessionId: scene.runtimeSessionId,
      instanceId: backId,
      path: [0, 0],
      coordinateSpace: "screen-points",
      frame,
      quad: scene.nodes[backIndex].quad,
      alpha: 0.75,
    },
  })
  expect(draft.viewHierarchy).not.toHaveProperty("texture")
  expect(text.split(note)).toHaveLength(2)
  expect(text).toContain("UIKit runtime path 0/0")
  expect(text).toContain("Screen frame (30, 102), 100 × 52 pt")
  expect(text).toContain(backId)
  expect(text).not.toContain(frontId)
  await expect.poll(() => prompts).toEqual([sessionID])
  await expect(cards).toHaveCount(0)
  await panel.getByRole("button", { name: "Interact", exact: true }).click()
  await expect(stage).toHaveCount(0)
})

test("mobile 3D inspection falls back to accessibility, reconnects to app layers, and returns to the 2D capture", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 })

  const {
    panel,
    stage,
    toggle,
    viewport,
    hierarchy,
    properties,
    scene,
    images,
    bundleId,
    frontId,
    connection,
    captures,
  } = await openLayerWorkspace(page, true)

  await toggle.click()
  await expect(stage).toBeInViewport()
  const summary = panel.getByText("Accessibility bounds", { exact: true })
  await expect(summary).toBeVisible()
  await expect(stage.locator(".sim-vd-reference")).toHaveAttribute("src", images.screen)
  await expect(stage.locator('[data-texture="true"]')).toHaveCount(0)
  expect(captures).toHaveLength(0)
  await summary.click()
  const form = panel.locator("form").filter({ has: page.getByRole("button", { name: "Capture app layers" }) })
  const capture = form.getByRole("button", { name: "Capture app layers", exact: true })
  await expect(capture).toBeDisabled()
  connection.available = false
  await form.getByLabel("App bundle ID").fill(bundleId)
  await capture.click()
  const toast = await expectSimulatorError(panel, "App layers unavailable")
  await expect(toast).toContainText("App is disconnected")
  await dismissSimulatorError(toast)
  await expect(stage.locator(".sim-vd-reference")).toHaveAttribute("src", images.screen)
  await panel.getByRole("button", { name: "Hierarchy", exact: true }).click()
  await hierarchy.getByRole("treeitem", { name: /Photos/ }).click()
  await panel.getByRole("button", { name: "Properties", exact: true }).click()
  await expect(properties.getByRole("heading", { name: "Photos", exact: true })).toBeVisible()
  await panel.getByRole("button", { name: "Properties", exact: true }).click()

  connection.available = true
  await capture.click()
  const native = panel.getByText("UIKit view layers", { exact: true })
  await expect(native).toBeVisible()
  await native.click()
  const frontIndex = scene.nodes.findIndex((node) => node.instanceId === frontId)
  await expect(stage.locator(`[data-index="${frontIndex}"] img`)).toHaveAttribute("src", images.front)
  expect(captures).toHaveLength(2)
  await panel.getByRole("button", { name: "Hierarchy", exact: true }).click()
  await hierarchy.getByRole("treeitem", { name: /Review/ }).click()
  await expect(stage).toHaveAttribute("data-selected-index", String(frontIndex))
  await panel.getByRole("button", { name: "Properties", exact: true }).click()
  await expect(properties.getByRole("heading", { name: "Review", exact: true })).toBeVisible()

  const identity = properties
    .getByRole("heading", { name: "View identity", exact: true })
    .locator("xpath=ancestor::section[1]")

  await expect(identity.getByText(frontId, { exact: true })).toBeVisible()
  await panel.getByRole("button", { name: "Properties", exact: true }).click()
  await expect(stage).toBeInViewport()
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: info.outputPath("native-mobile-workspace.png") })
  connection.available = false
  await native.click()
  await capture.click()
  await expect(summary).toBeVisible()
  await expectSimulatorError(panel, "App layers unavailable")
  await expect(stage.locator('[data-texture="true"]')).toHaveCount(0)
  await expect(stage.locator(".sim-vd-reference")).toHaveAttribute("src", images.screen)
  expect(captures).toHaveLength(3)
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-pressed", "false")
  await expect(stage).toHaveCount(0)
  await expect(viewport.getByRole("img", { name: "Simulator screenshot" })).toHaveAttribute("src", images.screen)
  await expect(viewport.getByRole("button", { name: "Photos", exact: true })).toBeVisible()
})

for (const mode of ["Capture", "Live"]) {
  for (const gesture of ["tap", "swipe"] as const) {
    test(`Inspect can select the new quote after a ${gesture} with the ${mode} hierarchy pending`, async ({ page }) => {
      const { actions, deliver, pictures } = await mockKeyboardScroll(page)
      deliver.resolve()
      await page.getByRole("button", { name: /^iOS Simulator/ }).click()
      const panel = page.getByRole("region", { name: "Simulator workspace" })
      const button = (name: string) => panel.getByRole("button", { name, exact: true })

      if (mode === "Live") await button("Watch live simulator").click()
      await expect(button("Line Chart")).toBeVisible()
      await button("Interact").click()
      const surface = panel.getByRole("region", { name: "Control simulator screen" })
      await expect(surface).toHaveAttribute("aria-disabled", "false")
      const image = panel.getByRole("img", { name: "Simulator screenshot" })

      const bounds = await image.boundingBox()

      if (!bounds) throw new Error("Missing Interact image")
      const x = bounds.x + bounds.width / 2
      const y = bounds.y + bounds.height / 2

      if (gesture === "tap") {
        const quick = page.waitForResponse(async (response) => {
          const url = new URL(response.url())

          if (!url.pathname.endsWith("/ios-simulator/snapshot") || url.searchParams.get("detail") !== "quick")
            return false

          return (await response.json()).image === pictures[1].png
        })

        await page.mouse.click(x, y)
        await expect(image).toHaveAttribute("src", pictures[1].jpeg)
        await quick
        await page.waitForResponse((response) => /\/ios-simulator\/(?:live-)?frame\?/.test(response.url()))
      } else {
        const ack = page.waitForResponse(
          (response) => new URL(response.url()).pathname.endsWith("/ios-simulator/action") && response.ok(),
        )

        await page.mouse.move(x, y)

        if (mode === "Capture") await page.mouse.wheel(0, 90)
        else {
          await page.mouse.down()
          await page.mouse.move(x, y - 50, { steps: 3 })
          await page.mouse.up()
        }

        await (await ack).finished()
      }

      const held = await holdRoute(
        page,
        mode === "Live" ? /\/ios-simulator\/live-hierarchy\?/ : /\/ios-simulator\/snapshot\?.*detail=full/,
      )

      try {
        await button("Inspect").click()
        await button("Alphabet").click()
        await expect(
          panel.getByRole("region", { name: "Properties" }).getByRole("heading", { name: "Alphabet", exact: true }),
        ).toBeVisible()
        await expect(button("Line Chart")).toHaveCount(0)
        await held.arrived
        await panel.locator(".sim-center").focus()
        await page.keyboard.press("ArrowDown")
        await expect.poll(() => actions.map((action) => action.type)).toEqual([gesture, "swipe"])
      } finally {
        held.release()
      }
    })
  }
}

test("Inspect finishes the Interact snapshot already in flight before the full hierarchy arrives", async ({ page }) => {
  const { pictures, deliver } = await mockKeyboardScroll(page)
  deliver.resolve()
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const button = (name: string) => panel.getByRole("button", { name, exact: true })
  await expect(button("Line Chart")).toBeVisible()
  const quick = await holdRoute(page, /\/ios-simulator\/snapshot\?.*detail=quick/)
  const full = await holdRoute(page, /\/ios-simulator\/snapshot\?.*detail=full/)

  try {
    await button("Interact").click()
    await expect(panel.getByRole("img", { name: "Simulator screenshot" })).toHaveAttribute("src", pictures[0].jpeg)
    await quick.arrived
    await button("Inspect").click()
    await full.arrived
    quick.release()
    await button("Line Chart").click()
    await expect(
      panel.getByRole("region", { name: "Properties" }).getByRole("heading", { name: "Line Chart", exact: true }),
    ).toBeVisible()
    expect(quick.requests).toHaveLength(1)
  } finally {
    quick.release()
    full.release()
  }
})
