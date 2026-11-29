export * as GitWorkspace from "./git-workspace.js"

import path from "node:path"
import { Context, Effect, Layer } from "effect"
import { ChildProcess } from "effect/process"
import { AppProcess } from "@opencode/util/process"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FileDiff } from "@opencode/schema/file-diff"
import {
  Branch,
  BranchCreateInput,
  Commit,
  CommitInput,
  DiffInput,
  Entry,
  Log,
  LogInput,
  NameInput,
  OperationError,
  PathsInput,
  Remote,
  RemoteAddInput,
  Stash,
  StashCreateInput,
  StashInput,
  Status,
  SyncInput,
} from "@opencode/schema/git-workspace"
import { Environment } from "./environment/index.js"
import { Git } from "./git.js"
import { Location } from "./location.js"
import { RelativePath } from "./schema.js"
import { KeyedMutex } from "./effect/keyed-mutex.js"
import { gitExecutable } from "./util/git-executable.js"

export { OperationError }

export interface Interface {
  readonly status: () => Effect.Effect<Status, OperationError>
  readonly stage: (input: PathsInput) => Effect.Effect<Status, OperationError>
  readonly unstage: (input: PathsInput) => Effect.Effect<Status, OperationError>
  readonly commit: (input: CommitInput) => Effect.Effect<Status, OperationError>
  readonly branches: () => Effect.Effect<readonly Branch[], OperationError>
  readonly createBranch: (input: BranchCreateInput) => Effect.Effect<Status, OperationError>
  readonly switchBranch: (input: NameInput) => Effect.Effect<Status, OperationError>
  readonly remotes: () => Effect.Effect<readonly Remote[], OperationError>
  readonly addRemote: (input: RemoteAddInput) => Effect.Effect<Status, OperationError>
  readonly removeRemote: (input: NameInput) => Effect.Effect<Status, OperationError>
  readonly fetch: (input: SyncInput) => Effect.Effect<Status, OperationError>
  readonly pull: (input: SyncInput) => Effect.Effect<Status, OperationError>
  readonly push: (input: SyncInput) => Effect.Effect<Status, OperationError>
  readonly log: (input: LogInput) => Effect.Effect<Log, OperationError>
  readonly diff: (input: DiffInput) => Effect.Effect<readonly FileDiff.Info[], OperationError>
  readonly stashes: () => Effect.Effect<readonly Stash[], OperationError>
  readonly createStash: (input: StashCreateInput) => Effect.Effect<Status, OperationError>
  readonly applyStash: (input: StashInput) => Effect.Effect<Status, OperationError>
  readonly popStash: (input: StashInput) => Effect.Effect<Status, OperationError>
  readonly dropStash: (input: StashInput) => Effect.Effect<Status, OperationError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/GitWorkspace") {}

// Locations may share a repository, and linked worktrees share refs and stashes.
const locks = KeyedMutex.makeUnsafe<string>()

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const environment = yield* Environment.Service
    const location = yield* Location.Service
    const git = yield* Git.Service
    const proc = yield* AppProcess.Service

