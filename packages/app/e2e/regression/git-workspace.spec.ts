import { expect, test, type Page } from "@playwright/test"
import { GitWorkspace } from "@opencode/schema/git-workspace"
import { fileDiff, openSession } from "../utils/workspace"

type FixtureState = {
  status: GitWorkspace.Status
  branches: GitWorkspace.Branch[]
  remotes: GitWorkspace.Remote[]
  stashes: GitWorkspace.Stash[]
  failCommit: boolean
  failPush: boolean
  failStatus: boolean
  holdStatus?: Promise<void>
}

// These routes belong to the new Git surface. The shared workspace harness still owns sessions, files and VCS.
async function workspace(
  page: Page,
  entries: GitWorkspace.Entry[],
  diffs = [fileDiff("src/alpha.ts"), fileDiff("src/beta.ts")],
) {
  const calls: { method: string; path: string; body: string | null; query: URLSearchParams }[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())

    if (!url.pathname.startsWith("/api/git-workspace/")) return
    calls.push({ method: request.method(), path: url.pathname, body: request.postData(), query: url.searchParams })
  })

  const fixture = await openSession(page, {
    name: "GitWorkspace",
    vcsDiff: diffs,
  })

  const state: FixtureState = {
    status: {
      root: fixture.directory,
      branch: "master",
      head: "a".repeat(40),
      upstream: "origin/master",
      detached: false,
      unborn: false,
      ahead: 2,
      behind: 1,
      entries,
    },
    branches: [
      {
        name: "master",
        ref: "refs/heads/master",
        hash: "a".repeat(40),
        current: true,
        remote: false,
        ahead: 2,
        behind: 1,
      },
      {
        name: "topic",
        ref: "refs/heads/topic",
        hash: "b".repeat(40),
        current: false,
        remote: false,
        ahead: 0,
        behind: 0,
      },
    ],
    remotes: [{ name: "origin", fetchURL: "/fixture/remote.git", pushURL: "/fixture/remote.git" }],
    stashes: [{ ref: "stash@{0}", hash: "c".repeat(40), message: "Saved work", timestamp: 1_700_000_000_000 }],
    failCommit: false,
    failPush: true,
    failStatus: false,
  }

  const location = { directory: fixture.directory }
  await page.route(/\/api\/git-workspace\//, async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname.slice("/api/git-workspace/".length)

    const answer = (
      data:
        | GitWorkspace.Status
        | GitWorkspace.Branch[]
        | GitWorkspace.Remote[]
        | GitWorkspace.Stash[]
        | GitWorkspace.Log
        | ReturnType<typeof fileDiff>[],
    ) => route.fulfill({ json: { location, data } })

    const failure = (message: string) =>
      route.fulfill({
        status: 422,
        json: new GitWorkspace.OperationError({ operation: path, code: "rejected", message }),
      })

    expect(url.searchParams.get("location[directory]")).toBe(fixture.directory)

    if (request.method() === "GET") {
      if (path === "status") {
        await state.holdStatus

        return state.failStatus ? failure("Fixture status unavailable") : answer(state.status)
      }

      if (path === "branch") return answer(state.branches)

      if (path === "remote") return answer(state.remotes)

      if (path === "stash") return answer(state.stashes)

      if (path === "log")
        return answer({
          items: [
            {
              hash: "d".repeat(40),
              parents: ["e".repeat(40)],
              authorName: "Fixture Author",
              authorEmail: "author@example.test",
              timestamp: 1_700_000_000_000,
              subject: "Commit from history",
            },
          ],
          hasMore: false,
        })

      if (path === "diff") {
        expect(url.searchParams.get("ref")).toBe("d".repeat(40))

        return answer([fileDiff("src/history.ts")])
      }
    }

    if (path === "stage") {
      expect(request.postDataJSON()).toEqual({ paths: ["src/alpha.ts"] })
      state.status = {
        ...state.status,
        entries: state.status.entries.map((entry) =>
          entry.path === "src/alpha.ts" ? { ...entry, index: "M", worktree: ".", conflicted: false } : entry,
        ),
      }

      return answer(state.status)
    }

    if (path === "unstage") {
      const rename = state.status.entries.find((entry) => entry.originalPath)
      expect(request.postDataJSON()).toEqual({ paths: rename ? [rename.originalPath, rename.path] : ["src/alpha.ts"] })
      state.status = {
        ...state.status,
        entries: state.status.entries.map((entry) =>
          entry.path === (rename?.path ?? "src/alpha.ts") ? { ...entry, index: ".", worktree: "M" } : entry,
        ),
      }

      return answer(state.status)
    }

    if (path === "commit") {
      expect(request.postDataJSON()).toEqual({ message: "Keep local changes" })

      if (state.failCommit) return failure("Fixture author identity missing")
      state.status = { ...state.status, entries: state.status.entries.filter((entry) => entry.index === ".") }

      return answer(state.status)
    }

    if (path === "push" && state.failPush) return failure("Fixture non-fast-forward rejection")

    if (path === "pull") return failure("Fixture working tree must be clean")

    if (path === "branch/switch") state.status = { ...state.status, branch: "topic" }

    if (path === "branch") expect(request.postDataJSON()).toEqual({ name: "new-topic", switch: true })

    if (path === "remote" && request.method() === "POST") {
      expect(request.postDataJSON()).toEqual({ name: "backup", url: "/fixture/backup.git" })
      state.remotes.push({ name: "backup", fetchURL: "/fixture/backup.git", pushURL: "/fixture/backup.git" })
    }

    if (path === "remote" && request.method() === "DELETE") {
      expect(request.postDataJSON()).toEqual({ name: "backup" })
      state.remotes = state.remotes.filter((remote) => remote.name !== "backup")
    }

    if (path === "stash") {
      expect(request.postDataJSON()).toEqual({ message: "Snapshot", includeUntracked: true })
      state.stashes = [
        { ref: "stash@{0}", hash: "f".repeat(40), message: "Snapshot", timestamp: 1_700_000_000_000 },
        ...state.stashes.map((stash, index) => ({ ...stash, ref: `stash@{${index + 1}}` })),
      ]
    }

    if (path === "stash/drop" || path === "stash/pop") return failure("Destructive stash actions are unavailable")

    return answer(state.status)
  })

  if ((page.viewportSize()?.width ?? 1280) < 800) {
    await page.getByRole("tablist", { name: "Session view" }).getByRole("tab", { name: "Changes" }).click()
  } else {
    await page.getByRole("button", { name: "Toggle review", exact: true }).click()

    if (diffs.length) await expect(page.locator('[data-slot="session-review-v2-file-name"]')).toHaveText("alpha.ts")
  }

  return { ...fixture, state, calls, mutations: () => calls.filter((call) => call.method !== "GET") }
}

