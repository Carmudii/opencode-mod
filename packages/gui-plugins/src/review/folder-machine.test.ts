import { describe, expect, test } from "bun:test"
import type { FileDiffInfo } from "@opencode/client/promise"
import {
  INITIAL_REVIEW_FOLDER_STATE,
  REVIEW_FOLDER_RETRIES,
  reviewAddedFileAncestors,
  reviewExpandedDiffs,
  reviewFolderCandidates,
  reviewFolderLabels,
  reviewListFolderNotices,
  transitionReviewFolders,
  type ReviewFolderContext,
  type ReviewFolderEffect,
  type ReviewFolderEvent,
  type ReviewFolderSource,
  type ReviewFolderState,
} from "./folder-machine"

const git: ReviewFolderSource = {
  serverID: "local",
  root: "C:/repo",
  directory: "C:/repo",
  mode: "git",
  branch: "feature",
  defaultBranch: "dev",
}

const format = { more: (count: number) => `${count} · more not shown`, failed: "Couldn't load changes" }

function diff(file: string): FileDiffInfo {
  return { file, patch: "", additions: 0, deletions: 0, status: "added" }
}

// The entry a folder listing ends with when it stopped before listing every entry.
const more: FileDiffInfo = { ...diff(""), more: true }

const alpha = diff("src/alpha.ts")

function context(rows: readonly FileDiffInfo[], expanded: string[], input: Partial<ReviewFolderContext> = {}) {
  const value: ReviewFolderContext = { source: git, connected: true, rows, expanded: new Set(expanded), ...input }

  return { type: "context.changed", context: value } satisfies ReviewFolderEvent
}

function succeeded(folder: string, attempt: number, entries: readonly FileDiffInfo[]): ReviewFolderEvent {
  return { type: "fetch.succeeded", folder, attempt, entries }
}

function failed(folder: string, attempt: number): ReviewFolderEvent {
  return { type: "fetch.failed", folder, attempt }
}

function fetch(folder: string, attempt: number, source = git, delay = 0): ReviewFolderEffect {
  return { type: "fetch", folder, source, attempt, delay }
}

// Replays events through the pure machine and collects every effect it asked for, in order.
function play(state: ReviewFolderState, ...events: ReviewFolderEvent[]) {
  return events.reduce<{ state: ReviewFolderState; effects: readonly ReviewFolderEffect[] }>(
    (result, event) => {
      const next = transitionReviewFolders(result.state, event)

      return { state: next.state, effects: [...result.effects, ...next.effects] }
    },
    { state, effects: [] },
  )
}

function files(rows: readonly FileDiffInfo[], state: ReviewFolderState) {
  return reviewExpandedDiffs(rows, state).map((entry) => entry.file)
}

describe("a file created below an existing Git folder summary", () => {
  test("reveals just its worktree-relative ancestors, including a scoped nested checkout", () => {
    const rows = [diff("src/drafts/"), diff("unused/")]

    const resolve = (file: string, location?: string) =>
      reviewAddedFileAncestors(rows, "/repo", "/repo/src", location, file)

    const expected = ["src", "src/drafts", "src/drafts/nested"]
    expect(resolve("drafts/nested/new.ts", "/repo/src")).toEqual(expected)
    expect(resolve("/repo/src/drafts/nested/new.ts")).toEqual(expected)
    expect(resolve("drafts/nested/new.ts")).toEqual([])
    expect(resolve("/repo/src/drafts/new.ts", "/other")).toEqual([])
    expect(resolve("/repo-other/src/drafts/new.ts")).toEqual([])
    expect(resolve("/repo/src/drafts-old/new.ts")).toEqual([])
    expect(resolve("/repo/src/drafts/../other/file")).toEqual([])
    expect(resolve("/repo/src/drafts/.git/config")).toEqual([])
    expect(
      reviewAddedFileAncestors([diff("drafts/")], "C:/Repo", "C:/Repo", undefined, "c:\\repo\\drafts\\a.ts"),
    ).toEqual(["drafts"])
  })
})

