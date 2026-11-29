import { expect } from "bun:test"
import { $ } from "bun"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Exit, Layer } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppProcess } from "@opencode/util/process"
import { Environment, makeMemoryDriver } from "@opencode/core/environment/index"
import { FileSystem } from "@opencode/core/filesystem"
import { GitWorkspace } from "@opencode/core/git-workspace"
import { Workspace } from "@opencode/core/workspace"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { initGit, withRemote } from "./fixture/git"
import { location } from "./fixture/location"
import { withTempDir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const provide = <A, E, R>(
  directory: string,
  effect: Effect.Effect<A, E, R | GitWorkspace.Service>,
  process?: (original: AppProcess.Interface) => AppProcess.Interface,
) => {
  const ref = Location.Ref.make({ directory: AbsolutePath.make(directory) })
  return effect.pipe(
    Effect.provide(
      LayerNode.compile(GitWorkspace.node, {
        replacements: [
          Location.node.replace(Layer.succeed(Location.Service, location(ref))),
          ...(process
            ? [
                AppProcess.node.replace(
                  Layer.effect(AppProcess.Service, Effect.map(AppProcess.Service, process)).pipe(
                    Layer.provide(LayerNode.compile(AppProcess.node)),
                  ),
                ),
              ]
            : []),
        ],
      }),
    ),
  )
}

const write = (directory: string, file: string, text: string) =>
  Effect.promise(() => fs.writeFile(path.join(directory, file), text))
const contents = (directory: string, file: string) =>
  Effect.promise(() => fs.readFile(path.join(directory, file), "utf8"))

it.live("stages literal paths, unstages unborn entries and commits only the existing index", () =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      const literal = process.platform === "win32" ? "[ab].txt" : ":(glob)*.txt"
      yield* Effect.promise(() => initGit(tmp.path, "-b", "main"))
      yield* provide(
        tmp.path,
        Effect.gen(function* () {
          const git = yield* GitWorkspace.Service
          expect(yield* git.status()).toMatchObject({ branch: "main", unborn: true, detached: false, entries: [] })
          expect(yield* git.log({})).toEqual({ items: [], hasMore: false })
          yield* write(tmp.path, "selected.txt", "staged\n")
          yield* write(tmp.path, literal, "literal\n")
          yield* write(tmp.path, "other.txt", "untouched\n")
          yield* git.stage({ paths: ["selected.txt", literal] })
          yield* write(tmp.path, "selected.txt", "working\n")
          yield* git.unstage({ paths: ["selected.txt"] })
          expect(yield* contents(tmp.path, "selected.txt")).toBe("working\n")
          expect((yield* git.status()).entries).toContainEqual(
            expect.objectContaining({ path: "selected.txt", untracked: true }),
          )
          yield* git.commit({ message: "Literal file only\n\nDetailed message" })
          expect(yield* Effect.promise(() => $`git ls-tree --name-only HEAD`.cwd(tmp.path).text())).toBe(`${literal}\n`)
          expect((yield* git.status()).entries).toHaveLength(2)
          expect((yield* git.commit({ message: "empty" }).pipe(Effect.flip)).code).toBe("empty-index")
          for (const file of ["../outside", "/outside", ".git/config", "a/../../outside", "C:\\outside"]) {
            expect((yield* git.stage({ paths: [file] }).pipe(Effect.flip)).code).toBe("invalid-input")
          }
          expect((yield* git.diff({ ref: "HEAD" })).map((item) => item.file)).toEqual([literal])
        }),
      )
    }),
  ),
)