test("Git loads on demand, stages literal paths, preserves review, and bounds 3263 status rows", async ({
  page,
}, testInfo) => {
  const entries = Array.from({ length: 3263 }, (_, index) => ({
    path: index === 0 ? "src/alpha.ts" : `src/file-${String(index).padStart(4, "0")}.ts`,
    index: ".",
    worktree: "M",
    conflicted: false,
    untracked: false,
  }))

  const fixture = await workspace(page, entries)
  await page.getByRole("button", { name: "beta.ts", exact: true }).click()
  await expect(page.locator('[data-slot="session-review-v2-file-name"]')).toHaveText("beta.ts")
  expect(fixture.calls).toEqual([])
  const held = Promise.withResolvers<void>()
  fixture.state.holdStatus = held.promise
  await page.getByRole("button", { name: "Open Git workspace" }).click()
  const drawer = page.getByRole("dialog", { name: "Git workspace" })
  await expect(drawer.getByRole("status")).toContainText("Loading")
  expect(fixture.mutations()).toEqual([])
  held.resolve()
  await expect(drawer.getByRole("button", { name: "3263 changed files", exact: true })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath("git-workspace.png") })
  await expect(drawer.getByRole("list", { name: "Changes", exact: true }).getByRole("listitem")).toHaveCount(100)
  await drawer.getByRole("searchbox", { name: "Filter changed paths" }).fill("file-3262")
  await expect(drawer.getByRole("button", { name: "Review src/file-3262.ts", exact: true })).toBeVisible()
  await drawer.getByRole("searchbox", { name: "Filter changed paths" }).fill("alpha")
  await drawer.getByRole("button", { name: "Stage src/alpha.ts", exact: true }).click()
  await expect(drawer.getByRole("button", { name: "1 staged file", exact: true })).toBeVisible()
  await drawer.getByRole("button", { name: "Unstage src/alpha.ts", exact: true }).click()
  await expect(drawer.getByRole("button", { name: "0 staged files", exact: true })).toBeVisible()
  await drawer.getByRole("button", { name: "Stage src/alpha.ts", exact: true }).click()
  await drawer.getByRole("textbox", { name: "Commit message", exact: true }).fill("Keep local changes")
  fixture.state.failCommit = true
  await drawer.getByRole("button", { name: "Commit 1 staged file", exact: true }).click()
  await expect(drawer.getByRole("alert")).toContainText("Fixture author identity missing")
  await expect(drawer.getByRole("textbox", { name: "Commit message", exact: true })).toHaveValue("Keep local changes")
  fixture.state.failCommit = false
  await drawer.getByRole("button", { name: "Commit 1 staged file", exact: true }).click()
  await expect(drawer.getByRole("textbox", { name: "Commit message", exact: true })).toHaveValue("")
  await expect(drawer.getByRole("button", { name: "0 staged files", exact: true })).toBeVisible()
  await drawer.getByRole("button", { name: "Close", exact: true }).click()
  await expect(drawer).toHaveCount(0)
  await expect(page.locator('[data-slot="session-review-v2-file-name"]')).toHaveText("beta.ts")
  await page.screenshot({ path: testInfo.outputPath("review-appearance.png") })
  expect(fixture.mutations().map((call) => call.path)).toEqual([
    "/api/git-workspace/stage",
    "/api/git-workspace/unstage",
    "/api/git-workspace/stage",
    "/api/git-workspace/commit",
    "/api/git-workspace/commit",
  ])
})