describe("expanding an untracked folder", () => {
  test("bounds reads across sibling folders, advances after success or failure, and drops withdrawn demand", () => {
    const paths = ["a/", "b/", "c/", "d/", "e/", "f/", "g/"]
    const rows = paths.map(diff)
    const first = play(INITIAL_REVIEW_FOLDER_STATE, context(rows, paths))
    expect(first.effects).toEqual([fetch("a/", 1), fetch("b/", 2), fetch("c/", 3), fetch("d/", 4)])

    const next = play(first.state, succeeded("a/", 1, [diff("a/keep.ts")]))
    expect(next.effects).toEqual([fetch("e/", 5)])
    const timedOut = play(next.state, { type: "fetch.timed-out", folder: "b/", attempt: 2 })
    expect(timedOut.effects).toEqual([fetch("f/", 6)])

    const hidden = play(timedOut.state, context(rows, []))
    expect(hidden.effects).toEqual([3, 4, 5, 6].map((attempt) => ({ type: "abort", attempt })))
    expect(files(rows, hidden.state)).toContain("a/keep.ts")
    expect(play(hidden.state, succeeded("c/", 3, [diff("c/late.ts")])).state).toBe(hidden.state)
    expect(play(hidden.state, context(rows, ["g/"])).effects).toEqual([fetch("g/", 7)])
  })

  test("list demand loads ordinary directories and stops at each closed submodule", () => {
    const rows = [diff("tmp/"), { ...diff("module/"), submodule: true as const }]
    const list = { list: true }
    const pending = play(INITIAL_REVIEW_FOLDER_STATE, context(rows, ["tmp/", "module/"], list))

    const notices = (state: ReviewFolderState) =>
      reviewListFolderNotices(state, reviewFolderLabels(state, format), "Loading")

    expect([...notices(pending.state)]).toEqual([
      ["tmp", "Loading"],
      ["module", "Loading"],
    ])

    const partial = play(pending.state, succeeded("tmp/", 1, [diff("tmp/a.ts"), more]), {
      type: "fetch.timed-out",
      folder: "module/",
      attempt: 2,
    })

    expect([...notices(partial.state)]).toEqual([
      ["tmp", format.more(1)],
      ["module", format.failed],
    ])
    const loaded = play(pending.state, succeeded("module/", 2, [diff("module/src/")]))
    const opened = play(loaded.state, context(rows, ["tmp/", "module/", "module/src/"], list))
    const closed = play(opened.state, context(rows, ["tmp/"], list))
    expect(closed.effects).toEqual([{ type: "abort", attempt: 3 }])
    expect(reviewFolderCandidates(rows, loaded.state, "list", () => undefined)).toEqual(["tmp/"])
    expect(reviewFolderCandidates(rows, loaded.state, "list", () => true)).toEqual(["tmp/", "module/", "module/src/"])
  })

  test("keeps a selected file through list collapse and tree switch, then refreshes it on demand", () => {
    const rows = [alpha, { ...diff("module/"), submodule: true as const }]
    const list = { list: true }
    const filesInModule = ["module/", "module/tmp/"]
    const path = "module/tmp/selected.ts"

    const ready = play(
      INITIAL_REVIEW_FOLDER_STATE,
      context(rows, ["module/"], list),
      succeeded("module/", 1, [diff("module/tmp/")]),
      context(rows, filesInModule, list),
      succeeded("module/tmp/", 2, [diff(path)]),
    )

    const closed = play(ready.state, context(rows, [], list), context(rows, []))
    expect(closed.effects).toEqual([])
    expect(files(rows, closed.state)).toContain(path)
    const changed = [...rows]
    const hidden = play(closed.state, context(changed, []))
    expect(hidden.effects).toEqual([])
    const reopened = play(hidden.state, context(changed, filesInModule, list))
    expect(reopened.effects).toEqual([fetch("module/", 3), fetch("module/tmp/", 4)])
    expect(files(changed, reopened.state)).toContain(path)
    const removed = play(reopened.state, succeeded("module/tmp/", 4, []))
    expect(files(changed, removed.state)).not.toContain(path)
  })

  test("loads its entries one level deep and labels it with their count", () => {
    const rows = [alpha, diff("tmp/")]
    const opened = play(INITIAL_REVIEW_FOLDER_STATE, context(rows, []), context(rows, ["tmp/"]))

    expect(opened.effects).toEqual([fetch("tmp/", 1)])
    expect(files(rows, opened.state)).toEqual(["src/alpha.ts", "tmp/"])

    const loaded = play(opened.state, succeeded("tmp/", 1, [diff("tmp/a.ts"), diff("tmp/b.ts")]))

    expect(files(rows, loaded.state)).toEqual(["src/alpha.ts", "tmp/", "tmp/a.ts", "tmp/b.ts"])
    expect(reviewFolderLabels(loaded.state, format)).toEqual(new Map([["tmp", "2"]]))
  })

  test("keeps a collapsed folder's entries and label without loading them again", () => {
    const rows = [diff("tmp/")]

    const loaded = play(
      INITIAL_REVIEW_FOLDER_STATE,
      context(rows, ["tmp/"]),
      succeeded("tmp/", 1, [diff("tmp/a.ts"), diff("tmp/b.ts"), more]),
    ).state

    const toggled = play(loaded, context(rows, []), context(rows, ["tmp/"]))

    expect(toggled.effects).toEqual([])
    // The listing's `more` sentinel is not a file; it only marks the label.
    expect(files(rows, toggled.state)).toEqual(["tmp/", "tmp/a.ts", "tmp/b.ts"])
    expect(reviewFolderLabels(toggled.state, format)).toEqual(new Map([["tmp", "2 · more not shown"]]))
  })

  test("loads a nested folder once its parent's entries list it", () => {
    const rows = [diff("outer/")]

    const parent = play(
      INITIAL_REVIEW_FOLDER_STATE,
      context(rows, ["outer/"]),
      succeeded("outer/", 1, [diff("outer/inner/")]),
    )

    expect(reviewFolderCandidates(rows, parent.state, "tree", () => undefined)).toEqual(["outer/", "outer/inner/"])

    const nested = play(
      parent.state,
      context(rows, ["outer/", "outer/inner/"]),
      succeeded("outer/inner/", 2, [diff("outer/inner/x.ts")]),
    )

    expect(nested.effects).toEqual([fetch("outer/inner/", 2)])
    expect(files(rows, nested.state)).toEqual(["outer/", "outer/inner/", "outer/inner/x.ts"])

    const closed = play(nested.state, context(rows, ["outer/"]), context(rows, []))
    expect(closed.effects).toEqual([])
    expect(files(rows, closed.state)).toContain("outer/inner/x.ts")
    expect(
      reviewFolderCandidates(rows, closed.state, "tree", (path) => (path === "outer" ? false : undefined)),
    ).toEqual([])
    expect(reviewFolderCandidates(rows, closed.state, "files", () => undefined)).toEqual([])
  })

  test("evaluates tracked parents of a lazy folder even when Git lists no row for the parent", () => {
    const rows = [diff("src/added/"), diff("src-old/added/")]
    const expanded = (path: string) => (path === "src" ? false : undefined)
    expect(reviewFolderCandidates(rows, INITIAL_REVIEW_FOLDER_STATE, "tree", expanded)).toEqual(["src-old/added/"])
    expect(reviewFolderCandidates(rows, INITIAL_REVIEW_FOLDER_STATE, "list", expanded)).toEqual([
      "src/added/",
      "src-old/added/",
    ])
  })

  test("a host that repeats root rows in a folder listing cannot introduce a recursive folder", () => {
    const rows = [diff("sdk/"), diff("sibling/")]

    const loaded = play(
      INITIAL_REVIEW_FOLDER_STATE,
      context(rows, ["sdk/"]),
      succeeded("sdk/", 1, [...rows, diff("sdk/new.ts"), more]),
    )

    expect(files(rows, loaded.state)).toEqual(["sdk/", "sdk/new.ts", "sibling/"])
    expect(reviewFolderLabels(loaded.state, format).get("sdk")).toBe(format.more(1))
  })
})