it.live("reports separate index/worktree changes, rename origins and unusual filenames", () =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      const renamed = process.platform === "win32" ? "renamed 日本 file.txt" : "renamed 日本\nfile.txt"
      const untracked = process.platform === "win32" ? "untracked name.txt" : "untracked\nname.txt"
      yield* Effect.promise(() => initGit(tmp.path, "-b", "main"))
      yield* provide(
        tmp.path,
        Effect.gen(function* () {
          const git = yield* GitWorkspace.Service
          yield* write(tmp.path, "both.txt", "base\n")
          yield* write(tmp.path, "old name.txt", "rename me\n")
          yield* git.stage({ paths: ["both.txt", "old name.txt"] })
          yield* git.commit({ message: "base" })
          yield* write(tmp.path, "both.txt", "index\n")
          yield* git.stage({ paths: ["both.txt"] })
          yield* write(tmp.path, "both.txt", "worktree\n")
          yield* Effect.promise(() => $`git mv ${"old name.txt"} ${renamed}`.cwd(tmp.path).quiet())
          yield* write(tmp.path, untracked, "new\n")
          const status = yield* git.status()
          expect(status.entries).toContainEqual(
            expect.objectContaining({ path: "both.txt", index: "M", worktree: "M" }),
          )
          expect(status.entries).toContainEqual(
            expect.objectContaining({ path: renamed, originalPath: "old name.txt", index: "R" }),
          )
          expect(status.entries).toContainEqual(expect.objectContaining({ path: untracked, untracked: true }))
          yield* git.unstage({ paths: ["both.txt"] })
          expect((yield* git.status()).entries).toContainEqual(
            expect.objectContaining({ path: "both.txt", index: ".", worktree: "M" }),
          )
          expect(yield* contents(tmp.path, "both.txt")).toBe("worktree\n")
          yield* git.unstage({ paths: ["old name.txt", renamed] })
          expect((yield* git.status()).entries.some((entry) => entry.index !== "." && !entry.untracked)).toBe(false)
          expect(yield* contents(tmp.path, renamed)).toBe("rename me\n")
        }),
      )
    }),
  ),
)

it.live("creates branches, rejects overwriting local changes, and reads bounded history and scoped diffs", () =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      yield* Effect.promise(() => initGit(tmp.path, "-b", "main"))
      yield* provide(
        tmp.path,
        Effect.gen(function* () {
          const git = yield* GitWorkspace.Service
          yield* write(tmp.path, "file.txt", "base\n")
          yield* git.stage({ paths: ["file.txt"] })
          const initial = yield* git.commit({ message: "initial" })
          yield* git.createBranch({ name: "feature", switch: true })
          yield* write(tmp.path, "file.txt", "feature\n")
          yield* git.stage({ paths: ["file.txt"] })
          yield* git.commit({ message: "feature change" })
          const history = yield* git.log({ limit: 1 })
          expect(history.hasMore).toBe(true)
          expect(history.items[0]).toMatchObject({
            subject: "feature change",
            parents: [initial.head],
            authorName: "Test",
          })
          expect((yield* git.log({ limit: 1, offset: 1 })).items[0]?.subject).toBe("initial")
          const diff = yield* git.diff({ ref: "HEAD", path: "file.txt", context: 0 })
          expect(diff).toHaveLength(1)
          expect(diff[0]?.patch).toContain("+feature")
          expect((yield* git.log({ limit: 201 }).pipe(Effect.flip)).code).toBe("invalid-input")
          expect((yield* git.diff({ ref: "--help" }).pipe(Effect.flip)).code).toBe("invalid-input")
          expect((yield* git.createBranch({ name: "feature" }).pipe(Effect.flip)).code).toBe("conflict")
          yield* git.switchBranch({ name: "main" })
          yield* write(tmp.path, "file.txt", "keep local edits\n")
          expect((yield* git.switchBranch({ name: "feature" }).pipe(Effect.flip)).code).toBe("conflict")
          expect(yield* contents(tmp.path, "file.txt")).toBe("keep local edits\n")
          expect((yield* git.branches()).find((item) => item.current)?.name).toBe("main")
        }),
      )
    }),
  ),
)