test("Git isolates dialog arrow keys while preserving native controls and review selection", async ({ page }) => {
  const fixture = await workspace(page, [
    { path: "src/alpha.ts", index: ".", worktree: "M", conflicted: false, untracked: false },
  ])

  fixture.state.remotes.push({ name: "backup", fetchURL: "/backup.git", pushURL: "/backup.git" })
  await page.getByRole("button", { name: "beta.ts", exact: true }).click()
  const selected = page.locator('[data-slot="session-review-v2-file-name"]')
  await expect(selected).toHaveText("beta.ts")
  await page.getByRole("button", { name: "Open Git workspace" }).click()
  const drawer = page.getByRole("dialog", { name: "Git workspace" })
  await expect(drawer.getByRole("button", { name: "Stage all changes", exact: true })).toBeEnabled()

  for (const name of ["Refresh", "Close"]) {
    const button = drawer.getByRole("button", { name, exact: true })
    await button.focus()
    await button.press("ArrowRight")
    await expect(selected).toHaveText("beta.ts")
    await button.press("ArrowLeft")
    await expect(selected).toHaveText("beta.ts")
  }

  const filter = drawer.getByRole("searchbox", { name: "Filter changed paths" })
  await filter.fill("alpha")
  await filter.press("ArrowLeft")
  await filter.press("x")
  await expect(filter).toHaveValue("alphxa")
  await filter.press("ArrowRight")
  await filter.press("y")
  await expect(filter).toHaveValue("alphxay")
  await filter.fill("")
  await filter.press("Tab")
  await expect(drawer.getByRole("button", { name: "Stage all changes", exact: true })).toBeFocused()
  await drawer
    .getByRole("navigation", { name: "Git workspace sections" })
    .getByRole("button", { name: "Remotes", exact: true })
    .click()
  const remote = drawer.getByRole("combobox", { name: "Remote", exact: true })
  await expect(remote.getByRole("option")).toHaveCount(2)
  await remote.focus()
  await remote.press("b")
  await expect(remote).toHaveValue("backup")
  await remote.press("ArrowLeft")
  await remote.press("ArrowRight")
  await expect(remote).toHaveValue("backup")
  await expect(selected).toHaveText("beta.ts")
  await remote.press("Escape")
  await expect(drawer).toHaveCount(0)
  await expect(selected).toHaveText("beta.ts")
  expect(fixture.mutations()).toEqual([])
})