// Deleting an expanded untracked folder kept it open, so every refresh requested the deleted directory.
describe("a folder that leaves the changes", () => {
  test("is forgotten with its nested folders and never requested again", () => {
    const rows = [alpha, diff("tmp/")]

    const loaded = play(
      INITIAL_REVIEW_FOLDER_STATE,
      context(rows, ["tmp/"]),
      succeeded("tmp/", 1, [diff("tmp/sub/")]),
      context(rows, ["tmp/", "tmp/sub/"]),
    )

    expect(loaded.effects.at(-1)).toEqual(fetch("tmp/sub/", 2))

    // The tree still has the folders expanded, but the changes no longer list them.
    const deleted = play(loaded.state, context([alpha], ["tmp/", "tmp/sub/"]))

    expect(deleted.effects).toEqual([{ type: "abort", attempt: 2 }])
    expect(deleted.state).toMatchObject({ status: "active", folders: new Map() })
    expect(play(deleted.state, { type: "refresh" }, context([alpha], ["tmp/", "tmp/sub/"])).effects).toEqual([])
    expect(play(deleted.state, succeeded("tmp/sub/", 2, [])).state).toBe(deleted.state)
  })

  test("is dropped when its parent's new entries stop listing it", () => {
    const rows = [diff("outer/")]

    const nested = play(
      INITIAL_REVIEW_FOLDER_STATE,
      context(rows, ["outer/"]),
      succeeded("outer/", 1, [diff("outer/inner/")]),
      context(rows, ["outer/", "outer/inner/"]),
    ).state

    // New rows refresh the parent while the nested folder still loads.
    const refreshed = play(nested, context([...rows], ["outer/", "outer/inner/"]), succeeded("outer/", 3, []))

    expect(refreshed.effects).toEqual([fetch("outer/", 3), { type: "abort", attempt: 2 }])
    expect(reviewFolderCandidates(rows, refreshed.state, "tree", () => undefined)).toEqual(["outer/"])
  })
})

