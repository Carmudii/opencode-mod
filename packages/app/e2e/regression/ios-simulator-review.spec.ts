import { dismissSimulatorError, expectSimulatorError } from "../utils/ios-toast"
import { readFile, writeFile, mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { createHash } from "node:crypto"
import { expect, test, type Page } from "@playwright/test"
import type { PromptAttachment, SessionInboxInfo, SessionMessageInfo } from "@opencode/client/promise"
import { IosReview } from "@opencode/schema/ios-review"
import { timelinePresets } from "@opencode/session-ui/timeline/detail"
import {
  composerColors,
  expectSimulatorFieldColors,
  mockIosReview,
  mockReviewHome,
  mockReviewMedia,
  mockReviewPhones,
  mockTimetableCapture,
} from "../utils/ios-review"
import { assistantMessage, chooseUserMessageAction, setupTimeline, toolPart, userMessage } from "../utils/timeline"
import { fileNode, openSession, type WorkspaceInput } from "../utils/workspace"

for (const newTimeline of [false, true]) {
  test(`shows readable simulator review filters in the ${newTimeline ? "new" : "current"} timeline`, async ({
    page,
  }) => {
    const output = JSON.stringify({
      comments: [{ id: "badge", revision: 2, status: "OPEN", title: "Badge", target: "property:width" }],
    })
    const error = "This session's review comments could not be read."

    await setupTimeline(page, {
      settings: { newTimeline, timelineDetail: { ...timelinePresets[2].value, tools: { placement: "separate" } } },
      messages: [
        userMessage(),
        assistantMessage([
          toolPart("prt_unresolved", "ios_review_list", "completed", { unresolved: true }, { output }),
          toolPart("prt_all", "ios_review_list", "completed", { unresolved: false }),
          toolPart("prt_default", "ios_review_list", "completed", {}),
          toolPart("prt_error", "ios_review_list", "error", { unresolved: false }, { error }),
        ]),
      ],
    })

    for (const [id, filter] of [
      ["prt_unresolved", "Unresolved comments"],
      ["prt_all", "All comments"],
      ["prt_default", "All comments"],
    ]) {
      const row = page.locator(`[data-timeline-part-id="${id}"]`)
      await expect(row).toContainText("Simulator review")
      await expect(row.getByText(filter, { exact: true })).toBeVisible()
      await expect(row).not.toContainText(/unresolved\s*=/)
    }

    const result = page.locator('[data-timeline-part-id="prt_unresolved"]')
    await expect(result.getByText(output, { exact: true })).toBeHidden()
    await result.getByRole("button").click()
    await expect(result.getByText(output, { exact: true })).toBeVisible()
    await result.getByRole("button").click()
    await expect(result.getByText(output, { exact: true })).toBeHidden()

    const failure = page.locator('[data-timeline-part-id="prt_error"]')
    await expect(failure).toContainText("Simulator review")
    await failure.locator('[data-slot="collapsible-trigger"]').click()
    await expect(failure.locator('[data-slot="collapsible-content"]')).toContainText(error)
  })
}

test("revalidates mapped declarations and sends measured property, constraint and modifier targets in chat", async ({
  page,
}) => {
  const declaration = "let save = UIButton()\nsave.tag = 1"
  const original = "import UIKit\nclass Toolbar {}\n" + declaration + "\n"
  const sha = (text: string) => createHash("sha256").update(text).digest("hex")
  const workspaceFile = test.info().outputPath("workspace/Toolbar.swift")
  await mkdir(dirname(workspaceFile), { recursive: true })
  await writeFile(workspaceFile, original)
  const prompts: string[] = []
  const { editor } = await openSession(page, {
    onPrompt: ({ body }) => prompts.push(String(body.text)),
    name: "VisualReview",
    seed: { panes: { ses_visualreview: { review: true } } },
    fileList: (path) => (path ? [] : [fileNode("C:/OpenCode/VisualReview", "Toolbar.swift")]),
    fileContent: async () => ({
      type: "text",
      content: await readFile(workspaceFile, "utf8"),
    }),
  })
  await page.emulateMedia({ colorScheme: "dark" })
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "dark")
  const colors = await composerColors(editor)
  const draftText = "Keep this for a follow-up."
  await editor.fill(draftText)
  const cards = page.locator('[data-component="composer-attachments"] [data-component="attachment-card"]')
  const udid = "device-review"
  const bundleId = "com.example.review"
  await page.route("**/ios-simulator/devices", (route) =>
    route.fulfill({ json: { devices: [{ udid, name: "Review Phone" }] } }),
  )
  await page.route("**/ios-simulator/capabilities?*", (route) => route.fulfill({ json: { capabilities: {} } }))
  await page.route("**/ios-simulator/frame?*", (route) =>
    route.fulfill({
      json: {
        image: "data:image/jpeg;base64,/9j/2Q==",
        pixelWidth: 100,
        pixelHeight: 200,
        logicalWidth: 100,
        logicalHeight: 200,
        capturedAt: new Date().toISOString(),
      },
    }),
  )
  const width = 40
  await page.route("**/ios-simulator/snapshot?*", (route) =>
    route.fulfill({
      json: {
        image:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGQAAADICAAAAAA7VxsdAAAAKklEQVR4nO3BMQEAAADCoPVPbQlPoAAAAAAAAAAAAAAAAAAAAAAAAADgZ07oAAFuUb5aAAAAAElFTkSuQmCC",
        width: 100,
        height: 200,
        elements: [
          {
            identifier: "save",
            label: "Save",
            role: "Button",
            x: 2,
            y: 5,
            width,
            height: 20,
            path: [9, 8],
            attributes: { enabled: "true" },
          },
        ],
      },
    }),
  )
  await page.route("**/ios-simulator/source-map?*", (route) => {
    expect(Object.fromEntries(new URL(route.request().url()).searchParams)).toEqual({
      udid,
      bundleId,
      sessionID: "ses_visualreview",
      identifier: "save",
    })

    return route.fulfill({
      json: {
        previewEnabled: true,
        build: { id: "00000000-0000-0000-0000-000000000001" },
        runtimeSessionId: "00000000-0000-0000-0000-000000000002",
        screen: {
          width: 100,
          height: 200,
          interfaceOrientation: "portrait",
          contentSizeCategory: "large",
          userInterfaceStyle: "dark",
        },
        capturedAt: "2026-11-29T05:00:00Z",
        matches: [
          {
            className: "UIButton",
            path: [0, 0],
            frame: { x: 0, y: 0, width: 10, height: 10 },
            constraints: ["width == 10"],
          },
          {
            className: "UIButton",
            path: [0, 1],
            instanceId: "button-1",
            safeAreaFrame: { x: 1, y: 2, width: 98, height: 190 },
            frame: { x: 2, y: 5, width, height: 20 },
            constraints: [`width == ${width}`],
            properties: { "modifier:font": "body" },
            bindings: [
              {
                kind: "property",
                name: "width",
                verification: "exact",
                fingerprint: sha(declaration),
                source: {
                  file: "Toolbar.swift",
                  startLine: 3,
                  endLine: 4,
                  confidence: "exact",
                  evidenceKind: "fingerprint",
                  sha256: sha(original),
                  snippet: declaration,
                },
              },
              {
                kind: "constraint",
                name: "width",
                targetId: "edge1",
                fingerprint: "a".repeat(64),
                buildId: "build-1",
                verification: "relocated",
                source: {
                  file: "Toolbar.swift",
                  startLine: 3,
                  endLine: 4,
                  startColumn: 2,
                  endColumn: 12,
                  confidence: "relocated",
                  evidenceKind: "fingerprint",
                  sha256: "b".repeat(64),
                  snippet: "s".repeat(2500),
                  origin: { startLine: 1, endLine: 2, sha256: "c".repeat(64) },
                  repositoryPath: "Demo/Toolbar.swift",
                  gitHead: "d".repeat(40),
                  buildGitRevision: "e".repeat(40),
                },
              },
              { kind: "modifier", name: "font", verification: "unverified" },
            ],
            constraintDetails: [
              {
                id: "edge1",
                firstItem: "button-1",
                identifier: "saveWidth",
                firstAttribute: "width",
                secondAttribute: "none",
                relation: "equal",
                multiplier: 1,
                constant: width,
                priority: 1000,
                isActive: true,
              },
            ],
            source: { file: "Toolbar.swift", startLine: 2, endLine: 2, confidence: "heuristic" },
          },
        ],
      },
    })
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const viewport = page.getByRole("region", { name: "Simulator image viewport" })
  const component = viewport.getByRole("button", { name: "Save", exact: true })
  await component.click()
  const properties = page.getByRole("region", { name: "Properties", exact: true })
  await properties.getByText("Choose instrumented app", { exact: true }).click()
  await expectSimulatorFieldColors(properties.getByLabel("App bundle ID"), colors)
  await page.getByLabel("App bundle ID").fill(bundleId)
  await page.getByRole("button", { name: "Find constraints and source" }).click()
  const candidates = page.getByLabel("Mapped component")
  await expect(candidates).toHaveValue("")
  await expect(page.getByRole("button", { name: /Toolbar.swift:3/ })).toHaveCount(0)
  const popup = page.getByRole("dialog", { name: "Review comment" })
  const note = popup.getByRole("textbox", { name: "Review comment" })
  const save = popup.getByRole("button", { name: "Comment", exact: true })
  async function openComment() {
    await component.press("Shift+F10")
    await expect(note).toBeFocused()
    await popup.getByText("Target and criteria", { exact: true }).click()
  }
  await openComment()
  await note.fill("Increase tap target")
  await save.click()
  await expectSimulatorError(popup, "Choose a mapped component")
  await popup.getByLabel("Mapped component").selectOption("1")
  await page.keyboard.press("Escape")
  await properties.getByText("Layout guides and preview", { exact: true }).click()
  const guides = properties.getByRole("checkbox", { name: "Show layout guides" })
  await expect(properties.getByText("Temporary UIKit preview")).toBeVisible()
  await guides.focus()
  await guides.press("Space")
  await expect(guides).toBeChecked()
  await expect(page.locator(".sim-safe-guide")).toHaveCount(1)
  await guides.press("Space")
  await expect(guides).not.toBeChecked()
  await expect(page.locator(".sim-safe-guide")).toHaveCount(0)
  await openComment()
  await note.fill("Increase tap target")
  const target = popup.getByLabel("Comment target")
  await target.selectOption("property:width")
  await page.getByLabel("Expected value type").selectOption("number")
  await expectSimulatorFieldColors(popup.getByLabel("Expected value", { exact: true }), colors)
  await expectSimulatorFieldColors(popup.getByLabel("Numeric tolerance"), colors)
  await page.getByLabel("Expected value", { exact: true }).fill("64")
  await page.getByLabel("Numeric tolerance").fill("1")
  await save.click()
  await expect(popup).toBeHidden()
  await openComment()
  await target.selectOption("constraint:saveWidth:constant")
  await expect(page.locator(".sim-constraint-guide text")).toHaveText("width = 40 pt @1000")
  await page.getByLabel("Expected value type").selectOption("none")
  await page.getByLabel("Include this source range in the comment").press("Space")
  await note.fill("Update layout constraint")
  await save.click()
  await expect(popup).toBeHidden()
  await openComment()
  await target.selectOption({ value: "modifier:font" })
  await expect(page.locator(".sim-constraint-guide")).toHaveCount(0)
  await expect(page.getByLabel("Include this source range in the comment")).toHaveCount(0)
  await page.getByLabel("Expected value type").selectOption("text")
  await page.getByLabel("Expected value", { exact: true }).fill("headline")
  await note.fill("Use headline typography")
  await save.click()
  await expect(cards).toHaveCount(3)
  const jump = properties.getByRole("button", { name: "Toolbar.swift:3–4 (exact)" })
  await jump.click()
  await expect(page.locator('[data-line="3"][data-selected-line]').first()).toBeVisible()
  await expect(page.locator('[data-line="4"][data-selected-line]').first()).toBeVisible()
  await page.getByRole("tab", { name: "iOS Simulator" }).click()
  const row = page.getByRole("region", { name: "View hierarchy" }).getByRole("treeitem", { name: "Save Button" })
  await expect(row).toBeVisible()

  if ((await row.getAttribute("aria-selected")) !== "true") await row.click()
  await expect(row).toHaveAttribute("aria-selected", "true")
  await properties.getByLabel("Mapped component").selectOption("1")
  for (const invalid of [
    original + declaration + "\n",
    original.replace(declaration, "let unrelated = true"),
    original.replace(declaration, "// " + declaration),
  ]) {
    await writeFile(workspaceFile, invalid)
    const read = page.waitForResponse(
      (response) => response.url().includes("Toolbar.swift") && response.request().method() === "GET",
    )
    await jump.click()
    await read
    const toast = await expectSimulatorError(properties, "Source is outdated")
    await dismissSimulatorError(toast)
    await expect(page.getByRole("tab", { name: "iOS Simulator" })).toHaveAttribute("aria-selected", "true")
  }
  await writeFile(workspaceFile, "// inserted line\n" + original)
  await jump.press("Enter")
  await expect(page.getByRole("tab", { name: "Toolbar.swift" })).toHaveAttribute("aria-selected", "true")
  await expect(page.locator('[data-line="3"][data-selected-line]')).toHaveCount(0)
  await expect(page.locator('[data-line="5"][data-selected-line]').first()).toBeVisible()
  await expect(page.locator('[data-line="4"][data-selected-line]').first()).toBeVisible()
  await test.info().attach("revalidated-source-jump", { body: await page.screenshot(), contentType: "image/png" })
  let sourceChanged = false
  await page.route("**/ios-simulator/source-targets", (route) => {
    const payload = route.request().postDataJSON()
    expect(payload).toMatchObject({
      sessionID: "ses_visualreview",
      udid,
      bundleId,
      file: "Toolbar.swift",
      startLine: 4,
      endLine: 5,
      sha256: sha("// inserted line\n" + original),
    })

    if (sourceChanged) return route.fulfill({ status: 400, json: { message: "Selected source SHA has changed" } })

    const matched = {
      identifier: "save",
      instanceId: "button-1",
      path: [0, 1],
      frame: { x: 2, y: 5, width, height: 20 },
      kind: "property",
      name: "width",
      source: {
        file: "Toolbar.swift",
        startLine: 3,
        startColumn: 1,
        endLine: 4,
        endColumn: 10,
        confidence: "exact",
        sha256: payload.sha256,
        snippet: "save",
        evidenceKind: "fingerprint",
      },
    }

    return route.fulfill({
      json: {
        capturedAt: "2026-11-29T05:00:00Z",
        matches: [matched, { ...matched, instanceId: "button-2", path: [0, 2], frame: { ...matched.frame, x: 50 } }],
      },
    })
  })
  await page.getByRole("button", { name: "Find simulator components for selection" }).press("Enter")
  const reverse = page.getByRole("region", { name: "Simulator source targets" })
  await expectSimulatorFieldColors(reverse.getByLabel("App bundle ID"), colors)
  await reverse.getByLabel("App bundle ID").fill(bundleId)
  await reverse.getByRole("button", { name: "Find runtime matches" }).click()
  await expect(reverse.getByRole("button", { name: /root\/0\/2/ })).toBeVisible()
  await expect(reverse.getByRole("img")).toHaveCount(0)
  await reverse.getByRole("button", { name: /root\/0\/2/ }).click()
  await expectSimulatorError(reverse, "identifier and frame")
  await expect(reverse.getByRole("img")).toHaveCount(0)
  await reverse.getByRole("button", { name: /root\/0\/1/ }).click()
  await expect(reverse.getByRole("img", { name: "Selected runtime component" })).toBeVisible()
  sourceChanged = true
  await reverse.getByRole("button", { name: "Find runtime matches" }).click()
  await expectSimulatorError(reverse, "SHA has changed")
  await expect(reverse.getByRole("img")).toHaveCount(0)
  await page.getByRole("tab", { name: "iOS Simulator" }).click()
  expect(prompts).toEqual([])
  const send = page
    .getByRole("button", { name: "Send", exact: true })
    .and(page.locator('[data-action="composer-submit"]'))
  const prompt = "**/api/session/ses_visualreview/prompt"
  let unavailable = true
  await page.route(prompt, (route) =>
    unavailable ? route.fulfill({ status: 400, json: { message: "Model temporarily unavailable" } }) : route.fallback(),
  )
  const refused = page.waitForResponse(prompt)
  await send.click()
  const refusedResponse = await refused
  expect(refusedResponse.status()).toBe(400)
  await expect(page.getByText("Failed to send prompt", { exact: true })).toBeVisible()
  await expect(cards).toHaveCount(3)
  await expect(editor).toHaveText(draftText)
  expect(prompts).toEqual([])

  unavailable = false
  const accepted = page.waitForRequest(prompt)
  await send.click()
  const delivered = (await accepted).postDataJSON()
  const rejected = refusedResponse.request().postDataJSON()
  expect(delivered.id).toMatch(/^msg_/)
  expect(delivered.id).toBe(rejected.id)
  expect(delivered.metadata).toEqual(rejected.metadata)
  const { metadata } = delivered
  await expect.poll(() => prompts.length).toBe(1)
  await expect(cards).toHaveCount(0)
  await expect(editor).toBeEmpty()
  expect(metadata.displayText).toBe(draftText)
  expect(metadata.comments).toHaveLength(3)
  const drafts = IosReview.composerDrafts(metadata.comments)
  expect(drafts.map((draft) => draft.note)).toEqual([
    "Increase tap target",
    "Update layout constraint",
    "Use headline typography",
  ])
  expect(drafts.map((draft) => draft.screen)).toEqual(
    Array(3).fill({
      width: 100,
      height: 200,
      interfaceOrientation: "portrait",
      contentSizeCategory: "large",
      userInterfaceStyle: "dark",
    }),
  )
  const [property, constraint, modifier] = drafts
  expect(modifier).toMatchObject({ target: "modifier:font", expected: { value: "headline" }, before: "body" })
  expect(modifier.mapping).toBeUndefined()
  expect(property).toMatchObject({
    target: "property:width",
    expected: { value: 64, tolerance: 1 },
    capturedAt: "2026-11-29T05:00:00Z",
    before: "40",
    udid,
    bundleId,
  })
  expect(property).toMatchObject({
    buildId: "00000000-0000-0000-0000-000000000001",
    runtimeSessionId: "00000000-0000-0000-0000-000000000002",
  })
  expect(JSON.parse(property.properties ?? "{}")).toMatchObject({
    ax: { identifier: "save", label: "Save", role: "Button", frame: { width: 40 }, attributes: { enabled: "true" } },
    sdk: { className: "UIButton", capture: "saved", properties: { "modifier:font": "body" } },
  })
  expect(JSON.parse(constraint.properties ?? "{}").sdk.constraint).toMatchObject({
    identifier: "saveWidth",
    constant: 40,
  })

  for (const fragment of ["40 pt", "64 pt", "±1 pt", "Toolbar.swift:3", "fingerprint", "body", "headline"]) {
    expect(prompts[0]).toContain(fragment)
  }
  expect(prompts[0]).not.toContain('{"')

  expect(property.mapping).toBeUndefined()
  expect(JSON.parse(constraint.mapping!)).toMatchObject({
    file: "Toolbar.swift",
    sha256: "b".repeat(64),
    fingerprint: "a".repeat(64),
    buildId: "build-1",
    confidence: "relocated",
    startColumn: 2,
    endColumn: 12,
    snippet: "s".repeat(2048),
    snippetTruncated: true,
    origin: { startLine: 1, endLine: 2, sha256: "c".repeat(64) },
    gitHead: "d".repeat(40),
    buildGitRevision: "e".repeat(40),
    repositoryPath: "Demo/Toolbar.swift",
    evidenceKind: "fingerprint",
    provenance: "client-submitted source suggestion",
  })
  expect(constraint.expected).toBeUndefined()
  expect(constraint.target).toBe("constraint:saveWidth:constant")
  expect(prompts[0]).toContain("Accessibility snapshot (full) path 9/8")

  for (const draft of drafts) expect(prompts[0]).not.toContain(draft.id)
  expect(prompts[0]).not.toContain("data:image")
})

test("keeps hierarchy comments in the chat draft without reopening earlier review records", async ({ page }) => {
  const sessionID = "ses_reviewsent"
  const { editor } = await openSession(page, {
    name: "ReviewSent",
    seed: { panes: { [sessionID]: { review: true } } },
  })

  const history = await mockIosReview(page, sessionID)
  await mockReviewPhones(page)
  const saved: IosReview.Comment = {
    id: "saved-instance",
    udid: "a",
    bundleId: "app.first",
    title: "Repeated",
    identifier: "Repeated",
    accessibilityPath: { kind: "full", path: [2] },
    target: "property:width",
    note: "Increase the first button’s width.",
    before: "34",
    expected: { value: 64 },
    revision: 3,
    status: "FIX_PROPOSED",
    createdAt: "2026-11-29T05:00:00Z",
    replies: [],
    attempts: [],
  }

  history.records.set(saved.id, saved)
  const requests: string[] = []
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/experimental/ios-review")) requests.push(request.url())
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const viewport = panel.getByRole("region", { name: "Simulator image viewport" })
  const properties = panel.getByRole("region", { name: "Properties", exact: true })
  const instances = viewport.getByRole("button", { name: "Repeated", exact: true })
  await expect(instances).toHaveCount(2)
  await instances.nth(0).click()
  await expect(properties.getByRole("heading", { name: "Repeated" })).toBeVisible()
  await expect(properties.getByText("Review evidence", { exact: true })).toHaveCount(0)
  await expect(properties.getByText(saved.note)).toHaveCount(0)

  await properties.getByRole("button", { name: "Add review comment", exact: true }).click()
  const popup = page.getByRole("dialog", { name: "Review comment" })
  const comment = "Align this button with the heading."
  await popup.getByRole("textbox", { name: "Review comment" }).fill(comment)
  await popup.getByRole("button", { name: "Comment", exact: true }).click()
  await expect(properties.getByText(comment, { exact: true })).toBeVisible()
  await instances.nth(1).click()
  await expect(properties.getByText(comment, { exact: true })).toHaveCount(0)
  await expect(page.locator('[data-component="composer"]').filter({ has: editor }).getByText(comment)).toBeVisible()
  await expect(editor).toBeEmpty()
  expect(requests).toEqual([])
  expect([...history.records.values()]).toEqual([saved])
})

test("remembers Review apps per device and defaults to one verified declaration", async ({ page }, info) => {
  await page.setViewportSize({ width: 1580, height: 970 })
  const { editor } = await openSession(page, {
    name: "BundleCache",
    seed: { panes: { ses_bundlecache: { review: true } } },
  })
  const draftText = "Keep my next question here."
  await editor.fill(draftText)

  await mockReviewPhones(page)
  const requests: string[] = []
  await page.route("**/ios-simulator/source-map?*", (route) => {
    const q = new URL(route.request().url()).searchParams
    requests.push([q.get("udid"), q.get("bundleId"), q.get("identifier")].join("/"))

    return route.fulfill({
      json: {
        capturedAt: q.get("capture") === "fresh" ? "2026-11-29T07:05:00Z" : "2026-11-29T07:00:00Z",
        matches: [
          {
            className: "UIButton",
            path: [1],
            instanceId: "badge",
            frame: { x: 5, y: 10, width: 48, height: 48 },
            constraints: Array.from({ length: 24 }, (_, i) => "<NSLayoutConstraint:0x" + i + " demo.height>"),
            constraintDetails: [
              {
                id: "edge-height",
                identifier: "demo.height",
                firstItem: "badge",
                firstAttribute: "height",
                secondAttribute: "none",
                relation: "equal",
                constant: 48,
                multiplier: 1,
                priority: 1000,
                isActive: true,
              },
            ],
            bindings: [
              {
                kind: "constraint",
                targetId: "edge-height",
                name: "height",
                fingerprint: "a".repeat(64),
                buildId: "sample-build",
                verification: "exact",
                source: {
                  file: "Demo/Demo.swift",
                  startLine: 54,
                  endLine: 54,
                  startColumn: 1,
                  endColumn: 20,
                  confidence: "exact",
                  evidenceKind: "fingerprint",
                  sha256: "b".repeat(64),
                  snippet: "badge.heightAnchor",
                },
              },
            ],
          },
        ],
      },
    })
  })
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const viewport = panel.getByRole("region", { name: "Simulator image viewport" })
  const properties = panel.getByRole("region", { name: "Properties", exact: true })
  await viewport.getByRole("button", { name: "Badge", exact: true }).click()
  const field = panel.getByLabel("App bundle ID")
  const lookup = panel.getByRole("button", { name: "Find constraints and source" })
  await properties.getByText("Choose instrumented app", { exact: true }).click()
  await field.fill("app.first")
  await lookup.click()
  await expect(properties.getByText("<NSLayoutConstraint:0x0 demo.height>", { exact: true })).toBeVisible()
  await expect(panel.getByText("Saved SDK capture · 2026-11-29T07:00:00Z")).toBeVisible()
  await panel.getByRole("button", { name: "Request fresh SDK capture" }).click()
  await expect(panel.getByText("Fresh SDK capture · 2026-11-29T07:05:00Z")).toBeVisible()
  await lookup.click()
  await expect(panel.getByText("Saved SDK capture · 2026-11-29T07:00:00Z")).toBeVisible()
  await viewport.getByRole("button", { name: "Title", exact: true }).click()
  await expect.poll(() => requests.at(-1)).toBe("a/app.first/Title")
  const popup = page.getByRole("dialog", { name: "Review comment" })
  const target = popup.getByLabel("Comment target")
  const priorLookups = requests.length
  const row = properties
    .locator("section.sim-property-section")
    .filter({ has: page.getByRole("heading", { name: "demo.height", exact: true }) })
  const commentOnHeight = row.getByRole("button", {
    name: "Add review comment on demo.height · Height · 48 pt",
    exact: true,
  })
  const screenshot = viewport.getByRole("img", { name: "Simulator screenshot" })
  const imageBeforeScroll = await screenshot.boundingBox()
  await commentOnHeight.focus()
  await expect.poll(() => properties.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  expect(await screenshot.boundingBox()).toEqual(imageBeforeScroll)
  await expect(commentOnHeight).toBeInViewport()
  await info.attach("inspector-constraints", { body: await panel.screenshot(), contentType: "image/png" })
  await commentOnHeight.press("Enter")
  await expect(popup.getByLabel("Review comment", { exact: true })).toBeFocused()
  await popup.getByText("Target and criteria", { exact: true }).click()
  await expect(target).toHaveValue("constraint:demo.height:constant")
  expect(requests.length).toBe(priorLookups)
  await expect(target.locator("option:checked")).toHaveText("Height · 48 pt")
  const include = popup.getByLabel("Include this source range in the comment")
  await expect(include).toBeChecked()
  await expect(popup.getByText("<NSLayoutConstraint:0x0 demo.height>", { exact: true })).toBeHidden()
  const note = popup.getByLabel("Review comment", { exact: true })
  await note.fill("Keep this height.")
  await popup.getByRole("button", { name: "Comment", exact: true }).scrollIntoViewIfNeeded()
  await info.attach("compact-review", {
    body: await page.screenshot({ path: info.outputPath("compact-review.png") }),
    contentType: "image/png",
  })
  await popup.getByRole("button", { name: "Comment", exact: true }).click()
  await commentOnHeight.press("Enter")
  await popup.getByText("Target and criteria", { exact: true }).click()
  await include.press("Space")
  await note.fill("Skip source for this note.")
  await popup.getByRole("button", { name: "Comment", exact: true }).click()
  await viewport.getByRole("button", { name: "Title", exact: true }).press("Shift+F10")
  await popup.getByText("Target and criteria", { exact: true }).click()
  await popup.getByText("Compare two elements", { exact: true }).click()
  const peer = popup.getByLabel("Second element")
  await expect(peer.locator("option")).toHaveCount(2)
  await peer.selectOption("Badge")
  await expect(popup.getByRole("button", { name: "Horizontal gap · -43 pt" })).toBeVisible()
  await expect(popup.getByRole("button", { name: "Vertical gap · -103 pt" })).toBeVisible()
  await expect(popup.getByRole("button", { name: "Horizontal center offset · -2 pt" })).toBeVisible()
  await popup.getByRole("button", { name: "Vertical center offset · -55 pt" }).press("Enter")
  await expect(target).toHaveValue("alignment:centerY")
  await expect(popup.getByLabel("Expected value", { exact: true })).toHaveValue("-55")
  await popup.getByLabel("Expected value", { exact: true }).fill("-60")
  await note.fill("Move the badge upward.")
  await popup.getByRole("button", { name: "Comment", exact: true }).click()
  await expect(popup).toBeHidden()
  const cards = page.locator('[data-component="composer-attachments"] [data-component="attachment-card"]')
  await expect(cards.filter({ hasText: "Move the badge upward." })).toBeVisible()
  await page.reload()
  await expect(cards).toHaveCount(3)
  const original = "Skip source for this note."
  await cards.filter({ hasText: original }).click()
  const editing = page.getByRole("dialog", { name: "Edit review comment", exact: true })
  const editNote = editing.getByRole("textbox", { name: "Edit review comment", exact: true })
  await expect(editNote).toHaveValue(original)
  await expect(editNote).toBeFocused()
  const edited = "Keep this note without a source range."
  await editNote.fill(edited)
  await editing.getByRole("button", { name: "Save", exact: true }).click()
  await expect(cards.filter({ hasText: edited })).toBeVisible()
  await page.reload()
  await expect(cards).toHaveCount(3)
  await expect(cards.filter({ hasText: original })).toHaveCount(0)
  await expect(editor).toHaveText(draftText)
  const sent = page.waitForRequest("**/api/session/ses_bundlecache/prompt")
  await page
    .locator('[data-component="composer"]')
    .filter({ has: editor })
    .getByRole("button", { name: "Send", exact: true })
    .click()
  const { metadata } = (await sent).postDataJSON()
  expect(metadata.displayText).toBe(draftText)
  expect(metadata.comments).toHaveLength(3)
  const [source, withoutSource, comparison] = IosReview.composerDrafts(metadata.comments)
  expect(source.note).toBe("Keep this height.")
  expect(source.mapping).toContain("Demo/Demo.swift")
  expect(withoutSource.note).toBe(edited)
  expect(withoutSource.mapping).toBeUndefined()
  expect(withoutSource.peer).toBeUndefined()
  expect(comparison).toMatchObject({
    identifier: "Title",
    target: "alignment:centerY",
    before: "-55",
    expected: { value: -60 },
    peer: { identifier: "Badge", title: "Badge", frame: { x: 10, y: 10, width: 34, height: 48 } },
  })
  expect(JSON.parse(comparison.properties ?? "{}").peer).toMatchObject({
    identifier: "Badge",
    source: "same AX snapshot",
  })
  expect(source.properties).not.toContain("NSLayoutConstraint")
  const picker = panel.getByRole("button", { name: /^Simulator device/ })
  await picker.click()
  await page.getByRole("option", { name: "Phone B", exact: true }).click()
  await viewport.getByRole("button", { name: "Badge", exact: true }).click()
  await properties.getByText("Choose instrumented app", { exact: true }).click()
  await expect(field).toHaveValue("")
  await field.fill("app.second")
  await lookup.click()
  await expect.poll(() => requests.at(-1)).toBe("b/app.second/Badge")
  await picker.click()
  await page.getByRole("option", { name: "Phone A", exact: true }).click()
  await viewport.getByRole("button", { name: "Badge", exact: true }).click()
  await expect(field).toHaveValue("app.first")
  await expect.poll(() => requests.at(-1)).toBe("a/app.first/Badge")
})

test("saves simulator review comments into the current chat draft and sends both with the typed prompt", async ({
  page,
}) => {
  const sessionID = "ses_reviewdraft"
  const dispatched: string[] = []
  const { editor } = await openSession(page, {
    name: "ReviewDraft",
    seed: { panes: { [sessionID]: { review: true } } },
    onPrompt: ({ sessionID }) => dispatched.push(sessionID),
  })
  await mockReviewPhones(page)
  const typed = "Check both changes before finishing."
  await editor.fill(typed)
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const viewport = page.getByRole("region", { name: "Simulator image viewport" })
  const composer = page.locator('[data-component="composer"]').filter({ has: editor })
  const cards = composer.locator('[data-component="attachment-card"]')
  const popup = page.getByRole("dialog", { name: "Review comment" })
  const note = popup.getByRole("textbox", { name: "Review comment" })
  const save = popup.getByRole("button", { name: "Comment", exact: true })
  const widthNote = "Widen the status badge."
  const titleNote = "Align the title to the leading edge."

  await viewport.getByRole("button", { name: "Badge", exact: true }).click({ button: "right" })
  await popup.getByText("Target and criteria", { exact: true }).click()
  await popup.getByLabel("Comment target").selectOption("property:width")
  await popup.getByLabel("Expected value type").selectOption("number")
  await popup.getByLabel("Expected value", { exact: true }).fill("54")
  await note.fill(widthNote)
  await save.click()
  await expect(popup).toBeHidden()
  await expect(cards.filter({ hasText: widthNote })).toBeVisible()
  const marker = viewport.getByRole("button", { name: "Review comments for Badge (1)", exact: true })
  await marker.press("Enter")
  const editing = page.getByRole("dialog", { name: "Edit review comment" })
  const editNote = editing.getByRole("textbox", { name: "Edit review comment" })
  await expect(editNote).toHaveValue(widthNote)
  await editNote.fill("Discard this edit.")
  await editing.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(editing).toBeHidden()
  await expect(cards.filter({ hasText: widthNote })).toBeVisible()
  await expect(editor).toHaveText(typed)
  const properties = page.getByRole("region", { name: "Properties", exact: true })
  const widthCard = properties.locator('[data-component="line-comment-v2"]').filter({ hasText: widthNote })
  await widthCard.getByRole("button", { name: "More options" }).click()
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click()
  await expect(editNote).toHaveValue(widthNote)
  await editing.getByRole("button", { name: "Cancel", exact: true }).click()
  await viewport.getByRole("button", { name: "Title", exact: true }).click({ button: "right" })
  await note.fill(titleNote)
  await save.click()
  await expect(popup).toBeHidden()
  await expect(cards).toHaveCount(2)
  await expect(cards.filter({ hasText: widthNote })).toBeVisible()
  await expect(cards.filter({ hasText: titleNote })).toBeVisible()
  const dropped = "Leave the old badge alone."
  await viewport.getByRole("button", { name: "Badge", exact: true }).press("Shift+F10")
  await note.fill(dropped)
  await save.click()
  await expect(popup).toBeHidden()
  const discardedCard = cards.filter({ hasText: dropped })
  await expect(discardedCard).toBeVisible()
  await composer
    .locator('[data-slot="composer-attachments-scroll"] > div')
    .filter({ has: page.getByText(dropped, { exact: true }) })
    .getByRole("button", { name: "Remove attachment" })
    .click()
  await expect(discardedCard).toHaveCount(0)
  await expect(cards).toHaveCount(2)
  await viewport.getByRole("button", { name: "Badge", exact: true }).press("Shift+F10")
  await note.fill(dropped)
  await save.click()
  const temporary = properties.locator('[data-component="line-comment-v2"]').filter({ hasText: dropped })
  await temporary.getByRole("button", { name: "More options" }).click()
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click()
  await expect(temporary).toHaveCount(0)
  await expect(discardedCard).toHaveCount(0)
  await expect(widthCard).toBeVisible()
  await page.reload()
  await expect(cards).toHaveCount(2)
  await expect(cards.filter({ hasText: widthNote })).toContainText("Badge")
  await expect(cards.filter({ hasText: titleNote })).toContainText("Title")
  await expect(editor).toHaveText(typed)
  expect(dispatched).toEqual([])

  const sent = page.waitForRequest("**/api/session/" + sessionID + "/prompt")
  await composer.getByRole("button", { name: "Send", exact: true }).click()
  const { text, metadata, files } = (await sent).postDataJSON()
  expect(files).toEqual(
    [0, 1].map((index) =>
      expect.objectContaining({
        name: metadata.comments[index].imageName,
        uri: expect.stringMatching(/^data:image\/png;base64,.+/),
      }),
    ),
  )
  await expect.poll(() => dispatched).toEqual([sessionID])
  expect(metadata.displayText).toBe(typed)
  expect(metadata.comments).toEqual([
    expect.objectContaining({ type: "note", origin: "ios-simulator", comment: widthNote }),
    expect.objectContaining({ type: "note", origin: "ios-simulator", comment: titleNote }),
  ])
  const expected = [
    { identifier: "Badge", target: "property:width", before: "34", frame: { x: 10, y: 10, width: 34, height: 48 } },
    { identifier: "Title", target: "element", before: "Title", frame: { x: 5, y: 65, width: 48, height: 48 } },
  ]
  for (const [index, { identifier, target, before, frame }] of expected.entries()) {
    const comment = metadata.comments[index]
    const [subject, json] = comment.subject.split("\n")
    expect(subject).toBe("the selected iOS Simulator component")
    const context = JSON.parse(json)
    expect(context).toMatchObject({ udid: "a", identifier, target, before, screen: { width: 100, height: 200 } })
    expect(context.id).toBeTruthy()
    expect(comment.href).toBe(context.id)
    expect(context.note).toBeUndefined()
    expect(JSON.parse(context.properties).ax).toMatchObject({
      identifier,
      label: identifier,
      role: "Button",
      path: [index],
      frame,
    })
    expect(context.expected).toEqual(index === 0 ? { value: 54 } : undefined)
    expect(text).not.toContain(comment.subject)
    expect(text).not.toContain(comment.href)
  }
  expect(metadata.comments[0].href).not.toBe(metadata.comments[1].href)
  for (const phrase of [typed, widthNote, titleNote]) expect(text.split(phrase)).toHaveLength(2)
  for (const fragment of ["Badge", "Title", "width", "34 pt", "54 pt"]) expect(text).toContain(fragment)
  expect(text).not.toContain('{"')
  expect(text).not.toContain(dropped)
  expect(text).not.toContain("Discard this edit.")
  expect(text).not.toContain("Repeated")
  expect(text).not.toContain("data:image")
  await expect(cards).toHaveCount(0)
  await expect(editor).toBeEmpty()
  await page.reload()
  await expect(viewport.getByRole("button", { name: "Badge", exact: true })).toBeVisible()
  await expect(cards).toHaveCount(0)
  await expect(editor).toBeEmpty()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  await expect(panel.getByRole("button", { name: "Reviews", exact: true })).toHaveCount(0)
  await expect(viewport.getByRole("button", { name: /^Review comments for / })).toHaveCount(0)
  expect(dispatched).toEqual([sessionID])

  const followUp = "What changed in the toolbar?"
  await editor.fill(followUp)
  const next = page.waitForRequest("**/api/session/" + sessionID + "/prompt")
  await editor.press("Enter")
  const body = (await next).postDataJSON()
  expect(body.text).toBe(followUp)
  expect(body.metadata?.comments ?? []).toEqual([])
  await expect.poll(() => dispatched).toEqual([sessionID, sessionID])
})

for (const status of ["idle", "running"] as const) {
  test(`Mod+Enter ${status === "idle" ? "sends" : "queues"} only the selected simulator comment and keeps the chat draft`, async ({
    page,
  }) => {
    const sessionID = "ses_reviewqueue"
    const queued: SessionInboxInfo[] = []
    const dispatched: string[] = []
    const { editor } = await openSession(page, {
      name: "ReviewQueue",
      seed: { panes: { [sessionID]: { review: true } }, settings: { general: { followUpBehavior: "queue" } } },
      sessionStatus: { [sessionID]: { type: status } },
      inbox: () => queued,
      onPrompt: ({ sessionID }) => dispatched.push(sessionID),
    })
    await mockReviewPhones(page)
    const typed = "Keep working on the other change."
    await editor.fill(typed)
    const composer = page.locator('[data-component="composer"]').filter({ has: editor })
    const cards = composer.locator('[data-component="attachment-card"]')
    if (status === "running")
      await expect(composer.locator('[data-action="composer-alternate-delivery"]')).toContainText("Steer")
    await page.getByRole("button", { name: /^iOS Simulator/ }).click()
    const viewport = page.getByRole("region", { name: "Simulator image viewport" })
    const popup = page.getByRole("dialog", { name: "Review comment" })
    const comment = popup.getByRole("textbox", { name: "Review comment" })
    const later = "Leave a little space around the badge."
    const now = "Move the title up."

    await viewport.getByRole("button", { name: "Badge", exact: true }).click({ button: "right" })
    await comment.fill(later)
    await comment.press("Enter")
    await expect(cards.filter({ hasText: later })).toBeVisible()
    expect(dispatched).toEqual([])
    await viewport.getByRole("button", { name: "Title", exact: true }).press("Shift+F10")
    await comment.fill(now)
    const modifier = await page.evaluate(() => (/Mac|iPhone|iPad/.test(navigator.platform) ? "Meta" : "Control"))
    await page.keyboard.down(modifier)
    await expect(
      popup.getByRole("button", { name: status === "running" ? "Queue comment" : "Send comment", exact: true }),
    ).toBeVisible()
    const sent = page.waitForResponse("**/api/session/" + sessionID + "/prompt")
    await page.keyboard.press("Enter")
    await page.keyboard.up(modifier)
    const response = await sent
    expect(response.ok()).toBe(true)
    const { text, delivery, metadata } = response.request().postDataJSON()
    expect(delivery ?? "steer").toBe(status === "running" ? "queue" : "steer")
    expect(metadata.displayText).toBe("")
    expect(metadata.comments).toHaveLength(1)
    expect(IosReview.composerDrafts(metadata.comments)).toMatchObject([
      { note: now, identifier: "Title", target: "element" },
    ])
    expect(text.split(now)).toHaveLength(2)
    expect(text).not.toContain(later)
    expect(text).not.toContain(typed)
    const { data: item } = await response.json()
    expect(item).toMatchObject({ sessionID, delivery: status === "running" ? "queue" : "steer" })
    if (status === "running") queued.push(item)
    await expect(popup).toBeHidden()
    await expect(cards).toHaveCount(1)
    await expect(cards).toContainText(later)
    await expect(editor).toHaveText(typed)
    await page.reload()
    if (status === "running") {
      const row = page.locator('[data-component="session-queue-row"]')
      await expect(row).toHaveCount(1)
      await expect(row.getByRole("button", { name: "1 attachment", exact: true })).toBeVisible()
    }
    await expect(viewport.getByRole("button", { name: "Review comments for Badge (1)", exact: true })).toBeVisible()
    await expect(viewport.getByRole("button", { name: /^Review comments for Title / })).toHaveCount(0)
    await expect(cards).toHaveCount(1)
    await expect(cards).toContainText(later)
    await expect(editor).toHaveText(typed)
    expect(dispatched).toEqual([sessionID])
  })
}

async function openPendingInspectorCards(
  page: Page,
  status: "idle" | "running",
  onPrompt?: () => void,
  history?: Pick<WorkspaceInput, "pageMessages" | "onRevertStage">,
) {
  const { editor, session, push } = await openSession(page, {
    ...history,
    name: "ReviewEdit",
    onPrompt,
    seed: { panes: { ses_reviewedit: { review: true } }, settings: { general: { followUpBehavior: "queue" } } },
    sessionStatus: { ses_reviewedit: { type: status } },
  })

  await mockTimetableCapture(page)
  const draft = "Keep this typed context."
  await editor.fill(draft)
  await page.getByRole("button", { name: /^iOS Simulator/ }).click()
  const panel = page.getByRole("region", { name: "Simulator workspace" })
  const properties = panel.getByRole("region", { name: "Properties", exact: true })
  const cards = page.locator('[data-component="composer-attachments"] [data-component="attachment-card"]')

  const targets = [
    {
      label: "Reserve",
      note: "Move the button.",
      edit: "Raise the reservation button.",
      width: 92,
      height: 38,
      x: 28,
      y: 110,
    },
    {
      label: "Available",
      note: "Align the badge.",
      edit: "Center the availability badge.",
      width: 23,
      height: 20,
      x: 105,
      y: 134,
    },
  ]

  const crops: string[] = []

  for (const target of targets) {
    await panel.getByRole("treeitem", { name: new RegExp("^" + target.label + "(?: |$)") }).click()
    await expect(properties.getByRole("heading", { name: target.label, exact: true })).toBeVisible()
    await properties.getByRole("button", { name: "Add review comment", exact: true }).click()
    const popup = page.getByRole("dialog", { name: "Review comment", exact: true })
    const image = popup.getByRole("img")
    await expect(image).toHaveJSProperty("naturalWidth", target.width)
    await expect(image).toHaveJSProperty("naturalHeight", target.height)
    crops.push(await image.evaluate((img: HTMLImageElement) => img.src))
    await popup.getByRole("textbox").fill(target.note)
    await popup.getByRole("button", { name: "Comment", exact: true }).click()
    await expect(cards.filter({ hasText: target.note })).toBeVisible()
  }

  expect(crops[0]).not.toBe(crops[1])
  await expect(cards).toHaveCount(2)
  const dialog = page.getByRole("dialog", { name: "Edit review comment" })
  const field = dialog.getByRole("textbox")
  const previous = dialog.getByRole("button", { name: "Previous comment", exact: true })
  const next = dialog.getByRole("button", { name: "Next comment", exact: true })

  return { editor, draft, targets, cards, crops, dialog, field, previous, next, session, push }
}

test("deleting a pending Inspector comment keeps the surviving draft and crop until the last deletion", async ({
  page,
}) => {
  const dispatched: string[] = []

  const { editor, draft, targets, cards, crops, dialog, field, next } = await openPendingInspectorCards(
    page,
    "idle",
    () => dispatched.push("prompt"),
  )

  await cards.filter({ hasText: targets[0].note }).click()
  await field.fill(targets[0].edit)
  await next.click()
  await expect(field).toHaveValue(targets[1].note)
  await expect(dialog.getByRole("img")).toHaveAttribute("src", crops[1])
  const remove = dialog.getByRole("button", { name: "Delete comment", exact: true })
  await remove.click()
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText(targets[0].label)
  await expect(field).toHaveValue(targets[0].edit)
  await expect(dialog.getByRole("img")).toHaveAttribute("src", crops[0])
  await remove.click()
  await expect(dialog).toBeHidden()
  await expect(cards).toHaveCount(0)
  await expect(editor).toHaveText(draft)
  expect(dispatched).toEqual([])
})

for (const status of ["idle", "running"] as const) {
  test(`editing two pending Inspector cards keeps each crop with its own comment on ${status === "idle" ? "Send" : "Queue"}`, async ({
    page,
  }, info) => {
    const { editor, draft, targets, cards, crops, dialog, field, previous, next } = await openPendingInspectorCards(
      page,
      status,
    )

    await cards.filter({ hasText: targets[0].note }).click()
    await expect(next).toHaveAttribute("title", "Next comment")
    await expect(previous).toHaveAttribute("title", "Previous comment")
    await expect(previous).toBeDisabled()
    await field.fill("Discard first.")
    await next.click()
    await expect(next).toBeDisabled()
    await field.fill("Discard second.")
    await previous.click()
    await expect(field).toHaveValue("Discard first.")
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
    await expect(dialog).toBeHidden()

    await cards.filter({ hasText: targets[0].note }).click()

    for (const [index, target] of targets.entries()) {
      if (index === 1) await next.click()
      await expect(dialog.getByText(`${index + 1} / 2`, { exact: true })).toBeVisible()
      await expect(field).toHaveValue(target.note)

      if (index === 1) await page.setViewportSize({ width: 390, height: 700 })
      const preview = dialog.getByRole("img")
      await expect(preview).toHaveAttribute("src", crops[index])
      await expect(preview).toHaveJSProperty("naturalWidth", target.width)
      await expect(preview).toBeVisible()
      await expect(preview).toBeInViewport({ ratio: 1 })
      await expect(field).toBeInViewport({ ratio: 1 })
      const save = dialog.getByRole("button", { name: "Save", exact: true })
      await expect(save).toBeInViewport({ ratio: 1 })
      await expect(dialog).toContainText(target.label)
      await expect(dialog.getByText(`${target.width} × ${target.height} pt`, { exact: true })).toBeVisible()
      await expect(dialog.getByText(`X ${target.x} pt · Y ${target.y} pt`, { exact: true })).toBeVisible()
      const dialogBox = await dialog.boundingBox()
      const fieldBox = await field.boundingBox()
      expect(fieldBox!.width).toBeGreaterThan(dialogBox!.width / 2)
      const region = dialog.getByRole("region", { name: "Comment target", exact: true })

      const [label, left, count, right, row] = await Promise.all(
        [
          dialog.getByText("Comment target", { exact: true }),
          previous,
          dialog.getByText(`${index + 1} / 2`, { exact: true }),
          next,
          region,
        ].map((locator) => locator.boundingBox()),
      )

      const footer = dialog.locator('[data-slot="line-comment-v2-footer"]')
      const remove = footer.getByRole("button", { name: "Delete comment", exact: true })
      await expect(remove).toHaveText("Delete")
      await expect(remove).toBeInViewport({ ratio: 1 })
      const [strip, trash, cancel, submit] = await Promise.all(
        [footer, remove, footer.getByRole("button", { name: "Cancel", exact: true }), save].map((locator) =>
          locator.boundingBox(),
        ),
      )

      const footerCenters = [trash!, cancel!, submit!].map((box) => box.y + box.height / 2)
      expect(Math.max(...footerCenters) - Math.min(...footerCenters)).toBeLessThanOrEqual(2)
      expect(Math.abs(trash!.x - strip!.x)).toBeLessThanOrEqual(2)
      expect(trash!.x + trash!.width).toBeLessThanOrEqual(cancel!.x)
      expect(cancel!.x + cancel!.width).toBeLessThanOrEqual(submit!.x)

      const labelCenter = label!.y + label!.height / 2
      const centers = [left!, count!, right!].map((box) => box.y + box.height / 2)
      await info.attach("navigation-geometry-" + target.label, {
        body: JSON.stringify({ viewport: page.viewportSize(), labelCenter, centers, footerCenters }),
        contentType: "application/json",
      })

      for (const center of centers) expect(Math.abs(center - labelCenter)).toBeLessThanOrEqual(2)
      expect(left!.x).toBeGreaterThanOrEqual(label!.x + label!.width)
      expect(count!.x).toBeGreaterThanOrEqual(left!.x + left!.width)
      expect(right!.x).toBeGreaterThanOrEqual(count!.x + count!.width)
      expect(Math.abs(row!.x + row!.width - right!.x - right!.width)).toBeLessThanOrEqual(2)
      await page.screenshot({ path: info.outputPath("pending-" + target.label + ".png") })
      await field.fill(target.edit)
    }

    await previous.click()
    await expect(field).toHaveValue(targets[0].edit)
    await next.click()
    await expect(field).toHaveValue(targets[1].edit)
    await dialog.getByRole("button", { name: "Save", exact: true }).click()
    await expect(dialog).toBeHidden()

    for (const target of targets) await expect(cards.filter({ hasText: target.edit })).toBeVisible()

    const request = () => page.waitForRequest("**/api/session/ses_reviewedit/prompt")
    await cards.filter({ hasText: targets[0].edit }).click()
    await next.click()
    await expect(field).toHaveValue(targets[1].edit)
    const modifier = await page.evaluate(() => (/Mac|iPhone|iPad/.test(navigator.platform) ? "Meta" : "Control"))
    await page.keyboard.down(modifier)

    const action = dialog.getByRole("button", {
      name: status === "idle" ? "Send comment" : "Queue comment",
      exact: true,
    })

    await expect(action).toBeVisible()
    const selected = request()
    await action.click()
    await page.keyboard.up(modifier)
    const direct = (await selected).postDataJSON()
    expect(direct.delivery ?? "steer").toBe(status === "idle" ? "steer" : "queue")
    expect(direct.metadata.comments.map((note: { comment: string }) => note.comment)).toEqual([targets[1].edit])
    expect(direct.files).toEqual([{ name: direct.metadata.comments[0].imageName, uri: crops[1] }])
    expect(direct.text.split(targets[1].edit)).toHaveLength(2)
    expect(direct.text).not.toContain(targets[0].edit)
    expect(direct.text).not.toContain(draft)
    await expect(cards).toHaveCount(1)
    await expect(cards).toContainText(targets[0].edit)
    await expect(editor).toHaveText(draft)
    const sent = request()
    await editor.press("Enter")
    const body = (await sent).postDataJSON()
    expect(body.metadata.comments.map((note: { comment: string }) => note.comment)).toEqual([targets[0].edit])
    expect(body.files).toEqual([{ name: body.metadata.comments[0].imageName, uri: crops[0] }])
    expect(body.text.split(targets[0].edit)).toHaveLength(2)
    expect(body.text).not.toContain(targets[1].edit)
    expect(body.metadata.displayText).toBe(draft)
    await expect(cards).toHaveCount(0)
    await editor.fill("Continue.")
    const following = request()
    await editor.press("Enter")
    const follow = (await following).postDataJSON()
    expect(follow.text).toBe("Continue.")
    expect(follow.files ?? []).toEqual([])
    expect(follow.metadata?.comments ?? []).toEqual([])
  })
}

for (const scenario of ["Undo", "Revert to here", "Undo after a media outage"] as const) {
  test(`${scenario} resends the original selected view images after the simulator shows Home`, async ({ page }) => {
    const outage = scenario === "Undo after a media outage"
    const action = scenario === "Revert to here" ? scenario : "Undo"
    let available = !outage
    const items: SessionMessageInfo[] = []
    const staged: string[] = []

    const { editor, targets, crops, cards, dialog, next, draft, session, push } = await openPendingInspectorCards(
      page,
      "idle",
      undefined,
      {
        pageMessages: () => ({ items }),
        onRevertStage: ({ messageID }) => staged.push(messageID),
      },
    )

    if (outage) {
      // Leave this history row as the sole reference to one image.
      await cards.filter({ hasText: targets[1]!.note }).click()
      await dialog.getByRole("button", { name: "Delete comment", exact: true }).click()
      await dialog.getByRole("button", { name: "Cancel" }).click()
    }

    const savedTargets = outage ? targets.slice(0, 1) : targets
    const savedCrops = outage ? crops.slice(0, 1) : crops

    const send = async () => {
      const posted = page.waitForRequest(
        (request) =>
          request.method() === "POST" && new URL(request.url()).pathname === "/api/session/ses_reviewedit/prompt",
      )

      await editor.press("Enter")

      return (await posted).postDataJSON()
    }

    const original = await send()
    const names = original.metadata.comments.map((note: { imageName: string }) => note.imageName)
    expect(original.files).toEqual(savedCrops.map((uri, index) => ({ uri, name: names[index] })))
    const message = userMessage([], { id: original.id })
    const files: PromptAttachment[] = []
    message.text = original.text
    message.metadata = original.metadata

    for (const [index, crop] of savedCrops.entries()) {
      const data = crop.split(",")[1]!
      const common = { name: names[index], mime: "image/png", source: { type: "inline" as const } }

      if (scenario === "Undo") {
        files.push({ ...common, data })
      } else {
        const bytes = Buffer.from(data, "base64")
        const hash = createHash("sha256").update(bytes).digest("hex")
        await mockReviewMedia(page, hash, bytes, () => available)
        files.push({ ...common, uri: "media:" + hash, bytes: bytes.length })
      }
    }
    // SAFETY: The mock types describe the inline response. The negotiated wire format also accepts media references.

    items.push({ ...message, files } as SessionMessageInfo, assistantMessage([], { parentID: message.id }))

    if (action === "Revert to here") items.push(userMessage(undefined, { id: "msg_later", created: 1700000002000 }))

    const home = await mockReviewHome(page)
    await page.reload()
    const panel = page.getByRole("region", { name: "Simulator workspace" })
    await expect(panel).toBeVisible()
    const screen = panel.getByRole("img", { name: "Simulator screenshot" })
    await expect(screen).toHaveAttribute("src", home)
    await expect(screen).toHaveJSProperty("naturalWidth", 320)
    await chooseUserMessageAction(page, page.locator(`[data-message-id="${message.id}"]`), action)
    await expect(editor).toHaveText(draft)
    expect(staged).toEqual([message.id])
    await expect(cards).toHaveCount(savedTargets.length)
    const writes: string[] = []

    if (outage) {
      await push([
        {
          id: "evt_review_stage",
          type: "session.revert.staged",
          created: Date.now(),
          durable: { aggregateID: session.id, seq: 1, version: 1 },
          data: { sessionID: session.id, revert: { messageID: message.id } },
        },
      ])
      await expect(page.locator(`[data-message-id="${message.id}"]`)).toBeHidden()
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname

        if (path === `/api/session/${session.id}/revert/commit`) writes.push("commit")

        if (path === `/api/session/${session.id}/prompt`) writes.push("prompt")
      })
      await editor.press("Enter")
      await expect(
        page.getByText("Couldn’t load an attachment from the original message. Try sending again.", { exact: true }),
      ).toBeVisible()
      await expect(editor).toHaveText(draft)
      await expect(cards).toHaveCount(1)
      expect(writes).toEqual([])
      available = true
    }

    await cards.filter({ hasText: savedTargets[0]!.note }).click()

    for (const [index, target] of savedTargets.entries()) {
      if (index) await next.click()
      await expect(dialog.getByRole("textbox")).toHaveValue(target.note)
      const preview = dialog.getByRole("img")
      await expect(preview).toHaveJSProperty("naturalWidth", target.width)

      const bytes = await preview.evaluate(async (img: HTMLImageElement) =>
        Array.from(new Uint8Array(await (await fetch(img.src)).arrayBuffer())),
      )

      expect(Buffer.from(bytes).toString("base64")).toBe(savedCrops[index]!.split(",")[1])
    }

    await dialog.getByRole("button", { name: "Cancel" }).click()
    const restored = await send()
    expect(restored.files).toEqual(original.files)
    expect(restored.metadata.comments).toEqual(original.metadata.comments)

    if (outage) expect(writes).toEqual(["commit", "prompt"])

    for (const body of [original, restored]) {
      for (const [index, target] of savedTargets.entries()) {
        const start = body.text.indexOf(target.note)
        const following = savedTargets[index + 1]
        const end = following ? body.text.indexOf(following.note) : body.text.length

        expect(start).toBeGreaterThanOrEqual(0)
        expect(end).toBeGreaterThan(start)
        expect(body.text.slice(start, end)).toContain(`See ${names[index]} for the selected view at comment time.`)
      }
    }
  })
}