it.live("uses explicit remotes, preserves dirty files, fast-forwards, and rejects forced configured pushes", () =>
  withRemote((fixture) =>
    Effect.gen(function* () {
      const peer = path.join(fixture.root, "peer")
      yield* Effect.promise(async () => {
        await $`git clone ${fixture.remote} ${peer}`.quiet()
        await initGit(peer)
      })
      yield* provide(
        fixture.source,
        Effect.gen(function* () {
          const git = yield* GitWorkspace.Service
          expect(yield* git.remotes()).toEqual([{ name: "origin", fetchURL: fixture.remote, pushURL: fixture.remote }])
          yield* git.addRemote({ name: "second", url: fixture.remote })
          expect((yield* git.branches()).some((item) => item.name.startsWith("second/"))).toBe(false)
          yield* git.fetch({ remote: "second" })
          expect((yield* git.branches()).some((item) => item.name === "second/main")).toBe(true)
          yield* git.removeRemote({ name: "second" })
          expect((yield* git.fetch({ remote: "second" }).pipe(Effect.flip)).code).toBe("not-found")
          expect((yield* git.addRemote({ name: "unsafe", url: "ext::sh -c bad" }).pipe(Effect.flip)).code).toBe(
            "invalid-input",
          )
          yield* git.addRemote({
            name: "redacted",
            url: "https://fixture:example-password@example.invalid/repo?token=example-token",
          })
          expect((yield* git.remotes()).find((remote) => remote.name === "redacted")).toEqual({
            name: "redacted",
            fetchURL: "https://[redacted]@example.invalid/repo?token=[redacted]",
            pushURL: "https://[redacted]@example.invalid/repo?token=[redacted]",
          })
          yield* git.removeRemote({ name: "redacted" })
          yield* Effect.promise(async () => {
            await fs.writeFile(path.join(peer, "peer.txt"), "remote\n")
            await $`git add peer.txt`.cwd(peer).quiet()
            await $`git commit -m peer`.cwd(peer).quiet()
            await $`git push`.cwd(peer).quiet()
          })
          yield* write(fixture.source, "dirty.txt", "keep\n")
          expect((yield* git.pull({}).pipe(Effect.flip)).code).toBe("conflict")
          expect(yield* contents(fixture.source, "dirty.txt")).toBe("keep\n")
          yield* Effect.promise(() => fs.unlink(path.join(fixture.source, "dirty.txt")))
          yield* git.fetch({})
          expect(yield* git.status()).toMatchObject({ upstream: "origin/main", behind: 1, ahead: 0 })
          expect((yield* git.branches()).find((branch) => branch.current)).toMatchObject({
            upstream: "origin/main",
            behind: 1,
            ahead: 0,
          })
          expect(yield* git.pull({})).toMatchObject({ behind: 0, ahead: 0 })
          expect(yield* contents(fixture.source, "peer.txt")).toBe("remote\n")
          yield* write(fixture.source, "local.txt", "local\n")
          yield* git.stage({ paths: ["local.txt"] })
          yield* git.commit({ message: "local" })
          expect(yield* git.status()).toMatchObject({ ahead: 1 })
          expect(yield* git.push({})).toMatchObject({ ahead: 0 })
          yield* Effect.promise(async () => {
            await fs.writeFile(path.join(peer, "diverged.txt"), "peer divergence\n")
            await $`git add diverged.txt`.cwd(peer).quiet()
            await $`git commit -m diverged`.cwd(peer).quiet()
            await $`git push --force origin main`.cwd(peer).quiet()
            await $`git config remote.origin.mirror true`.cwd(fixture.source).quiet()
            await $`git config remote.origin.push ${"+HEAD:refs/heads/main"}`.cwd(fixture.source).quiet()
          })
          const remoteBefore = yield* Effect.promise(() => $`git rev-parse HEAD`.cwd(peer).text())
          expect((yield* git.push({}).pipe(Effect.flip)).code).toBe("rejected")
          expect(
            yield* Effect.promise(() =>
              $`git --git-dir ${path.join(fixture.root, "origin.git")} rev-parse main`.text(),
            ),
          ).toBe(remoteBefore)
          expect((yield* git.pull({}).pipe(Effect.flip)).code).toBe("rejected")
          expect(yield* contents(fixture.source, "local.txt")).toBe("local\n")
        }),
      )
    }),
  ),
)

