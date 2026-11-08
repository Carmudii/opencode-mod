import { expect, test } from "@playwright/test"
import type { ShellInfo } from "@opencode/client/promise"
import { openActivity } from "../utils/activity"
import { sessionHref } from "../utils/app"
import { assistantMessage, toolPart } from "../utils/timeline"
import { openSettings } from "../utils/workspace"

test.use({ viewport: { width: 1440, height: 900 } })

test("Activity has one side-panel tab and reopens through its command without a duplicate header button", async ({
  page,
}) => {
  const fixture = await openActivity(page, { name: "ActivityEntryPoints" })
  const tab = page.getByRole("tab", { name: "Activity", exact: true })

  await expect(tab).toHaveCount(1)
  await expect(tab).toHaveAttribute("aria-selected", "true")
  await expect(page.getByRole("button", { name: "Open Activity", exact: true })).toHaveCount(0)
  const toggle = page.getByRole("button", { name: "Toggle review", exact: true })

  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await expect(fixture.panel).toBeHidden()
  const mac = await page.evaluate(() => /(Mac|iPod|iPhone|iPad)/.test(navigator.platform))

  await page.keyboard.press(mac ? "Meta+Shift+P" : "Control+Shift+P")
  const dialog = page.getByRole("dialog")

  await expect(dialog.getByRole("textbox")).toBeFocused()
  await dialog.getByRole("textbox").fill("Open Activity")
  await dialog.getByRole("option", { name: /^Open Activity/ }).click()
  await expect(dialog).toBeHidden()
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
  await expect(tab).toHaveAttribute("aria-selected", "true")
  await expect(fixture.panel.getByRole("button", { name: /^ActivityEntryPoints Agent/ })).toBeVisible()
})

test("Activity jumps to child conversations and actionable requests without starting model calls", async ({ page }) => {
  const parent = "ses_activity_requests"
  const permission = "ses_activity_permission"
  const question = "ses_activity_question"

  const fixture = await openActivity(page, {
    name: "ActivityRequests",
    sessions: [
      { id: parent, title: "Activity parent" },
      { id: permission, title: "Permission agent", parentID: parent },
      { id: question, title: "Question agent", parentID: parent },
    ],
    seed: { tabs: [parent] },
    sessionPermissions: {
      [permission]: [
        {
          id: "permission-activity",
          sessionID: permission,
          permission: "shell",
          patterns: ["git diff"],
          metadata: {},
          always: [],
        },
      ],
    },
    forms: [
      {
        id: "frm_activity_question",
        sessionID: question,
        title: "Implementation choice",
        metadata: { kind: "question" },
        fields: [
          {
            key: "q0",
            type: "string",
            title: "Approach",
            description: "Which implementation should be used?",
            options: [
              { value: "minimal", label: "Minimal" },
              { value: "extended", label: "Extended" },
            ],
            custom: true,
          },
        ],
      },
    ],
  })

  const detail = fixture.panel.getByLabel("Process details")

  await fixture.panel.getByRole("button", { name: /^Permission agent Agent/ }).click()
  await expect(detail.getByRole("button", { name: "Open conversation", exact: true })).toBeVisible()
  await detail.getByRole("button", { name: "Open conversation", exact: true }).click()
  await expect(page).toHaveURL(sessionHref(permission))
  const permissionDock = page.locator('[data-component="dock-prompt"][data-kind="permission"]')

  await expect(permissionDock.getByRole("button", { name: "Allow once", exact: true })).toBeEnabled()
  await page.goBack()
  await expect(page).toHaveURL(sessionHref(parent))
  await page.getByRole("tab", { name: "Activity", exact: true }).click()
  await expect(detail.getByText("Permission needed", { exact: true })).toBeVisible()
  await detail.getByRole("button", { name: "Review permission", exact: true }).click()
  await expect(page).toHaveURL(sessionHref(permission))
  await expect(permissionDock.getByText("git diff", { exact: true })).toBeVisible()
  await expect(permissionDock.getByRole("button", { name: "Allow once", exact: true })).toBeEnabled()
  await page.goBack()
  await expect(page).toHaveURL(sessionHref(parent))
  await page.getByRole("tab", { name: "Activity", exact: true }).click()
  await fixture.panel.getByRole("button", { name: /^Question agent Agent/ }).click()
  await expect(detail.getByText("Which implementation should be used?", { exact: true })).toBeVisible()
  await page.setViewportSize({ width: 580, height: 820 })
  await page.getByRole("tab", { name: "More...", exact: true }).click()
  await page.getByRole("button", { name: "Activity", exact: true }).click()
  await detail.getByRole("button", { name: "Answer question", exact: true }).click()
  await expect(page).toHaveURL(sessionHref(question))
  const questionDock = page.locator('[data-component="dock-prompt"][data-kind="question"]')

  await expect(questionDock.getByText("Which implementation should be used?", { exact: true })).toBeVisible()
  await questionDock.getByRole("radio", { name: /Minimal/ }).click()
  await expect(questionDock.getByRole("button", { name: "Submit", exact: true })).toBeEnabled()
  expect(
    fixture.requests.filter((request) => request.method !== "GET" && request.path !== "/api/worktree/refresh"),
  ).toEqual([])
})