for (const pending of ["confirmation", "status"] as const) {
  test(`Git closes stale directory actions while awaiting ${pending}`, async ({ page }) => {
    const fixture = await workspace(page, [
      { path: "src/alpha.ts", index: ".", worktree: "M", conflicted: false, untracked: false },
    ])

    await page.getByRole("button", { name: "beta.ts", exact: true }).click()
    const held = Promise.withResolvers<void>()

    if (pending === "status") fixture.state.holdStatus = held.promise
    await page.getByRole("button", { name: "Open Git workspace" }).click()
    const drawer = page.getByRole("dialog", { name: "Git workspace" })

    if (pending === "status") await expect(drawer.getByRole("status")).toContainText("Loading")

    if (pending === "confirmation") {
      await drawer
        .getByRole("navigation", { name: "Git workspace sections" })
        .getByRole("button", { name: "Branches", exact: true })
        .click()
      await drawer.getByRole("button", { name: "Switch branch", exact: true }).click()
      await expect(drawer.getByRole("region", { name: "Confirm Git action" })).toBeVisible()
    }

    const directory = `${fixture.directory}/moved`

    const moved = page.waitForRequest((request) => {
      const url = new URL(request.url())

      return url.pathname === "/api/vcs/diff" && url.searchParams.get("location[directory]") === directory
    })

    fixture.session.directory = directory
    await fixture.push([
      {
        id: "evt_git_workspace_moved",
        type: "session.moved",
        created: 2,
        durable: { aggregateID: fixture.session.id, seq: 1, version: 1 },
        data: { sessionID: fixture.session.id, location: { directory }, projectID: fixture.projectID },
      },
    ])

    try {
      await moved
      await expect(drawer).toHaveCount(0)
    } finally {
      held.resolve()
    }

    // Review stores are directory-scoped: moving keeps the new directory's default selection.
    await expect(page.locator('[data-slot="session-review-v2-file-name"]')).toHaveText("alpha.ts")
    expect(fixture.mutations()).toEqual([])
  })
}