// A failed or hung folder load used to look like an empty folder, and opening it again did nothing.
describe("a folder that cannot load", () => {
  const rows = [diff("new-dir/")]

  test("retries a rejected load with backoff, then shows that it failed", () => {
    const opened = play(INITIAL_REVIEW_FOLDER_STATE, context(rows, ["new-dir/"])).state

    const retried = play(
      opened,
      ...Array.from({ length: REVIEW_FOLDER_RETRIES }, (_, index) => failed("new-dir/", index + 1)),
    )

    expect(retried.effects).toEqual([
      fetch("new-dir/", 2, git, 1000),
      fetch("new-dir/", 3, git, 2000),
      fetch("new-dir/", 4, git, 4000),
    ])
    expect(reviewFolderLabels(retried.state, format)).toEqual(new Map())

    const failure = play(retried.state, failed("new-dir/", 4))

    expect(failure.effects).toEqual([])
    expect(reviewFolderLabels(failure.state, format)).toEqual(new Map([["new-dir", "Couldn't load changes"]]))
    expect(files(rows, failure.state)).toEqual(["new-dir/"])
  })

  test("shows a timed-out load failed at once, and loads it when collapsed and expanded again", () => {
    const failure = play(INITIAL_REVIEW_FOLDER_STATE, context(rows, ["new-dir/"]), {
      type: "fetch.timed-out",
      folder: "new-dir/",
      attempt: 1,
    }).state

    expect(reviewFolderLabels(failure, format)).toEqual(new Map([["new-dir", "Couldn't load changes"]]))

    const collapsed = play(failure, context(rows, []))

    expect(reviewFolderLabels(collapsed.state, format)).toEqual(new Map())

    const reopened = play(
      collapsed.state,
      context(rows, ["new-dir/"]),
      succeeded("new-dir/", 2, [diff("new-dir/a.ts")]),
    )

    expect(reopened.effects).toEqual([fetch("new-dir/", 2)])
    expect(files(rows, reopened.state)).toEqual(["new-dir/", "new-dir/a.ts"])
    expect(reviewFolderLabels(reopened.state, format)).toEqual(new Map([["new-dir", "1"]]))
  })

  test("collapsing a loading folder cancels the read and ignores its late failure", () => {
    const state = play(
      INITIAL_REVIEW_FOLDER_STATE,
      context(rows, ["new-dir/"]),
      context(rows, []),
      failed("new-dir/", 1),
    )

    expect(state.effects).toEqual([fetch("new-dir/", 1), { type: "abort", attempt: 1 }])
    expect(state.state).toMatchObject({ folders: new Map() })
  })

  test("Try again, a reconnect and new changes retry an expanded failed folder", () => {
    const failure = play(INITIAL_REVIEW_FOLDER_STATE, context(rows, ["new-dir/"]), {
      type: "fetch.timed-out",
      folder: "new-dir/",
      attempt: 1,
    }).state

    expect(play(failure, { type: "retry" }).effects).toEqual([fetch("new-dir/", 2)])
    expect(play(failure, context([...rows], ["new-dir/"])).effects).toEqual([fetch("new-dir/", 2)])

    const offline = play(failure, context(rows, ["new-dir/"], { connected: false }))

    expect(offline.state).toMatchObject({ folders: new Map() })
    expect(play(offline.state, { type: "retry" }).effects).toEqual([])
    expect(play(offline.state, context(rows, ["new-dir/"])).effects).toEqual([fetch("new-dir/", 2)])
  })
})