    const raw = Effect.fnUntraced(function* (
      repository: Git.Repository,
      operation: string,
      args: string[],
      stdin?: string,
    ) {
      const result = yield* proc
        .run(
          ChildProcess.make(
            gitExecutable(),
            ["--no-pager", "-c", "core.quotepath=false", "-c", "protocol.ext.allow=never", ...args],
            {
              cwd: repository.worktree,
              extendEnv: true,
              env: { GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true", LC_ALL: "C" },
              stdin: stdin === undefined ? "ignore" : "pipe",
            },
          ),
          { stdin, timeout: "2 minutes", maxOutputBytes: 8 * 1024 * 1024, maxErrorBytes: 16 * 1024 },
        )
        .pipe(Effect.mapError(() => failure(operation, "command-failed", "Git could not start or did not complete")))
      if (result.stdoutTruncated)
        return yield* failure(operation, "output-limit", "Git output exceeded the response limit; narrow the request")
      return {
        exitCode: result.exitCode,
        text: result.stdout.toString("utf8"),
        // Truncation may remove a credential's closing delimiter, making partial URLs unsafe to display.
        stderr: result.stderrTruncated
          ? "Git error output was truncated; details omitted to protect credentials"
          : result.stderr.toString("utf8"),
      }
    })

    const run = Effect.fnUntraced(function* (
      repository: Git.Repository,
      operation: string,
      args: string[],
      stdin?: string,
    ) {
      const result = yield* raw(repository, operation, args, stdin)
      if (result.exitCode !== 0) return yield* commandFailure(operation, result)
      return result.text
    })

    const repository = Effect.fnUntraced(function* (operation: string) {
      if (!environment.local)
        return yield* failure(operation, "rejected", "Git workspace operations require a local repository")
      const found = yield* git.repo.discover(location.directory)
      if (!found) return yield* failure(operation, "not-repository", "The selected location is not a Git repository")
      return found
    })

    const status = Effect.fnUntraced(function* (repo: Git.Repository) {
      const text = yield* run(repo, "status", [
        "--no-optional-locks",
        "status",
        "--porcelain=v2",
        "--branch",
        "--untracked-files=all",
        "--renames",
        "-z",
      ])
      return parseStatus(repo.worktree, text)
    })

    const read = <A>(operation: string, body: (repo: Git.Repository) => Effect.Effect<A, OperationError>) =>
      Effect.gen(function* () {
        const repo = yield* repository(operation)
        return yield* body(repo)
      })

    const mutate = (operation: string, body: (repo: Git.Repository) => Effect.Effect<unknown, OperationError>) =>
      read(operation, (repo) =>
        locks.withLock(repo.commonDirectory)(body(repo).pipe(Effect.andThen(() => status(repo)))),
      )

    const validBranch = Effect.fnUntraced(function* (repo: Git.Repository, operation: string, name: string) {
      if (!name || name.startsWith("-") || name.includes("\0"))
        return yield* failure(operation, "invalid-input", "A valid branch name is required")
      const checked = yield* raw(repo, operation, ["check-ref-format", `refs/heads/${name}`])
      if (checked.exitCode !== 0) return yield* failure(operation, "invalid-input", "Invalid branch name")
    })

    const resolve = Effect.fnUntraced(function* (repo: Git.Repository, operation: string, ref: string) {
      if (!ref || ref.startsWith("-") || ref.includes("\0"))
        return yield* failure(operation, "invalid-input", "A valid commit reference is required")
      const result = yield* raw(repo, operation, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])
      if (result.exitCode !== 0) return yield* failure(operation, "not-found", "The requested commit does not exist")
      return result.text.trim()
    })

    const remoteNames = (repo: Git.Repository, operation: string) =>
      run(repo, operation, ["remote"]).pipe(Effect.map((text) => text.trim().split("\n").filter(Boolean)))

    const requireRemote = Effect.fnUntraced(function* (repo: Git.Repository, operation: string, name: string) {
      yield* validRemoteName(operation, name)
      if (!(yield* remoteNames(repo, operation)).includes(name))
        return yield* failure(operation, "not-found", "The requested remote does not exist")
    })