it.live("keeps conflicted stashes, resolves by edit plus stage, and refuses unsafe removal", () =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      yield* Effect.promise(() => initGit(tmp.path, "-b", "main"))
      yield* provide(
        tmp.path,
        Effect.gen(function* () {
          const git = yield* GitWorkspace.Service
          yield* write(tmp.path, "file.txt", "base\n")
          yield* git.stage({ paths: ["file.txt"] })
          yield* git.commit({ message: "base" })
          yield* write(tmp.path, "file.txt", "stash change\n")
          yield* write(tmp.path, "new.txt", "untracked\n")
          expect((yield* git.createStash({ message: "save", includeUntracked: true })).entries).toEqual([])
          const selected = (yield* git.stashes())[0]
          if (!selected) throw new Error("stash missing")
          expect(selected).toMatchObject({ ref: "stash@{0}", message: expect.stringContaining("save") })
          yield* write(tmp.path, "file.txt", "committed elsewhere\n")
          yield* git.stage({ paths: ["file.txt"] })
          yield* git.commit({ message: "conflicting change" })
          expect((yield* git.applyStash({ ref: selected.hash }).pipe(Effect.flip)).code).toBe("conflict")
          expect((yield* git.stashes()).some((item) => item.hash === selected.hash)).toBe(true)
          expect((yield* git.status()).entries).toContainEqual(
            expect.objectContaining({ path: "file.txt", conflicted: true }),
          )
          expect((yield* git.commit({ message: "cannot commit conflict" }).pipe(Effect.flip)).code).toBe("conflict")
          yield* write(tmp.path, "file.txt", "resolved\n")
          yield* git.stage({ paths: ["file.txt", "new.txt"] })
          expect((yield* git.status()).entries.every((item) => !item.conflicted)).toBe(true)
          yield* git.commit({ message: "resolved" })
          expect((yield* git.dropStash({ ref: selected.hash }).pipe(Effect.flip)).code).toBe("rejected")
          expect((yield* git.stashes()).map((item) => item.hash)).toEqual([selected.hash])
          yield* write(tmp.path, "file.txt", "restore me\n")
          yield* git.createStash({})
          const next = (yield* git.stashes())[0]
          if (!next) throw new Error("stash missing")
          yield* git.applyStash({ ref: next.hash })
          expect(yield* contents(tmp.path, "file.txt")).toBe("restore me\n")
          expect(yield* git.stashes()).toHaveLength(2)
          yield* git.createStash({ message: "newer stash" })
          const newest = (yield* git.stashes())[0]
          if (!newest) throw new Error("newer stash missing")
          expect((yield* git.dropStash({ ref: next.hash }).pipe(Effect.flip)).code).toBe("rejected")
          expect((yield* git.stashes()).map((item) => item.hash)).toEqual([newest.hash, next.hash, selected.hash])
          expect((yield* git.popStash({ ref: newest.hash }).pipe(Effect.flip)).code).toBe("rejected")
          expect(yield* contents(tmp.path, "file.txt")).toBe("resolved\n")
          yield* git.applyStash({ ref: newest.hash })
          expect(yield* contents(tmp.path, "file.txt")).toBe("restore me\n")
          expect((yield* git.stashes()).map((item) => item.hash)).toEqual([newest.hash, next.hash, selected.hash])
        }),
      )
    }),
  ),
)

it.live("uses the linked worktree root from nested locations and reports detached HEAD", () =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      const source = path.join(tmp.path, "source")
      const linked = path.join(tmp.path, "linked")
      const nested = path.join(linked, "nested")
      yield* Effect.promise(async () => {
        await initGit(source, "-b", "main")
        await $`git commit --allow-empty -m initial`.cwd(source).quiet()
        await $`git worktree add --detach ${linked} HEAD`.cwd(source).quiet()
        await fs.mkdir(nested)
        await fs.writeFile(path.join(nested, "file.txt"), "linked\n")
      })
      yield* provide(
        nested,
        Effect.gen(function* () {
          const git = yield* GitWorkspace.Service
          expect(yield* git.status()).toMatchObject({ root: linked, detached: true, unborn: false, branch: undefined })
          yield* git.stage({ paths: ["nested/file.txt"] })
          expect((yield* git.status()).entries).toContainEqual(
            expect.objectContaining({ path: "nested/file.txt", index: "A" }),
          )
          expect(yield* Effect.promise(() => $`git status --porcelain`.cwd(source).text())).toBe("")
          yield* git.unstage({ paths: ["nested/file.txt"] })
          expect(yield* contents(linked, "nested/file.txt")).toBe("linked\n")
        }),
      )
    }),
  ),
)

it.live("keeps host-only Git and exclusive mkdir operations out of remote locations", () =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      yield* Effect.promise(() => initGit(tmp.path, "-b", "main"))
      const workspaceID = Workspace.ID.make("wrk_remote_git")
      const ref = Location.Ref.make({ directory: AbsolutePath.make(tmp.path), workspaceID })
      const environment = Environment.workspace(workspaceID, makeMemoryDriver())
      const services = LayerNode.compile(LayerNode.group([GitWorkspace.node, FileSystem.node]), {
        replacements: [
          Location.node.replace(Layer.succeed(Location.Service, location(ref))),
          Environment.node.replace(Layer.succeed(Environment.Service, environment)),
        ],
      })
      yield* Effect.gen(function* () {
        const git = yield* GitWorkspace.Service
        const files = yield* FileSystem.Service
        expect(yield* git.status().pipe(Effect.flip)).toMatchObject({ operation: "status", code: "rejected" })
        expect(yield* files.mkdir({ path: ".", name: "child" }).pipe(Effect.flip)).toMatchObject({
          reason: "unavailable",
        })
        expect(yield* Effect.promise(() => fs.readdir(tmp.path))).toEqual([".git"])
      }).pipe(Effect.provide(services))
    }),
  ),
)

