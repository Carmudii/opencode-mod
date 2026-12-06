import { describe, expect, test } from "bun:test"
import {
  compareReviewFilenames,
  reviewFileList,
  expandReviewFolders,
  reviewDiffDirectory,
  reviewDiffNeedsLoad,
  sortReviewPaths,
} from "./kinds"

describe("reviewDiffNeedsLoad", () => {
  test("loads changed files whose aggregate patch has no hunks", () => {
    expect(
      reviewDiffNeedsLoad({
        file: "src/a.ts",
        additions: 1,
        deletions: 0,
        status: "modified",
        patch: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts",
      }),
    ).toBe(true)
  })

  test("keeps complete patches and empty changes", () => {
    expect(
      reviewDiffNeedsLoad({
        file: "src/a.ts",
        additions: 1,
        deletions: 0,
        status: "modified",
        patch: "@@ -0,0 +1 @@\n+value",
      }),
    ).toBe(false)
    expect(reviewDiffNeedsLoad({ file: "empty.txt", patch: "", additions: 0, deletions: 0, status: "modified" })).toBe(
      false,
    )
  })

  // The preview shows them from the file, so a patch request for them was wasted.
  test("never loads a patch for images and audio", () => {
    expect(
      reviewDiffNeedsLoad({ file: "assets/preview.png", patch: "", additions: 1, deletions: 0, status: "added" }),
    ).toBe(false)
    expect(
      reviewDiffNeedsLoad({ file: "sounds/ping.mp3", patch: "", additions: 1, deletions: 0, status: "added" }),
    ).toBe(false)
  })
})

describe("reviewDiffDirectory", () => {
  test("scopes nested files to their parent directory", () => {
    expect(reviewDiffDirectory("/repo", "src/lib/a.ts")).toBe("/repo/src/lib")
    expect(reviewDiffDirectory("C:\\repo", "src/lib/a.ts")).toBe("C:\\repo\\src\\lib")
  })

  test("does not rescope root files", () => {
    expect(reviewDiffDirectory("/repo/", "README.md")).toBe("/repo")
    expect(reviewDiffDirectory("/", "README.md")).toBe("/")
    expect(reviewDiffDirectory("C:\\", "README.md")).toBe("C:\\")
    expect(reviewDiffDirectory("/", "src/a.ts")).toBe("/src")
    expect(reviewDiffDirectory("C:\\", "src/a.ts")).toBe("C:\\src")
  })
})

describe("reviewFileList", () => {
  test("orders visible names naturally and breaks ties by full path", () => {
    const paths = ["a/Zebra.swift", "z/Alpha.swift", "src/Test10", "lib/Test2", "src/Test2", "a/Alpha.swift"]
    const sorted = ["a/Alpha.swift", "z/Alpha.swift", "lib/Test2", "src/Test2", "src/Test10", "a/Zebra.swift"]
    expect(paths.toSorted(compareReviewFilenames)).toEqual(sorted)
    expect(paths.toReversed().toSorted(compareReviewFilenames)).toEqual(sorted)
  })

  test("keeps absolute files outside relative submodule groups", () => {
    const row = { patch: "", additions: 0, deletions: 0, status: "modified" as const }

    const rows = [
      { ...row, file: "tmp/", submodule: true as const },
      { ...row, file: "/tmp/Alpha.swift" },
    ]

    expect(reviewFileList(rows, () => false).paths).toEqual(["/tmp/Alpha.swift", "tmp/"])
  })

  test("only Git's slash separator establishes a submodule ancestor", () => {
    const file = "lib\\Widget.swift"
    const module = "vendor\\sdk/"
    const child = module + "Nested.swift"

    const rows = ["lib/", file, module, child].map((file) => ({
      file,
      patch: "",
      additions: 0,
      deletions: 0,
      status: "added" as const,
      submodule: file.endsWith("/") ? (true as const) : undefined,
    }))

    expect(reviewFileList(rows, () => false).paths).toEqual(["lib/", module, file])
    expect(reviewFileList(rows, (folder) => folder === "vendor/sdk").paths).toEqual(["lib/", module, child, file])
  })

  test("keeps nested submodules contiguous and omits ordinary folder summaries", () => {
    const files = [
      "a/Zebra",
      "vendor/SDK/",
      "vendor/SDK/Zed",
      "vendor/SDK/sub/Lib/",
      "vendor/SDK/sub/Lib/A",
      "vendor/SDK/Beta",
      "z/Alpha",
      "drafts/",
    ]

    const rows = files.map((file) => ({
      file,
      patch: "",
      additions: 0,
      deletions: 0,
      status: "added" as const,
      submodule: file.endsWith("/") && file !== "drafts/" ? (true as const) : undefined,
    }))

    expect(reviewFileList(rows, () => true).paths).toEqual([
      "z/Alpha",
      "vendor/SDK/",
      "vendor/SDK/Beta",
      "vendor/SDK/sub/Lib/",
      "vendor/SDK/sub/Lib/A",
      "vendor/SDK/Zed",
      "a/Zebra",
    ])
    expect(reviewFileList(rows, () => false).paths).toEqual(["z/Alpha", "vendor/SDK/", "a/Zebra"])
  })
})

describe("sortReviewPaths", () => {
  test("orders navigation depth-first with directories before sibling files", () => {
    const paths = ["README.md", "src/a.ts", "src/lib/z.ts", "docs/guide.md", "src/lib/b.ts"]

    expect(sortReviewPaths(paths)).toEqual(["docs/guide.md", "src/lib/b.ts", "src/lib/z.ts", "src/a.ts", "README.md"])
    expect(paths[0]).toBe("README.md")
  })

  test("preserves original paths for selection", () => {
    expect(sortReviewPaths(["README.md", "src\\lib\\a.ts", "/docs//guide.md/"])).toEqual([
      "/docs//guide.md/",
      "src\\lib\\a.ts",
      "README.md",
    ])
  })
})

describe("expandReviewFolders", () => {
  test("lists an opened untracked folder's entries after its row, without changing the top-level rows", () => {
    const row = (file: string) => ({ file, patch: "", additions: 0, deletions: 0, status: "added" as const })
    const rows = [row("keep.txt"), row("research/")]
    const inside = [...Array.from({ length: 50 }, (_, index) => row(`research/${index}.md`)), row("research/deep/")]

    expect(expandReviewFolders(rows, new Map()).map((diff) => diff.file)).toEqual(["keep.txt", "research/"])

    const expanded = expandReviewFolders(
      rows,
      new Map([
        ["research/", inside],
        ["research/deep/", [row("research/deep/inner.md")]],
      ]),
    ).map((diff) => diff.file)

    expect(expanded).toHaveLength(54)
    expect(expanded.slice(0, 3)).toEqual(["keep.txt", "research/", "research/0.md"])
    expect(expanded.slice(-2)).toEqual(["research/deep/", "research/deep/inner.md"])

    // A listing that stopped early ends with a `more` entry for the folder itself, which stays out of the rows.
    const stopped = expandReviewFolders(
      rows,
      new Map([["research/", [row("research/a.md"), { ...row("research/"), more: true as const }]]]),
    )

    expect(stopped.map((diff) => diff.file)).toEqual(["keep.txt", "research/", "research/a.md"])
  })
})
