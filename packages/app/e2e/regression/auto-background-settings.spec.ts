import { expect, test, type Page } from "@playwright/test"
import type { FormCreated, PermissionAsked } from "@opencode/client/promise"
import { sessionHref } from "../utils/app"
import { assistantMessage, sessionID, status, toolPart, userMessage } from "../utils/timeline"
import { expectSessionTitle } from "../utils/waits"
import { mockWorkspace, openSettings } from "../utils/workspace"

const toggleName = "Auto-background commands"

const delayName = "Auto-background delay (seconds)"

const title = "Background timer"

const command = "echo check-release"

test("General Settings finds, validates and retains auto-background preferences on a fresh launch", async ({
  page,
  browser,
  baseURL,
}) => {
  const { settings } = await openSettings(page, { name: title })
  const search = settings.getByRole("combobox", { name: "Search", exact: true })
  await search.fill("auto-background")
  const results = settings.getByRole("listbox", { name: "Settings results" })
  const commands = results.getByRole("option", { name: /^Auto-background commands/ })
  await expect(commands).toBeVisible()
  await commands.click()
  const toggle = settings.getByRole("switch", { name: toggleName, exact: true })
  await expect(
    settings.locator('[data-slot="settings-row-title"]').filter({ hasText: /^Auto-background commands$/ }),
  ).toBeInViewport()
  await expect(toggle).toBeEnabled()
  await expect(toggle).toBeChecked()
  await toggle.press("Space")
  await expect(toggle).not.toBeChecked()

  await search.fill("auto-background delay")
  await results.getByRole("option", { name: /^Auto-background delay/ }).click()
  const delay = settings.getByRole("spinbutton", { name: delayName, exact: true })
  await expect(delay).toBeInViewport()
  await expect(delay).toHaveAttribute("data-slot", "input-input")
  await expect(delay).toHaveValue("5")
  await delay.press("ArrowUp")
  await delay.press("Enter")
  await expect(delay).toHaveValue("6")

  for (const invalid of ["0", "3601"]) {
    await delay.fill(invalid)
    await delay.press("Tab")
    await expect(settings.getByRole("alert")).toHaveText("Enter a whole number from 1 to 3600.")
  }

  for (const boundary of ["1", "3600"]) {
    await delay.fill(boundary)
    await delay.press("Tab")
    await expect(delay).toHaveValue(boundary)
    await expect(settings.getByRole("alert")).toHaveCount(0)
  }

  await page.reload()
  await expect(toggle).toBeEnabled()
  await expect(toggle).not.toBeChecked()
  await expect(delay).toHaveValue("3600")

  const profile = page.context()
  await page.close()
  const persisted = await profile.storageState({ indexedDB: true })
  const next = await browser.newContext({ storageState: persisted, baseURL, serviceWorkers: "block" })

  try {
    const { settings: restored } = await openSettings(await next.newPage(), { name: title })
    const savedToggle = restored.getByRole("switch", { name: toggleName, exact: true })
    await expect(savedToggle).toBeEnabled()
    await expect(savedToggle).not.toBeChecked()
    await expect(restored.getByRole("spinbutton", { name: delayName })).toHaveValue("3600")
  } finally {
    await next.close()
  }
})

async function runningWork(page: Page, tool: "shell" | "subagent") {
  const part = toolPart(
    "call_release",
    tool,
    "running",
    tool === "shell" ? { command } : { description: "Review release" },
  )

  const work = assistantMessage([part], { completed: false })
  const call = work.content[0]

  if (call?.type !== "tool" || call.time.ran === undefined) throw new Error("Missing running tool start time")
  const start = call.time.ran
  await page.clock.install({ time: start - 60_000 })
  await page.clock.pauseAt(start)
  const requests: string[] = []
  const replies: number[] = []
  page.on("response", (response) => {
    if (
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === `/api/session/${sessionID}/background`
    )
      replies.push(response.status())
  })
  const permissions: PermissionAsked["data"][] = []
  const forms: FormCreated["data"]["form"][] = []

  const workspace = await mockWorkspace(page, {
    name: title,
    sessions: [{ id: sessionID, title }],
    sessionStatus: { [sessionID]: { type: "busy" } },
    pageMessages: () => ({ items: [userMessage(), work] }),
    sessionPermissions: { [sessionID]: permissions },
    onPermissionReply: () => undefined,
    forms,
    onBackground: (request) => requests.push(request.sessionID),
  })

  await page.goto(sessionHref(sessionID))
  await expectSessionTitle(page, title)

  const current =
    tool === "shell"
      ? page.getByRole("button", { name: /move running work to the background/i })
      : page.locator('[data-component="task-tool-card"]').filter({ hasText: "Review release" })

  await expect(current).toBeInViewport()

  return { ...workspace, start, requests, replies, permissions, forms }
}

