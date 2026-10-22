import { GitWorkspace } from "@opencode/schema/git-workspace"
import { FileDiff } from "@opencode/schema/file-diff"
import { Location } from "@opencode/schema/location"
import { Context, Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const root = "/api/git-workspace"
const mutation = {
  query: LocationQuery,
  success: Location.response(GitWorkspace.Status),
  error: GitWorkspace.OperationError,
}
const read = { query: LocationQuery, error: GitWorkspace.OperationError }
const describe = (identifier: string, summary: string) =>
  Context.merge(locationQueryOpenApi, OpenApi.annotations({ identifier, summary }))

export const GitWorkspaceGroup = HttpApiGroup.make("server.git")
  .add(
    HttpApiEndpoint.get("git.workspace.status", `${root}/status`, {
      ...read,
      success: Location.response(GitWorkspace.Status),
    }).annotateMerge(describe("git.workspace.status", "Read Git index, worktree, conflicts and upstream status")),
  )
  .add(
    HttpApiEndpoint.post("git.workspace.stage", `${root}/stage`, {
      ...mutation,
      payload: GitWorkspace.PathsInput,
    }).annotateMerge(describe("git.workspace.stage", "Stage explicit repository-relative paths")),
  )
  .add(
    HttpApiEndpoint.post("git.workspace.unstage", `${root}/unstage`, {
      ...mutation,
      payload: GitWorkspace.PathsInput,
    }).annotateMerge(describe("git.workspace.unstage", "Unstage paths while preserving working files")),
  )
  .add(
    HttpApiEndpoint.post("git.workspace.commit", `${root}/commit`, {
      ...mutation,
      payload: GitWorkspace.CommitInput,
    }).annotateMerge(describe("git.workspace.commit", "Commit the existing index")),
  )
  .add(
    HttpApiEndpoint.get("git.workspace.branch.list", `${root}/branch`, {
      ...read,
      success: Location.response(Schema.Array(GitWorkspace.Branch)),
    }).annotateMerge(describe("git.workspace.branch.list", "List local and remote tracking branches")),
  )
  .add(
    HttpApiEndpoint.post("git.workspace.branch.create", `${root}/branch`, {
      ...mutation,
      payload: GitWorkspace.BranchCreateInput,
    }).annotateMerge(describe("git.workspace.branch.create", "Create a branch without resetting an existing branch")),
  )
  .add(
    HttpApiEndpoint.post("git.workspace.branch.switch", `${root}/branch/switch`, {
      ...mutation,
      payload: GitWorkspace.NameInput,
    }).annotateMerge(describe("git.workspace.branch.switch", "Switch to an existing local branch without force")),
  )
  .add(
    HttpApiEndpoint.get("git.workspace.remote.list", `${root}/remote`, {
      ...read,
      success: Location.response(Schema.Array(GitWorkspace.Remote)),
    }).annotateMerge(describe("git.workspace.remote.list", "List configured remotes with redacted credentials")),
  )
  .add(
    HttpApiEndpoint.post("git.workspace.remote.add", `${root}/remote`, {
      ...mutation,
      payload: GitWorkspace.RemoteAddInput,
    }).annotateMerge(describe("git.workspace.remote.add", "Add an explicitly requested remote without fetching")),
  )
  .add(
    HttpApiEndpoint.delete("git.workspace.remote.remove", `${root}/remote`, {
      ...mutation,
      payload: GitWorkspace.NameInput,
    }).annotateMerge(describe("git.workspace.remote.remove", "Remove an explicitly selected remote")),
  )
  .add(
    HttpApiEndpoint.post("git.workspace.fetch", `${root}/fetch`, {
      ...mutation,
      payload: GitWorkspace.SyncInput,
    }).annotateMerge(describe("git.workspace.fetch", "Fetch a registered remote without pruning or force")),
  )
  .add(
    HttpApiEndpoint.post("git.workspace.pull", `${root}/pull`, {
      ...mutation,
      payload: GitWorkspace.SyncInput,
    }).annotateMerge(describe("git.workspace.pull", "Fetch and fast-forward a clean working tree")),
  )
  .add(
    HttpApiEndpoint.post("git.workspace.push", `${root}/push`, {
      ...mutation,
      payload: GitWorkspace.SyncInput,
    }).annotateMerge(describe("git.workspace.push", "Push the current commit to one branch without force")),
  )
  .add(
    HttpApiEndpoint.get("git.workspace.log", `${root}/log`, {
      ...read,
      query: Schema.Struct({
        ...LocationQuery.fields,
        ref: Schema.optional(Schema.String),
        limit: Schema.NumberFromString.pipe(Schema.decodeTo(GitWorkspace.LogLimit), Schema.optional),
        offset: Schema.NumberFromString.pipe(Schema.decodeTo(GitWorkspace.LogOffset), Schema.optional),
      }),
      success: Location.response(GitWorkspace.Log),
    }).annotateMerge(describe("git.workspace.log", "Read bounded commit history (default 50, maximum 200)")),
  )
  .add(
    HttpApiEndpoint.get("git.workspace.diff", `${root}/diff`, {
      ...read,
      query: Schema.Struct({
        ...LocationQuery.fields,
        ref: Schema.String,
        path: Schema.optional(Schema.String),
        context: Schema.NumberFromString.pipe(Schema.decodeTo(GitWorkspace.DiffContext), Schema.optional),
      }),
      success: Location.response(Schema.Array(FileDiff.Info)),
    }).annotateMerge(
      describe("git.workspace.diff", "Review a commit against its first parent, optionally scoped to one path"),
    ),
  )
  .add(
    HttpApiEndpoint.get("git.workspace.stash.list", `${root}/stash`, {
      ...read,
      success: Location.response(Schema.Array(GitWorkspace.Stash)),
    }).annotateMerge(describe("git.workspace.stash.list", "List saved stashes")),
  )
  .add(
    HttpApiEndpoint.post("git.workspace.stash.create", `${root}/stash`, {
      ...mutation,
      payload: GitWorkspace.StashCreateInput,
    }).annotateMerge(describe("git.workspace.stash.create", "Save tracked changes and optionally untracked files")),
  )
  .add(
    HttpApiEndpoint.post("git.workspace.stash.apply", `${root}/stash/apply`, {
      ...mutation,
      payload: GitWorkspace.StashInput,
    }).annotateMerge(describe("git.workspace.stash.apply", "Apply an explicitly selected stash")),
  )
  .add(
    HttpApiEndpoint.post("git.workspace.stash.pop", `${root}/stash/pop`, {
      ...mutation,
      payload: GitWorkspace.StashInput,
    }).annotateMerge(describe("git.workspace.stash.pop", "Apply a stash and remove it only after success")),
  )
  .add(
    HttpApiEndpoint.post("git.workspace.stash.drop", `${root}/stash/drop`, {
      ...mutation,
      payload: GitWorkspace.StashInput,
    }).annotateMerge(describe("git.workspace.stash.drop", "Drop an explicitly selected stash")),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "git.workspace",
      description: "Explicit Git workspace operations; no automatic force or hard reset.",
    }),
  )