test("shows recursive agents and foreground shell output while retaining selection through refresh and narrow layout", async ({
  page,
}, testInfo) => {
  const messages = [
    assistantMessage(
      [
        toolPart("tool_build", "shell", "running", { command: "npm run build" }, { metadata: { shellID: "sh_build" } }),
        toolPart(
          "tool_tests",
          "shell",
          "completed",
          { command: "npm test", background: true },
          { metadata: { shellID: "sh_tests", status: "running" } },
        ),
      ],
      { completed: false },
    ),
  ]

  const info = {
    id: "sh_build",
    command: "npm run build",
    cwd: "C:/OpenCode/Activity",
    shell: "sh",
    file: "/output",
    status: "running" as const,
    metadata: { sessionID: "ses_activity_grandchild" },
    time: { started: 1700000001000 },
    pid: 42,
  }

  const shellInfos: ShellInfo[] = [
    info,
    {
      ...info,
      id: "sh_tests",
      command: "npm test",
      status: "exited",
      exit: 1,
      time: { started: 1700000001000, completed: 1700000002000 },
    },
  ]

  const fixture = await openActivity(page, {
    name: "Activity",
    sessions: [
      { id: "ses_activity", title: "Main agent" },
      { id: "ses_activity_child", title: "Research agent", parentID: "ses_activity" },
      { id: "ses_activity_grandchild", title: "Nested agent", parentID: "ses_activity_child" },
    ],
    pageMessages: (id) => ({ items: id === "ses_activity_grandchild" ? messages : [] }),
    shellCommands: [info],
    shellInfos,
    shellOutput: ({ id }) =>
      id === "sh_build" ? "compiling assets\nBuild ready" : "Tests failed: expected 1, received 2",
    sessionStatus: { ses_activity_grandchild: { type: "busy" } },
  })

  await expect(fixture.panel.getByRole("button", { name: /^Nested agent Agent/ })).toBeVisible()
  await fixture.panel.getByRole("button", { name: /npm run build/ }).click()
  const detail = fixture.panel.getByLabel("Process details")

  await expect(detail.getByText("Foreground", { exact: true })).toBeVisible()
  await expect(detail.getByLabel("Shell output")).toContainText("Build ready")
  await fixture.panel.getByRole("button", { name: "Refresh activity", exact: true }).click()
  await expect(fixture.panel.getByRole("button", { name: /npm run build/ })).toHaveAttribute("aria-pressed", "true")
  await expect(detail.getByLabel("Shell output")).toContainText("Build ready")
  await page.screenshot({ path: testInfo.outputPath("activity-wide.png") })
  await page.setViewportSize({ width: 580, height: 820 })
  // The host switches to the conversation on a desktop-to-mobile resize; reopen the mobile Activity view.
  await page.getByRole("tab", { name: "More...", exact: true }).click()
  await page.getByRole("button", { name: "Activity", exact: true }).click()
  await expect(detail.getByLabel("Shell output")).toBeVisible()
  await fixture.panel.getByRole("button", { name: "Back to processes" }).click()
  await expect(fixture.panel.getByRole("button", { name: /npm run build/ })).toHaveAttribute("aria-pressed", "true")
  await fixture.panel.getByRole("button", { name: /npm run build/ }).click()
  await expect(detail.getByLabel("Shell output")).toContainText("Build ready")
  await page.screenshot({ path: testInfo.outputPath("activity-narrow.png") })
  await fixture.panel.getByRole("button", { name: "Back to processes" }).click()
  await fixture.panel.getByRole("button", { name: /npm test/ }).click()
  await expect(detail.getByText("Background", { exact: true })).toBeVisible()
  await expect(detail.getByRole("status")).toHaveText("Exited")
  await expect(detail.getByText("1", { exact: true })).toBeVisible()
  await expect(detail.getByLabel("Shell output")).toContainText("Tests failed")
  shellInfos.pop()
  await detail.getByRole("button", { name: "Refresh output", exact: true }).click()
  await expect(detail.getByRole("alert")).toContainText("The server no longer retains this shell")
  await expect(detail.getByLabel("Shell output")).toContainText("Tests failed")
  // The existing workspace mount issues worktree refreshes, independently of Activity.
  expect(
    fixture.requests.filter((request) => request.method === "POST" && request.path !== "/api/worktree/refresh"),
  ).toEqual([])
})