async function accepted(page: Page, replies: number[], step = 0) {
  // Deadline checks keep time fixed while in-flight reads and zero-delay work settle.
  await expect
    .poll(async () => {
      await page.clock.runFor(step)

      return replies
    })
    .toEqual([204])
}

for (const tool of ["shell", "subagent"] as const) {
  test(`a visible running ${tool} is moved once at the configured deadline`, async ({ page }) => {
    const { start, directory, requests, replies, push } = await runningWork(page, tool)
    const seconds = tool === "shell" ? 8 : 5

    if (tool === "shell") {
      await page.getByRole("button", { name: "Home", exact: true }).click()
      await page.getByRole("button", { name: "Settings", exact: true }).click()
      const settings = page.getByTestId("settings-screen")
      const delay = settings.getByRole("spinbutton", { name: delayName })
      await expect(delay).toBeEnabled()
      await delay.fill(String(seconds))
      await delay.press("Tab")
      await page.locator(`[data-titlebar-tab-slot] a[href="${sessionHref(sessionID)}"]`).click()
      await expect(page.getByRole("button", { name: /move running work to the background/i })).toBeInViewport()
    }

    const deadline = start + seconds * 1000
    const remaining = deadline - (await page.evaluate(() => Date.now()))
    expect(remaining).toBeGreaterThan(1)
    await page.clock.fastForward(remaining - 1)
    expect(requests).toEqual([])
    await page.clock.runFor(1)
    await accepted(page, replies)
    expect(await page.evaluate(() => Date.now())).toBe(deadline)
    expect(requests).toEqual([sessionID])

    // The server releases the foreground turn after accepting the background request.
    await push([{ ...status("idle"), location: { directory } }])
    await page.clock.runFor(50)
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0)
    await page.clock.fastForward(10_000)
    expect(requests).toEqual([sessionID])
  })
}

test("turning auto-background off cancels a visible running shell's timer", async ({ page }) => {
  const { requests } = await runningWork(page, "shell")
  await page.getByRole("button", { name: "Home", exact: true }).click()
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const toggle = page.getByTestId("settings-screen").getByRole("switch", { name: toggleName })
  await expect(toggle).toBeChecked()
  await toggle.press("Space")
  await expect(toggle).not.toBeChecked()
  await page.locator(`[data-titlebar-tab-slot] a[href="${sessionHref(sessionID)}"]`).click()
  await expect(page.getByRole("button", { name: /move running work to the background/i })).toBeInViewport()
  await page.clock.fastForward(10_000)
  expect(requests).toEqual([])
})

for (const kind of ["permission", "question"] as const) {
  test(`a pending ${kind} stops a running shell's auto-background timer`, async ({ page }) => {
    const { directory, start, push, requests, replies, permissions, forms } = await runningWork(page, "shell")
    await page.clock.fastForward(1000)
    const base = { id: "evt_release_input", created: start + 1000, location: { directory } }

    if (kind === "permission") {
      const request = { id: "per_release", sessionID, action: "shell", resources: [command], metadata: {} }
      permissions.push(request)
      await push([
        {
          ...base,
          type: "permission.asked",
          data: request,
        },
      ])
    } else {
      const form: FormCreated["data"]["form"] = {
        id: "frm_release",
        sessionID,
        title: "Release check",
        metadata: { kind },
        fields: [{ key: "tag", title: "Release tag", description: "Which tag should be checked?", type: "string" }],
      }

      forms.push(form)
      await push([
        {
          ...base,
          type: "form.created",
          data: { form },
        },
      ])
    }

    await page.clock.runFor(50)
    const dock = page.locator(`[data-component="dock-prompt"][data-kind="${kind}"]`)
    await expect(dock).toBeVisible()
    await page.clock.fastForward(9000)
    await expect(dock).toBeVisible()
    expect(requests).toEqual([])

    if (kind === "permission") {
      const replied = page.waitForResponse(
        (r) =>
          r.request().method() === "POST" &&
          new URL(r.url()).pathname === `/api/session/${sessionID}/permission/per_release/reply`,
      )

      await dock.getByRole("button", { name: "Allow once" }).press("Enter")
      expect((await replied).status()).toBe(204)
    } else {
      forms.length = 0
      await push([
        {
          id: "evt_release_resolved",
          created: start + 10_000,
          location: { directory },
          type: "form.replied",
          data: { sessionID, id: "frm_release", answer: { tag: "v1" } },
        },
      ])
    }

    await page.clock.runFor(50)
    await expect(page.getByRole("textbox", { name: "Prompt" })).toBeEditable()
    await accepted(page, replies, 16)
    expect(requests).toEqual([sessionID])
  })
}