test("Git branches, remotes, commit diffs and stashes use explicit typed requests", async ({ page }) => {
  const fixture = await workspace(page, [
    { path: "src/alpha.ts", index: ".", worktree: "M", conflicted: false, untracked: false },
  ])

  await page.getByRole("button", { name: "Open Git workspace" }).click()
  const drawer = page.getByRole("dialog", { name: "Git workspace" })
  await expect(drawer.getByRole("button", { name: "1 changed file", exact: true })).toBeVisible()

  const section = (name: string) =>
    drawer.getByRole("navigation", { name: "Git workspace sections" }).getByRole("button", { name, exact: true })

  await section("Branches").click()
  await drawer.getByRole("button", { name: "Switch branch", exact: true }).click()
  expect(fixture.mutations()).toEqual([])
  await drawer.getByRole("button", { name: "Cancel", exact: true }).click()
  await drawer.getByRole("button", { name: "Switch branch", exact: true }).click()
  await drawer.getByRole("button", { name: "Confirm", exact: true }).click()
  await expect(drawer.getByRole("status").filter({ hasText: "Switch branch completed" })).toBeVisible()
  expect(fixture.mutations()[0]?.body).toBe(JSON.stringify({ name: "topic" }))
  await drawer.getByRole("textbox", { name: "Branch name", exact: true }).fill("new-topic")
  await drawer.getByRole("button", { name: "Create branch", exact: true }).click()
  await drawer.getByRole("button", { name: "Confirm", exact: true }).click()
  await expect(drawer.getByRole("textbox", { name: "Branch name", exact: true })).toHaveValue("")
  await section("Remotes").click()
  await drawer.getByRole("button", { name: "Fetch", exact: true }).click()
  await expect(drawer.getByRole("status").filter({ hasText: "Fetch completed" })).toBeVisible()
  await drawer.getByRole("button", { name: "Push", exact: true }).click()
  expect(fixture.mutations().filter((call) => call.path.endsWith("/push"))).toEqual([])
  await drawer.getByRole("button", { name: "Confirm", exact: true }).click()
  await expect(drawer.getByRole("alert")).toContainText("Fixture non-fast-forward rejection")
  expect(fixture.mutations().filter((call) => call.path.endsWith("/push"))).toHaveLength(1)
  await drawer.getByRole("button", { name: "Pull", exact: true }).click()
  await drawer.getByRole("button", { name: "Confirm", exact: true }).click()
  await expect(drawer.getByRole("alert")).toContainText("Fixture working tree must be clean")
  await drawer.getByRole("textbox", { name: "Remote name", exact: true }).fill("backup")
  await drawer.getByRole("textbox", { name: "Remote URL or path", exact: true }).fill("/fixture/backup.git")
  await drawer.getByRole("button", { name: "Add remote", exact: true }).click()
  await drawer.getByRole("button", { name: "Remove remote backup", exact: true }).click()
  await drawer.getByRole("button", { name: "Confirm", exact: true }).click()
  await expect(drawer.getByRole("button", { name: "Remove remote backup", exact: true })).toHaveCount(0)
  await section("History").click()
  await drawer.getByRole("button", { name: "View commit dddddddddd", exact: true }).click()
  await expect(drawer.locator('[data-slot="session-review-v2-file-name"]')).toHaveText("history.ts")
  await expect(drawer.locator("diffs-container [data-line]").first()).toBeVisible()
  await drawer.getByRole("button", { name: "Back to history", exact: true }).click()
  await section("Stashes").click()
  await expect(drawer.getByRole("button", { name: "Apply stash@{0}", exact: true })).toBeEnabled()
  await expect(drawer.getByRole("button", { name: /^(Pop|Drop) stash/ })).toHaveCount(0)
  await expect(
    drawer.getByText("Applying a stash restores its changes and keeps the saved stash.", { exact: true }),
  ).toBeVisible()
  await drawer.getByRole("button", { name: "Apply stash@{0}", exact: true }).click()
  await drawer.getByRole("button", { name: "Confirm", exact: true }).click()
  await expect(drawer.getByRole("status").filter({ hasText: "Apply completed" })).toBeVisible()
  expect(fixture.mutations().find((call) => call.path.endsWith("/stash/apply"))?.body).toBe(
    JSON.stringify({ ref: "c".repeat(40) }),
  )
  await expect(drawer.getByText("Saved work", { exact: true })).toBeVisible()
  await expect(drawer.getByRole("button", { name: "Apply stash@{0}", exact: true })).toBeEnabled()
  await drawer.getByRole("textbox", { name: "Stash message (optional)", exact: true }).fill("Snapshot")
  await drawer.getByRole("checkbox", { name: "Include untracked files", exact: true }).check()
  await drawer.getByRole("button", { name: "Save stash", exact: true }).click()
  await drawer.getByRole("button", { name: "Confirm", exact: true }).click()
  await expect(drawer.getByText("Snapshot", { exact: true })).toBeVisible()
  await drawer.getByRole("button", { name: "Apply stash@{1}", exact: true }).click()
  await drawer.getByRole("button", { name: "Confirm", exact: true }).click()
  await expect(drawer.getByRole("status").filter({ hasText: "Apply completed" })).toBeVisible()
  await expect(drawer.getByText("Saved work", { exact: true })).toBeVisible()
  await expect(drawer.getByText("Snapshot", { exact: true })).toBeVisible()
  await expect(drawer.getByRole("button", { name: /^(Pop|Drop) stash/ })).toHaveCount(0)
  expect(
    fixture
      .mutations()
      .filter((call) => call.path.includes("/stash"))
      .map((call) => [call.path, call.body]),
  ).toEqual([
    ["/api/git-workspace/stash/apply", JSON.stringify({ ref: "c".repeat(40) })],
    ["/api/git-workspace/stash", JSON.stringify({ message: "Snapshot", includeUntracked: true })],
    ["/api/git-workspace/stash/apply", JSON.stringify({ ref: "c".repeat(40) })],
  ])
})