test("web auto-background defaults match the CLI preference, validate the delay and survive reload", async ({
  page,
}) => {
  const { settings } = await openSettings(page, { name: "ActivitySettings" })
  const toggle = settings.getByRole("switch", { name: "Auto-background commands", exact: true })
  const delay = settings.getByRole("spinbutton", { name: "Auto-background delay (seconds)", exact: true })

  await expect(toggle).toBeChecked()
  await expect(delay).toHaveValue("5")
  await toggle.focus()
  await toggle.press("Space")
  await expect(toggle).not.toBeChecked()
  await delay.fill("3600")
  await delay.press("Tab")
  await toggle.focus()
  await toggle.press("Space")
  await expect(toggle).toBeChecked()
  await delay.fill("0")
  await delay.press("Tab")
  await expect(settings.getByRole("alert")).toHaveText("Enter a whole number from 1 to 3600.")
  await page.reload()
  await expect(settings).toBeVisible()
  await expect(toggle).toBeChecked()
  await expect(delay).toHaveValue("3600")
})

test("persistent terminals observe without input or resize until explicit control and return to observing on reconnect", async ({
  page,
}, testInfo) => {
  const fixture = await openActivity(page, {
    name: "TerminalActivity",
    sessions: [{ id: "ses_terminal_activity", title: "Terminal owner" }],
    terminals: [
      {
        id: "pty_cli",
        sessionID: "ses_terminal_activity",
        title: "CLI build terminal",
        userTitle: null,
        command: "zsh",
        args: [],
        cwd: "C:/OpenCode/TerminalActivity",
        status: "running",
        pid: 123,
        foregroundProcess: "zsh",
        size: { cols: 80, rows: 24 },
        output: { head: 0, tail: 0 },
      },
    ],
  })

  await fixture.panel.getByRole("button", { name: /CLI build terminal/ }).click()
  const screen = fixture.panel.getByLabel("Persistent terminal screen")

  await expect(screen.getByText("Observing · keyboard and resize are disabled")).toBeVisible()
  await expect(screen.getByRole("button", { name: "Take control" })).toBeEnabled()
  expect(fixture.sockets).toHaveLength(1)
  expect(fixture.sockets[0].url.searchParams.get("role")).toBe("observer")
  expect(fixture.sockets[0].url.searchParams.get("takeover")).toBe("false")
  await screen.locator("canvas").click()
  await page.keyboard.type("echo forbidden")
  await page.setViewportSize({ width: 1320, height: 820 })
  await expect(screen.getByRole("button", { name: "Take control" })).toBeEnabled()
  expect(fixture.sockets[0].frames).toEqual([])
  await expect(screen.getByRole("button", { name: "Copy screen" })).toBeInViewport()
  await screen.getByRole("button", { name: "Copy screen" }).click({ trial: true })
  await page.screenshot({ path: testInfo.outputPath("activity-terminal-observer.png") })
  await screen.getByRole("button", { name: "Take control" }).click()
  await expect(screen.getByText("You control this terminal")).toBeVisible()
  expect(fixture.sockets[0].frames[0][0]).toBe(0)
  await screen.locator("canvas").click()
  await page.keyboard.type("pwd")
  await expect.poll(() => fixture.sockets[0].frames.some((frame) => frame[0] === 1)).toBe(true)
  await screen.getByRole("button", { name: "Return to observing" }).click()
  await expect(screen.getByText("Observing · keyboard and resize are disabled")).toBeVisible()
  await expect(screen.getByRole("button", { name: "Take control" })).toBeEnabled()
  expect(fixture.sockets).toHaveLength(2)
  expect(fixture.sockets[1].url.searchParams.get("role")).toBe("observer")
  expect(fixture.sockets[1].frames).toEqual([])
  await fixture.sockets[1].socket.close({ code: 1006 })
  await expect(screen.getByRole("alert")).toContainText("Terminal disconnected")
  await screen.getByRole("button", { name: "Reconnect" }).click()
  await expect(screen.getByRole("button", { name: "Take control" })).toBeEnabled()
  expect(fixture.sockets[2].url.searchParams.get("role")).toBe("observer")
  expect(
    fixture.requests.filter(
      (request) =>
        request.method === "POST" &&
        !request.path.endsWith("connect-token") &&
        request.path !== "/api/worktree/refresh",
    ),
  ).toEqual([])
})
