export * as GitWorkspace from "./git-workspace.js"

import { Schema } from "effect"
import { NonNegativeInt, PositiveInt, optional } from "./schema.js"

const Text = Schema.String.check(Schema.isNonEmpty())

export const Entry = Schema.Struct({
  path: Schema.String,
  originalPath: optional(Schema.String),
  index: Schema.String,
  worktree: Schema.String,
  conflicted: Schema.Boolean,
  untracked: Schema.Boolean,
  submodule: optional(Schema.String),
}).annotate({ identifier: "GitWorkspace.Entry" })
export interface Entry extends Schema.Schema.Type<typeof Entry> {}

export const Status = Schema.Struct({
  root: Schema.String,
  branch: optional(Schema.String),
  head: optional(Schema.String),
  upstream: optional(Schema.String),
  detached: Schema.Boolean,
  unborn: Schema.Boolean,
  ahead: NonNegativeInt,
  behind: NonNegativeInt,
  entries: Schema.Array(Entry),
}).annotate({ identifier: "GitWorkspace.Status" })
export interface Status extends Schema.Schema.Type<typeof Status> {}

export const Branch = Schema.Struct({
  name: Schema.String,
  ref: Schema.String,
  hash: Schema.String,
  current: Schema.Boolean,
  remote: Schema.Boolean,
  upstream: optional(Schema.String),
  ahead: NonNegativeInt,
  behind: NonNegativeInt,
}).annotate({ identifier: "GitWorkspace.Branch" })
export interface Branch extends Schema.Schema.Type<typeof Branch> {}

export const Remote = Schema.Struct({
  name: Schema.String,
  fetchURL: Schema.String,
  pushURL: Schema.String,
}).annotate({ identifier: "GitWorkspace.Remote" })
export interface Remote extends Schema.Schema.Type<typeof Remote> {}

export const Commit = Schema.Struct({
  hash: Schema.String,
  parents: Schema.Array(Schema.String),
  authorName: Schema.String,
  authorEmail: Schema.String,
  timestamp: NonNegativeInt,
  subject: Schema.String,
}).annotate({ identifier: "GitWorkspace.Commit" })
export interface Commit extends Schema.Schema.Type<typeof Commit> {}

export const Log = Schema.Struct({
  items: Schema.Array(Commit),
  hasMore: Schema.Boolean,
}).annotate({ identifier: "GitWorkspace.Log" })
export interface Log extends Schema.Schema.Type<typeof Log> {}

export const Stash = Schema.Struct({
  ref: Schema.String,
  hash: Schema.String,
  message: Schema.String,
  timestamp: NonNegativeInt,
}).annotate({ identifier: "GitWorkspace.Stash" })
export interface Stash extends Schema.Schema.Type<typeof Stash> {}

export const PathsInput = Schema.Struct({ paths: Schema.NonEmptyArray(Text) }).annotate({
  identifier: "GitWorkspace.PathsInput",
})
export interface PathsInput extends Schema.Schema.Type<typeof PathsInput> {}

export const CommitInput = Schema.Struct({ message: Text }).annotate({ identifier: "GitWorkspace.CommitInput" })
export interface CommitInput extends Schema.Schema.Type<typeof CommitInput> {}

export const BranchCreateInput = Schema.Struct({
  name: Text,
  startPoint: optional(Text),
  switch: optional(Schema.Boolean),
}).annotate({ identifier: "GitWorkspace.BranchCreateInput" })
export interface BranchCreateInput extends Schema.Schema.Type<typeof BranchCreateInput> {}

export const NameInput = Schema.Struct({ name: Text }).annotate({ identifier: "GitWorkspace.NameInput" })
export interface NameInput extends Schema.Schema.Type<typeof NameInput> {}

export const RemoteAddInput = Schema.Struct({ name: Text, url: Text }).annotate({
  identifier: "GitWorkspace.RemoteAddInput",
})
export interface RemoteAddInput extends Schema.Schema.Type<typeof RemoteAddInput> {}

export const SyncInput = Schema.Struct({ remote: optional(Text), branch: optional(Text) }).annotate({
  identifier: "GitWorkspace.SyncInput",
})
export interface SyncInput extends Schema.Schema.Type<typeof SyncInput> {}

export const LogLimit = PositiveInt.check(Schema.isLessThanOrEqualTo(200)).annotate({
  identifier: "GitWorkspace.LogLimit",
})
export type LogLimit = Schema.Schema.Type<typeof LogLimit>
export const LogOffset = NonNegativeInt.check(Schema.isLessThanOrEqualTo(100_000)).annotate({
  identifier: "GitWorkspace.LogOffset",
})
export type LogOffset = Schema.Schema.Type<typeof LogOffset>
export const LogInput = Schema.Struct({
  ref: optional(Text),
  limit: optional(LogLimit),
  offset: optional(LogOffset),
}).annotate({ identifier: "GitWorkspace.LogInput" })
export interface LogInput extends Schema.Schema.Type<typeof LogInput> {}

export const DiffContext = NonNegativeInt.check(Schema.isLessThanOrEqualTo(100)).annotate({
  identifier: "GitWorkspace.DiffContext",
})
export type DiffContext = Schema.Schema.Type<typeof DiffContext>
export const DiffInput = Schema.Struct({
  ref: Text,
  path: optional(Text),
  context: optional(DiffContext),
}).annotate({ identifier: "GitWorkspace.DiffInput" })
export interface DiffInput extends Schema.Schema.Type<typeof DiffInput> {}

export const StashCreateInput = Schema.Struct({
  message: optional(Text),
  includeUntracked: optional(Schema.Boolean),
}).annotate({ identifier: "GitWorkspace.StashCreateInput" })
export interface StashCreateInput extends Schema.Schema.Type<typeof StashCreateInput> {}

export const StashInput = Schema.Struct({ ref: Text }).annotate({ identifier: "GitWorkspace.StashInput" })
export interface StashInput extends Schema.Schema.Type<typeof StashInput> {}

export class OperationError extends Schema.TaggedError<OperationError>()(
  "GitWorkspaceError",
  {
    operation: Schema.String,
    code: Schema.Literals([
      "not-repository",
      "invalid-input",
      "conflict",
      "not-found",
      "empty-index",
      "rejected",
      "authentication",
      "command-failed",
      "output-limit",
    ]),
    message: Schema.String,
    exitCode: optional(Schema.Int),
  },
  { httpApiStatus: 422, identifier: "GitWorkspaceOperationError" },
) {}