it.live("reports non-repositories as typed errors without initializing them", () =>
  withTempDir((tmp) =>
    provide(
      tmp.path,
      Effect.gen(function* () {
        const git = yield* GitWorkspace.Service
        expect(yield* git.status().pipe(Effect.flip)).toMatchObject({
          _tag: "GitWorkspaceError",
          code: "not-repository",
        })
        expect(yield* Effect.promise(() => fs.readdir(tmp.path))).toEqual([])
      }),
    ),
  ),
)

for (const operation of ["switch", "create", "pull"] as const) {
  it.live(`preserves ignored local files during ${operation}`, () =>
    withRemote((fixture) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(fixture.source, ".gitignore"), "local.env\n")
          await $`git add .gitignore`.cwd(fixture.source).quiet()
          await $`git commit -m ignore`.cwd(fixture.source).quiet()
          await $`git push`.cwd(fixture.source).quiet()
          await $`git switch -c incoming`.cwd(fixture.source).quiet()
          await fs.writeFile(path.join(fixture.source, "local.env"), "tracked incoming content\n")
          await $`git add -f local.env`.cwd(fixture.source).quiet()
          await $`git commit -m incoming`.cwd(fixture.source).quiet()
          await $`git push origin incoming:main`.cwd(fixture.source).quiet()
          await $`git switch main`.cwd(fixture.source).quiet()
          await fs.writeFile(path.join(fixture.source, "local.env"), "keep private local content\n")
        })
        yield* provide(
          fixture.source,
          Effect.gen(function* () {
            const git = yield* GitWorkspace.Service
            const before = yield* git.status()
            expect(before.entries).toEqual([])
            const result = yield* (
              operation === "switch"
                ? git.switchBranch({ name: "incoming" })
                : operation === "create"
                  ? git.createBranch({ name: "new-branch", startPoint: "incoming", switch: true })
                  : git.pull({})
            ).pipe(Effect.exit)
            expect(yield* contents(fixture.source, "local.env")).toBe("keep private local content\n")
            expect(Exit.isFailure(result)).toBe(true)
            expect(yield* git.status()).toMatchObject({ head: before.head, branch: "main", entries: [] })
          }),
        )
      }),
    ),
  )
}

for (const branchOverride of [false, true]) {
  it.live(
    `respects ${branchOverride ? "branch pushRemote over pushDefault" : "pushDefault"} without changing the pull upstream`,
    () =>
      withRemote((fixture) =>
        Effect.gen(function* () {
          const publish = path.join(fixture.root, "publish.git")
          const personal = path.join(fixture.root, "personal.git")
          yield* Effect.promise(async () => {
            await $`git init --bare ${publish}`.quiet()
            await $`git init --bare ${personal}`.quiet()
            await $`git remote add publish ${publish}`.cwd(fixture.source).quiet()
            await $`git remote add personal ${personal}`.cwd(fixture.source).quiet()
            await $`git switch -c topic --track origin/main`.cwd(fixture.source).quiet()
            await $`git config remote.pushDefault publish`.cwd(fixture.source).quiet()
            if (branchOverride) await $`git config branch.topic.pushRemote personal`.cwd(fixture.source).quiet()
            await fs.writeFile(path.join(fixture.source, "topic.txt"), "only publish to the selected remote\n")
            await $`git add topic.txt`.cwd(fixture.source).quiet()
            await $`git commit -m topic`.cwd(fixture.source).quiet()
          })
          yield* provide(
            fixture.source,
            Effect.gen(function* () {
              const git = yield* GitWorkspace.Service
              const original = yield* Effect.promise(() =>
                $`git --git-dir ${path.join(fixture.root, "origin.git")} rev-parse main`.text(),
              )
              const before = yield* git.status()
              if (!before.head) throw new Error("Expected a committed branch")
              yield* git.push({})
              expect(
                yield* Effect.promise(() =>
                  $`git --git-dir ${path.join(fixture.root, "origin.git")} rev-parse main`.text(),
                ),
              ).toBe(original)
              const selected = branchOverride ? personal : publish
              expect(
                (yield* Effect.promise(() => $`git --git-dir ${selected} rev-parse refs/heads/topic`.text())).trim(),
              ).toBe(before.head)
              expect(yield* Effect.promise(() => $`git config branch.topic.remote`.cwd(fixture.source).text())).toBe(
                "origin\n",
              )
              expect(yield* Effect.promise(() => $`git config branch.topic.merge`.cwd(fixture.source).text())).toBe(
                "refs/heads/main\n",
              )
              yield* git.push({ remote: "publish", branch: "explicit" })
              expect(
                (yield* Effect.promise(() => $`git --git-dir ${publish} rev-parse refs/heads/explicit`.text())).trim(),
              ).toBe(before.head)
              expect(yield* Effect.promise(() => $`git config branch.topic.remote`.cwd(fixture.source).text())).toBe(
                "origin\n",
              )
            }),
          )
        }),
      ),
  )
}

