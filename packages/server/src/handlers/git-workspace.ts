import { GitWorkspace } from "@opencode/core/git-workspace"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

const call = <A>(body: (git: GitWorkspace.Interface) => Effect.Effect<A, GitWorkspace.OperationError>) =>
  response(
    Effect.gen(function* () {
      const git = yield* GitWorkspace.Service
      return yield* body(git)
    }),
  )

export const GitWorkspaceHandler = HttpApiBuilder.group(Api, "server.git", (handlers) =>
  handlers
    .handle("git.workspace.status", () => call((git) => git.status()))
    .handle("git.workspace.stage", (ctx) => call((git) => git.stage(ctx.payload)))
    .handle("git.workspace.unstage", (ctx) => call((git) => git.unstage(ctx.payload)))
    .handle("git.workspace.commit", (ctx) => call((git) => git.commit(ctx.payload)))
    .handle("git.workspace.branch.list", () => call((git) => git.branches()))
    .handle("git.workspace.branch.create", (ctx) => call((git) => git.createBranch(ctx.payload)))
    .handle("git.workspace.branch.switch", (ctx) => call((git) => git.switchBranch(ctx.payload)))
    .handle("git.workspace.remote.list", () => call((git) => git.remotes()))
    .handle("git.workspace.remote.add", (ctx) => call((git) => git.addRemote(ctx.payload)))
    .handle("git.workspace.remote.remove", (ctx) => call((git) => git.removeRemote(ctx.payload)))
    .handle("git.workspace.fetch", (ctx) => call((git) => git.fetch(ctx.payload)))
    .handle("git.workspace.pull", (ctx) => call((git) => git.pull(ctx.payload)))
    .handle("git.workspace.push", (ctx) => call((git) => git.push(ctx.payload)))
    .handle("git.workspace.log", (ctx) => call((git) => git.log(ctx.query)))
    .handle("git.workspace.diff", (ctx) => call((git) => git.diff(ctx.query)))
    .handle("git.workspace.stash.list", () => call((git) => git.stashes()))
    .handle("git.workspace.stash.create", (ctx) => call((git) => git.createStash(ctx.payload)))
    .handle("git.workspace.stash.apply", (ctx) => call((git) => git.applyStash(ctx.payload)))
    .handle("git.workspace.stash.pop", (ctx) => call((git) => git.popStash(ctx.payload)))
    .handle("git.workspace.stash.drop", (ctx) => call((git) => git.dropStash(ctx.payload))),
)