test("Git errors recover and conflicts require explicit resolution before committing", async ({ page }) => {
  const fixture = await workspace(page, [
    { path: "src/alpha.ts", index: "U", worktree: "U", conflicted: true, untracked: false },
  ])

  fixture.state.failStatus = true
  await page.getByRole("button", { name: "Open Git workspace" }).click()
  const drawer = page.getByRole("dialog", { name: "Git workspace" })
  await expect(drawer.getByRole("alert")).toContainText("Fixture status unavailable")
  await expect(drawer.getByRole("button", { name: "Stage all changes", exact: true })).toBeDisabled()
  fixture.state.failStatus = false
  await drawer.getByRole("alert").getByRole("button", { name: "Refresh", exact: true }).click()
  await expect(drawer.getByRole("button", { name: "1 conflict", exact: true })).toBeVisible()
  await drawer.getByRole("textbox", { name: "Commit message", exact: true }).fill("Do not commit conflicts")
  await expect(drawer.getByRole("button", { name: "Commit 0 staged files", exact: true })).toBeDisabled()
  await drawer.getByRole("button", { name: "Mark src/alpha.ts resolved", exact: true }).click()
  expect(fixture.mutations()).toEqual([])
  await expect(drawer.getByRole("region", { name: "Confirm Git action" })).toContainText("removed its conflict markers")
  await drawer.getByRole("button", { name: "Cancel", exact: true }).click()
  expect(fixture.mutations()).toEqual([])
  await drawer.getByRole("button", { name: "Mark src/alpha.ts resolved", exact: true }).click()
  await drawer.getByRole("button", { name: "Confirm", exact: true }).click()
  await expect(drawer.getByRole("button", { name: "0 conflicts", exact: true })).toBeVisible()
  await expect(drawer.getByRole("button", { name: "Commit 1 staged file", exact: true })).toBeEnabled()
})

test("unstaging a rename includes both literal paths without changing file contents", async ({ page }) => {
  const fixture = await workspace(page, [
    {
      path: "src/[odd]*.ts",
      originalPath: "src/old.ts",
      index: "R",
      worktree: ".",
      conflicted: false,
      untracked: false,
    },
  ])

  await page.getByRole("button", { name: "Open Git workspace" }).click()
  const drawer = page.getByRole("dialog", { name: "Git workspace" })
  await drawer.getByRole("button", { name: "Unstage src/[odd]*.ts", exact: true }).click()
  await expect(drawer.getByRole("button", { name: "0 staged files", exact: true })).toBeVisible()
  await expect(drawer.getByRole("button", { name: "Review src/[odd]*.ts", exact: true })).toBeVisible()
  expect(fixture.mutations().map((call) => call.body)).toEqual([
    JSON.stringify({ paths: ["src/old.ts", "src/[odd]*.ts"] }),
  ])
})

for (const view of ["desktop", "mobile"] as const) {
  test(`Git stays reachable with a clean working tree (${view})`, async ({ page }) => {
    if (view === "mobile") await page.setViewportSize({ width: 390, height: 844 })
    const fixture = await workspace(page, [], [])
    await page.getByRole("button", { name: "Open Git workspace" }).click()
    const drawer = page.getByRole("dialog", { name: "Git workspace" })
    await expect(drawer.getByText("Working tree clean", { exact: true })).toBeVisible()
    await drawer
      .getByRole("navigation", { name: "Git workspace sections" })
      .getByRole("button", { name: "History", exact: true })
      .click()
    await expect(drawer.getByRole("button", { name: "View commit dddddddddd", exact: true })).toBeVisible()
    expect(fixture.mutations()).toEqual([])
  })
}
