import { expect, test } from "bun:test"
import { Schema } from "effect"
import { GitWorkspace } from "../src/git-workspace.js"

test("Git workspace wire contracts preserve index state and omit absent optional fields", () => {
  const status = {
    root: "/repo",
    detached: false,
    unborn: true,
    ahead: 0,
    behind: 0,
    branch: undefined,
    entries: [
      { path: "file.txt", index: "M", worktree: "M", conflicted: false, untracked: false, originalPath: undefined },
    ],
  }
  const encoded = Schema.encodeSync(GitWorkspace.Status)(status)
  expect(Schema.decodeUnknownSync(GitWorkspace.Status)(encoded)).toMatchObject({ root: "/repo", unborn: true })
  expect(encoded).not.toHaveProperty("branch")
  expect(encoded.entries[0]).not.toHaveProperty("originalPath")
  expect(encoded.entries[0]).toMatchObject({ index: "M", worktree: "M" })
  expect(() => Schema.decodeUnknownSync(GitWorkspace.PathsInput)({ paths: [] })).toThrow()
  expect(() => Schema.decodeUnknownSync(GitWorkspace.LogInput)({ limit: 201 })).toThrow()
  expect(() => Schema.decodeUnknownSync(GitWorkspace.LogInput)({ offset: -1 })).toThrow()
  expect(() => Schema.decodeUnknownSync(GitWorkspace.DiffInput)({ ref: "HEAD", context: 101 })).toThrow()
})

test("Git workspace failures retain their typed code and operation on the wire", () => {
  const error = new GitWorkspace.OperationError({
    operation: "push",
    code: "rejected",
    message: "Remote advanced",
    exitCode: 1,
  })
  expect(Schema.encodeSync(GitWorkspace.OperationError)(error)).toMatchObject({
    _tag: "GitWorkspaceError",
    operation: "push",
    code: "rejected",
    message: "Remote advanced",
    exitCode: 1,
  })
})