    const syncTarget = Effect.fnUntraced(function* (repo: Git.Repository, operation: string, input: SyncInput) {
      const current = yield* status(repo)
      const configuredRemote = current.branch
        ? yield* raw(repo, operation, ["config", "--get", `branch.${current.branch}.remote`])
        : undefined
      const pushRemote =
        operation === "push" && input.remote === undefined && current.branch
          ? yield* raw(repo, operation, ["config", "--get", `branch.${current.branch}.pushRemote`])
          : undefined
      const pushDefault =
        operation === "push" && input.remote === undefined && pushRemote?.exitCode !== 0
          ? yield* raw(repo, operation, ["config", "--get", "remote.pushDefault"])
          : undefined
      const remote =
        input.remote ??
        [pushRemote, pushDefault, configuredRemote].find((result) => result?.exitCode === 0)?.text.trim() ??
        "origin"
      yield* requireRemote(repo, operation, remote)
      const configuredBranch = current.branch
        ? yield* raw(repo, operation, ["config", "--get", `branch.${current.branch}.merge`])
        : undefined
      const branch =
        input.branch ??
        (configuredBranch?.exitCode === 0 && configuredRemote?.exitCode === 0 && remote === configuredRemote.text.trim()
          ? configuredBranch.text.trim().replace(/^refs\/heads\//, "")
          : current.branch)
      if (branch) yield* validBranch(repo, operation, branch)
      return { remote, branch, current, tracking: configuredRemote?.exitCode === 0 && configuredBranch?.exitCode === 0 }
    })

    const fetch = (repo: Git.Repository, operation: string, remote: string, branch?: string) =>
      run(repo, operation, [
        "fetch",
        "--no-prune",
        "--no-tags",
        "--no-recurse-submodules",
        remote,
        `refs/heads/${branch ?? "*"}:refs/remotes/${remote}/${branch ?? "*"}`,
      ])

    const stashes = Effect.fnUntraced(function* (repo: Git.Repository) {
      const text = yield* run(repo, "stash.list", ["stash", "list", "-z", "--format=%gd%x00%H%x00%gs%x00%ct"])
      const parts = text.split("\0")
      const items: Stash[] = []
      for (let i = 0; i + 3 < parts.length; i += 4) {
        items.push({
          ref: parts[i] ?? "",
          hash: parts[i + 1] ?? "",
          message: parts[i + 2] ?? "",
          timestamp: Number(parts[i + 3]) * 1000,
        })
      }
      return items
    })

    const stashOperation = (operation: "apply" | "pop" | "drop", input: StashInput) =>
      mutate(`stash.${operation}`, (repo) =>
        Effect.gen(function* () {
          const selected = (yield* stashes(repo)).find((item) => item.ref === input.ref || item.hash === input.ref)
          if (!selected) return yield* failure(`stash.${operation}`, "not-found", "The selected stash no longer exists")
          // Native drop/pop accept a mutable reflog selector, not an expected hash. Our process-local mutex
          // cannot exclude terminal Git operations, and checking a hash before deleting an index is not atomic.
          if (operation !== "apply")
            return yield* failure(
              `stash.${operation}`,
              "rejected",
              "Stash retained: safe automatic removal is unavailable while other Git processes can change the stash list. Use Apply to restore changes without removing the stash.",
            )
          yield* run(repo, "stash.apply", ["stash", "apply", selected.hash])
        }),
      )

    return Service.of({
      status: () => read("status", status),
      // Keep literal-pathspecs local to path operations; setting it globally breaks stash's untracked cleanup.
      stage: (input) =>
        mutate("stage", (repo) =>
          Effect.gen(function* () {
            yield* validPaths("stage", input.paths)
            yield* run(
              repo,
              "stage",
              ["--literal-pathspecs", "add", "--pathspec-from-file=-", "--pathspec-file-nul"],
              input.paths.join("\0") + "\0",
            )
          }),
        ),
      unstage: (input) =>
        mutate("unstage", (repo) =>
          Effect.gen(function* () {
            yield* validPaths("unstage", input.paths)
            // A path-only reset updates the index, including on an unborn branch; it never moves HEAD or writes working files.
            yield* run(
              repo,
              "unstage",
              ["--literal-pathspecs", "reset", "--quiet", "--pathspec-from-file=-", "--pathspec-file-nul"],
              input.paths.join("\0") + "\0",
            )
          }),
        ),
      commit: (input) =>
        mutate("commit", (repo) =>
          Effect.gen(function* () {
            if (!input.message.trim() || input.message.length > 65_536 || input.message.includes("\0"))
              return yield* failure(
                "commit",
                "invalid-input",
                "A nonempty commit message of at most 65536 characters is required",
              )
            if ((yield* status(repo)).entries.some((entry) => entry.conflicted))
              return yield* failure("commit", "conflict", "Resolve and stage all conflicts before committing")
            const staged = yield* raw(repo, "commit", ["diff", "--cached", "--quiet", "--exit-code"])
            if (staged.exitCode === 0) return yield* failure("commit", "empty-index", "No staged changes to commit")
            if (staged.exitCode !== 1) return yield* commandFailure("commit", staged)
            yield* run(repo, "commit", ["commit", "--file=-"], input.message)
          }),
        ),
      branches: () =>
        read("branch.list", (repo) =>
          Effect.gen(function* () {
            const text = yield* run(repo, "branch.list", [
              "for-each-ref",
              "--sort=-committerdate",
              "--format=%(refname)%00%(objectname)%00%(HEAD)%00%(upstream:short)%00%(upstream:track)%00%(symref)",
              "refs/heads",
              "refs/remotes",
            ])
            return text
              .split("\n")
              .filter(Boolean)
              .flatMap((line): Branch[] => {
                const [ref, hash, current, upstream, track, symbolic] = line.split("\0")
                if (!ref || !hash || symbolic) return []
                return [
                  {
                    name: ref.replace(/^refs\/(heads|remotes)\//, ""),
                    ref,
                    hash,
                    current: current === "*",
                    remote: ref.startsWith("refs/remotes/"),
                    ...(upstream ? { upstream } : {}),
                    ahead: Number(/ahead (\d+)/.exec(track ?? "")?.[1] ?? 0),
                    behind: Number(/behind (\d+)/.exec(track ?? "")?.[1] ?? 0),
                  },
                ]
              })
          }),
        ),
      createBranch: (input) =>
        mutate("branch.create", (repo) =>
          Effect.gen(function* () {
            yield* validBranch(repo, "branch.create", input.name)
            const start = input.startPoint ? yield* resolve(repo, "branch.create", input.startPoint) : undefined
            yield* run(
              repo,
              "branch.create",
              input.switch
                ? ["switch", "--no-guess", "--no-overwrite-ignore", "-c", input.name, ...(start ? [start] : [])]
                : ["branch", "--", input.name, ...(start ? [start] : [])],
            )
          }),
        ),
      switchBranch: (input) =>
        mutate("branch.switch", (repo) =>
          Effect.gen(function* () {
            yield* validBranch(repo, "branch.switch", input.name)
            yield* run(repo, "branch.switch", ["switch", "--no-guess", "--no-overwrite-ignore", "--", input.name])
          }),
        ),
      remotes: () =>
        read("remote.list", (repo) =>
          Effect.gen(function* () {
            return yield* Effect.forEach(yield* remoteNames(repo, "remote.list"), (name) =>
              Effect.gen(function* () {
                const fetchURL = yield* run(repo, "remote.list", ["remote", "get-url", "--", name])
                const pushURL = yield* run(repo, "remote.list", ["remote", "get-url", "--push", "--", name])
                return { name, fetchURL: redact(fetchURL.trim()), pushURL: redact(pushURL.trim()) }
              }),
            )
          }),
        ),
      addRemote: (input) =>
        mutate("remote.add", (repo) =>
          Effect.gen(function* () {
            yield* validRemoteName("remote.add", input.name)
            if (!validRemoteURL(input.url))
              return yield* failure(
                "remote.add",
                "invalid-input",
                "Use an HTTP, SSH, file URL or absolute local repository path",
              )
            yield* run(repo, "remote.add", ["remote", "add", "--", input.name, input.url])
          }),
        ),
      removeRemote: (input) =>
        mutate("remote.remove", (repo) =>
          Effect.gen(function* () {
            yield* requireRemote(repo, "remote.remove", input.name)
            yield* run(repo, "remote.remove", ["remote", "remove", "--", input.name])
          }),
        ),
      fetch: (input) =>
        mutate("fetch", (repo) =>
          Effect.gen(function* () {
            const target = yield* syncTarget(repo, "fetch", input)
            yield* fetch(repo, "fetch", target.remote, input.branch)
          }),
        ),
      pull: (input) =>
        mutate("pull", (repo) =>
          Effect.gen(function* () {
            const target = yield* syncTarget(repo, "pull", input)
            if (target.current.detached || !target.branch)
              return yield* failure("pull", "conflict", "Select a local branch before pulling")
            if (target.current.entries.length)
              return yield* failure("pull", "conflict", "Commit or stash working changes before pulling")
            yield* fetch(repo, "pull", target.remote, target.branch)
            yield* run(repo, "pull", [
              "merge",
              "--ff-only",
              "--no-edit",
              "--no-autostash",
              "--no-overwrite-ignore",
              "FETCH_HEAD",
            ])
          }),
        ),
      push: (input) =>
        mutate("push", (repo) =>
          Effect.gen(function* () {
            const target = yield* syncTarget(repo, "push", input)
            if (target.current.detached || target.current.unborn || !target.branch)
              return yield* failure("push", "conflict", "Select a local branch with a commit before pushing")
            yield* run(repo, "push", [
              "-c",
              `remote.${target.remote}.mirror=false`,
              "push",
              "--no-force",
              "--no-mirror",
              "--no-follow-tags",
              "--recurse-submodules=no",
              // Publishing to a separate push remote must not replace an existing fetch/pull upstream.
              ...(target.tracking ? [] : ["--set-upstream"]),
              target.remote,
              `HEAD:refs/heads/${target.branch}`,
            ])
          }),
        ),
      log: (input) =>
        read("log", (repo) =>
          Effect.gen(function* () {
            const limit = input.limit ?? 50
            const offset = input.offset ?? 0
            if (
              !Number.isInteger(limit) ||
              limit < 1 ||
              limit > 200 ||
              !Number.isInteger(offset) ||
              offset < 0 ||
              offset > 100_000
            )
              return yield* failure("log", "invalid-input", "History limit must be 1..200 and offset 0..100000")
            if (!input.ref && (yield* status(repo)).unborn) return { items: [], hasMore: false }
            const ref = yield* resolve(repo, "log", input.ref ?? "HEAD")
            const text = yield* run(repo, "log", [
              "log",
              "-z",
              `--max-count=${limit + 1}`,
              `--skip=${offset}`,
              "--format=%H%x00%P%x00%an%x00%ae%x00%ct%x00%s",
              ref,
              "--",
            ])
            const parts = text.split("\0")
            const items: Commit[] = []
            for (let i = 0; i + 5 < parts.length; i += 6) {
              items.push({
                hash: parts[i] ?? "",
                parents: (parts[i + 1] ?? "").split(" ").filter(Boolean),
                authorName: parts[i + 2] ?? "",
                authorEmail: parts[i + 3] ?? "",
                timestamp: Number(parts[i + 4]) * 1000,
                subject: parts[i + 5] ?? "",
              })
            }
            return { items: items.slice(0, limit), hasMore: items.length > limit }
          }),
        ),
      diff: (input) =>
        read("diff", (repo) =>
          Effect.gen(function* () {
            if (input.path !== undefined) yield* validPaths("diff", [input.path])
            if (
              input.context !== undefined &&
              (!Number.isInteger(input.context) || input.context < 0 || input.context > 100)
            )
              return yield* failure("diff", "invalid-input", "Diff context must be 0..100")
            const ref = yield* resolve(repo, "diff", input.ref)
            const parent = yield* raw(repo, "diff", ["rev-parse", "--verify", `${ref}^1`])
            const from =
              parent.exitCode === 0
                ? parent.text.trim()
                : (yield* run(repo, "diff", ["hash-object", "-t", "tree", "--stdin"], "")).trim()
            return yield* git.tree
              .diff({
                repository: repo,
                from: Git.TreeID.make(from),
                to: Git.TreeID.make(ref),
                context: input.context,
                paths: input.path === undefined ? undefined : [RelativePath.make(input.path)],
              })
              .pipe(Effect.mapError((error) => failure("diff", "command-failed", redact(error.message))))
          }),
        ),
      stashes: () => read("stash.list", stashes),
      createStash: (input) =>
        mutate("stash.create", (repo) =>
          Effect.gen(function* () {
            if (
              input.message !== undefined &&
              (!input.message.trim() || input.message.includes("\0") || input.message.length > 65536)
            )
              return yield* failure("stash.create", "invalid-input", "Invalid stash message")
            yield* run(repo, "stash.create", [
              "stash",
              "push",
              ...(input.includeUntracked ? ["--include-untracked"] : []),
              ...(input.message ? ["--message", input.message] : []),
            ])
          }),
        ),
      applyStash: (input) => stashOperation("apply", input),
      popStash: (input) => stashOperation("pop", input),
      dropStash: (input) => stashOperation("drop", input),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Location.node, Environment.node, Git.node, AppProcess.node],
})

function failure(operation: string, code: OperationError["code"], message: string, exitCode?: number) {
  return new OperationError({ operation, code, message, ...(exitCode === undefined ? {} : { exitCode }) })
}

function commandFailure(operation: string, result: { exitCode: number; text: string; stderr: string }) {
  const message = redact(result.stderr.trim() || result.text.trim() || "Git command failed").slice(0, 4096)
  const code = /unmerged|CONFLICT|would be overwritten|already exists|index\.lock|cannot switch branch/i.test(message)
    ? "conflict"
    : /non-fast-forward|fetch first|rejected|not possible to fast-forward/i.test(message)
      ? "rejected"
      : /authentication|permission denied|could not read Username/i.test(message)
        ? "authentication"
        : /not a git repository|must be run in a work tree/i.test(message)
          ? "not-repository"
          : /did not match|unknown revision|invalid reference|No such remote|not found|does not exist/i.test(message)
            ? "not-found"
            : "command-failed"
  return failure(operation, code, message, result.exitCode)
}

function validPaths(operation: string, paths: readonly string[]) {
  if (
    !paths.length ||
    paths.length > 1000 ||
    paths.some(
      (file) =>
        !file ||
        file.includes("\0") ||
        path.isAbsolute(file) ||
        path.win32.isAbsolute(file) ||
        file.split(/[\\/]/).some((part) => part === ".." || part.toLowerCase() === ".git"),
    )
  )
    return Effect.fail(
      failure(
        operation,
        "invalid-input",
        "Provide 1..1000 repository-relative paths without traversal or Git metadata",
      ),
    )
  return Effect.void
}

function validRemoteName(operation: string, name: string) {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)
    ? Effect.void
    : Effect.fail(failure(operation, "invalid-input", "Invalid remote name"))
}

function validRemoteURL(url: string) {
  if (!url || /[\0\r\n]/.test(url) || url.startsWith("-")) return false
  return (
    /^(https?:\/\/|ssh:\/\/|file:\/\/)/i.test(url) ||
    path.isAbsolute(url) ||
    path.win32.isAbsolute(url) ||
    /^[\w.@-]+:[^:]+$/.test(url)
  )
}

function redact(text: string) {
  return text
    .replace(/(https?:\/\/|ssh:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/([?&](?:token|access_token|password|key)=)[^&\s]+/gi, "$1[redacted]")
}

function parseStatus(root: string, text: string): Status {
  const records = text.split("\0")
  const entries: Entry[] = []
  let branch: string | undefined
  let head: string | undefined
  let upstream: string | undefined
  let detached = false
  let unborn = false
  let ahead = 0
  let behind = 0
  for (let i = 0; i < records.length; i++) {
    const row = records[i] ?? ""
    if (row.startsWith("# branch.oid ")) {
      unborn = row.slice(13) === "(initial)"
      head = unborn ? undefined : row.slice(13)
      continue
    }
    if (row.startsWith("# branch.head ")) {
      detached = row.slice(14) === "(detached)"
      branch = detached ? undefined : row.slice(14)
      continue
    }
    if (row.startsWith("# branch.upstream ")) {
      upstream = row.slice(18)
      continue
    }
    if (row.startsWith("# branch.ab ")) {
      const counts = /^# branch\.ab \+(\d+) -(\d+)$/.exec(row)
      ahead = Number(counts?.[1] ?? 0)
      behind = Number(counts?.[2] ?? 0)
      continue
    }
    if (row.startsWith("? ")) {
      entries.push({ path: row.slice(2), index: "?", worktree: "?", conflicted: false, untracked: true })
      continue
    }
    const fields = row.split(" ")
    const kind = fields[0]
    if (kind !== "1" && kind !== "2" && kind !== "u") continue
    const originalPath = kind === "2" ? records[++i] : undefined
    entries.push({
      path: fields.slice(kind === "1" ? 8 : kind === "2" ? 9 : 10).join(" "),
      ...(originalPath === undefined ? {} : { originalPath }),
      index: fields[1]?.[0] ?? ".",
      worktree: fields[1]?.[1] ?? ".",
      conflicted: kind === "u",
      untracked: false,
      ...(fields[2]?.startsWith("S") ? { submodule: fields[2] } : {}),
    })
  }
  return { root, branch, head, upstream, detached, unborn, ahead, behind, entries }
}