// Switching mode or directory reset the folders in an effect after the diffs had already been derived from them.
describe("another source", () => {
  const rows = [diff("tmp/")]

  test("drops the folders and requests in the same transition and ignores their late answers", () => {
    const loading = play(INITIAL_REVIEW_FOLDER_STATE, context(rows, ["tmp/"])).state
    const branch = { ...git, mode: "branch" as const }
    const switched = play(loading, context(rows, ["tmp/"], { source: branch }))

    expect(switched.effects).toEqual([{ type: "abort", attempt: 1 }, fetch("tmp/", 2, branch)])
    expect(play(switched.state, succeeded("tmp/", 1, [diff("tmp/stale.ts")])).state).toBe(switched.state)

    const moved = play(switched.state, context(rows, ["tmp/"], { source: { ...branch, directory: "C:/repo/sub" } }))

    expect(moved.effects).toEqual([
      { type: "abort", attempt: 2 },
      fetch("tmp/", 3, { ...branch, directory: "C:/repo/sub" }),
    ])
  })

  test("a turn's changes stop folder loading", () => {
    const loaded = play(INITIAL_REVIEW_FOLDER_STATE, context(rows, ["tmp/"]), succeeded("tmp/", 1, [diff("tmp/a.ts")]))
    const turn = play(loaded.state, context(rows, ["tmp/"], { source: undefined }))

    expect(turn.state).toEqual({ status: "inactive", issued: 1 })
    expect(files(rows, turn.state)).toEqual(["tmp/"])
    expect(play(turn.state, failed("tmp/", 1)).state).toBe(turn.state)
  })
})

describe("refreshing", () => {
  const rows = [diff("tmp/")]

  test("a change during the first load loads once more with the first answer shown", () => {
    const state = play(
      INITIAL_REVIEW_FOLDER_STATE,
      context(rows, ["tmp/"]),
      { type: "refresh" },
      { type: "refresh" },
      succeeded("tmp/", 1, [diff("tmp/a.ts")]),
    )

    expect(state.effects).toEqual([fetch("tmp/", 1), fetch("tmp/", 2)])
    expect(files(rows, state.state)).toEqual(["tmp/", "tmp/a.ts"])

    const failedRefresh = play(state.state, failed("tmp/", 2))

    expect(failedRefresh.effects).toEqual([])
    expect(files(rows, failedRefresh.state)).toEqual(["tmp/", "tmp/a.ts"])
  })

  test("new changes wait for a collapsed folder to reopen, and a disconnect keeps its entries", () => {
    const loaded = play(INITIAL_REVIEW_FOLDER_STATE, context(rows, ["tmp/"]), succeeded("tmp/", 1, [diff("tmp/a.ts")]))
    const next = [...rows]
    const closed = play(loaded.state, context(next, []))
    expect(closed.effects).toEqual([])
    expect(files(next, closed.state)).toContain("tmp/a.ts")
    const reloaded = play(closed.state, context(next, ["tmp/"]))

    expect(reloaded.effects).toEqual([fetch("tmp/", 2)])

    const offline = play(reloaded.state, context(next, ["tmp/"], { connected: false }))

    expect(offline.effects).toEqual([{ type: "abort", attempt: 2 }])
    expect(files(next, offline.state)).toEqual(["tmp/", "tmp/a.ts"])
    expect(play(offline.state, context(next, ["tmp/"])).effects).toEqual([fetch("tmp/", 3)])
  })
})

test("disposal aborts every request and ignores later events", () => {
  const rows = [diff("a/"), diff("b/")]
  const loading = play(INITIAL_REVIEW_FOLDER_STATE, context(rows, ["a/", "b/"]))

  expect(loading.effects).toEqual([fetch("a/", 1), fetch("b/", 2)])

  const disposed = play(loading.state, { type: "disposed" })

  expect(disposed.effects).toEqual([
    { type: "abort", attempt: 1 },
    { type: "abort", attempt: 2 },
  ])

  for (const event of [succeeded("a/", 1, []), context(rows, []), { type: "retry" }] satisfies ReviewFolderEvent[])
    expect(transitionReviewFolders(disposed.state, event).state).toBe(disposed.state)
})