for (const truncated of [false, true]) {
  it.live(
    `redacts credentials in ${truncated ? "already truncated stderr" : "errors before limiting the message"}`,
    () =>
      withRemote((fixture) =>
        provide(
          fixture.source,
          Effect.gen(function* () {
            const git = yield* GitWorkspace.Service
            const error = yield* git.fetch({}).pipe(Effect.flip)
            expect(error.message).not.toContain("SYNTHETIC_GIT_SECRET")
            expect(error.message.length).toBeLessThanOrEqual(4096)
            expect(error.message).toContain(truncated ? "truncated" : "[redacted]")
          }),
          (original) => ({
            ...original,
            run: (command, options) => {
              if (command._tag !== "StandardCommand" || !command.args.includes("fetch"))
                return original.run(command, options)
              const message = `fatal: authentication failed for 'https://fixture:SYNTHETIC_GIT_SECRET${"x".repeat(truncated ? 20000 : 6000)}@example.invalid/repo'`
              return Effect.succeed({
                command: "git fetch",
                exitCode: 128,
                stdout: Buffer.alloc(0),
                stderr: Buffer.from(message).subarray(0, 16384),
                stdoutTruncated: false,
                stderrTruncated: truncated,
              })
            },
          }),
        ),
      ),
  )
}

it.live("retains every stash instead of deleting a shifted reflog entry", () =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      yield* Effect.promise(async () => {
        await initGit(tmp.path, "-b", "main")
        await fs.writeFile(path.join(tmp.path, "file.txt"), "base\n")
        await $`git add file.txt`.cwd(tmp.path).quiet()
        await $`git commit -m base`.cwd(tmp.path).quiet()
        await fs.writeFile(path.join(tmp.path, "file.txt"), "selected\n")
        await $`git stash push -m selected`.cwd(tmp.path).quiet()
        await fs.writeFile(path.join(tmp.path, "file.txt"), "other\n")
        await $`git stash push -m other`.cwd(tmp.path).quiet()
        await fs.writeFile(path.join(tmp.path, "file.txt"), "concurrent\n")
      })
      const concurrent = (yield* Effect.promise(() => $`git stash create`.cwd(tmp.path).text())).trim()
      yield* Effect.promise(() => $`git restore file.txt`.cwd(tmp.path).quiet())
      yield* provide(
        tmp.path,
        Effect.gen(function* () {
          const git = yield* GitWorkspace.Service
          const before = yield* git.stashes()
          const selected = before[1]
          const other = before[0]
          if (!selected || !other) throw new Error("Expected two stashes")
          const result = yield* git.dropStash({ ref: selected.hash }).pipe(Effect.exit)
          expect((yield* git.stashes()).some((stash) => stash.hash === other.hash)).toBe(true)
          expect(yield* git.stashes()).toEqual(before)
          expect(Exit.isFailure(result)).toBe(true)
          expect(yield* git.popStash({ ref: selected.hash }).pipe(Effect.flip)).toMatchObject({
            code: "rejected",
            message: expect.stringContaining("retained"),
          })
          expect(yield* contents(tmp.path, "file.txt")).toBe("base\n")
          yield* git.applyStash({ ref: selected.hash })
          expect(yield* contents(tmp.path, "file.txt")).toBe("selected\n")
          expect(yield* git.stashes()).toEqual(before)
        }),
        (original) => ({
          ...original,
          run: (command, options) => {
            if (
              command._tag !== "StandardCommand" ||
              !command.args.some((arg, index) => arg === "stash" && command.args[index + 1] === "drop")
            )
              return original.run(command, options)
            // Another Git process changes the reflog after the backend resolves its numerical selector.
            return Effect.promise(() => $`git stash store -m concurrent ${concurrent}`.cwd(tmp.path).quiet()).pipe(
              Effect.andThen(original.run(command, options)),
            )
          },
        }),
      )
    }),
  ),
)
