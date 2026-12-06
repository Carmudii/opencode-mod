import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { ChildProcess } from "effect/process"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppProcess } from "@opencode/util/process"
import { FSUtil } from "@opencode/util/fs-util"
import { Git } from "@opencode/core/git"
import { Bus } from "@opencode/core/bus"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { State } from "@opencode/core/state"
import { Vcs } from "@opencode/core/vcs"
import { VcsGitPlugin } from "@opencode/core/plugin/vcs/git"
import type { VcsDefinition, VcsDiffInput } from "@opencode/plugin/effect/vcs"
import { FileSystem } from "@opencode/schema/filesystem"
import { VcsEvent } from "@opencode/schema/vcs-event"
import { git, initGit } from "./fixture/git"
import { location } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it, testEffect } from "./lib/effect"
import { host } from "./plugin/host"

const Done = Bus.ephemeral({ type: "test.vcs.done", schema: {} })
const here = Location.node.replace(
  Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(import.meta.dir) }))),
)
const synthetic = testEffect(LayerNode.compile(LayerNode.group([Vcs.node, Bus.node]), { replacements: [here] }))

const provide = (directory: string, input: { git?: boolean; worktree?: string } = {}) =>
  Effect.provide(
    LayerNode.compile(LayerNode.group([Vcs.node, Bus.node, Location.node, AppProcess.node, FSUtil.node, Git.node]), {
      replacements: [
        Location.node.replace(
          Layer.succeed(
            Location.Service,
            Location.Service.of(
              location(
                { directory: AbsolutePath.make(directory) },
                {
                  projectDirectory: input.worktree ? AbsolutePath.make(input.worktree) : undefined,
                  ...(input.git
                    ? { vcs: { type: "git", store: AbsolutePath.make(path.join(input.worktree ?? directory, ".git")) } }
                    : {}),
                },
              ),
            ),
          ),
        ),
      ],
    }),
  )

const withTmp = <A, E, R>(f: (directory: string) => Effect.Effect<A, E, R>) =>
  tmpdirScoped().pipe(Effect.flatMap((tmp) => f(tmp.path)))

const withGit = <A, E, R>(f: (directory: string) => Effect.Effect<A, E, R>, input: { scope?: string } = {}) =>
  withTmp((directory) =>
    Effect.promise(async () => {
      await initGit(directory, "-b", "main")
      if (input.scope) await fs.mkdir(path.join(directory, input.scope), { recursive: true })
    }).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const vcs = yield* Vcs.Service
          const context = host()
          yield* VcsGitPlugin.Plugin.effect({
            ...context,
            vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
          })
          return yield* f(directory)
        }).pipe(provide(path.join(directory, input.scope ?? "."), { git: true, worktree: directory })),
      ),
    ),
  )

async function commitAll(directory: string, message: string) {
  await $`git add -A`.cwd(directory).quiet()
  await $`git commit -m ${message}`.cwd(directory).quiet()
}

async function addSubmodule(directory: string, file: string) {
  const child = path.join(directory, file)
  await initGit(child, "-b", "main")
  await fs.mkdir(path.join(child, "src"))
  await fs.writeFile(path.join(child, "src/file[1].txt"), "base\n")
  await fs.writeFile(path.join(child, "src/gone.txt"), "gone\n")
  await fs.writeFile(path.join(child, ".gitignore"), "*.log\n")
  await commitAll(child, "submodule base")
  await $`git -c protocol.file.allow=always submodule add ${`./${file}`} ${file}`.cwd(directory).quiet()
  await $`git submodule absorbgitdirs ${file}`.cwd(directory).quiet()
  return child
}

const submoduleFolder = (vcs: Vcs.Interface, folder: string) =>
  vcs.diff("working", {
    folder,
    context: 3,
    untracked: "folders",
  })

async function gitMetadata(directory: string) {
  const names = (await fs.readdir(directory))
    .filter((name) => name === "index" || name === "config" || name.startsWith("sharedindex."))
    .toSorted()
  return Promise.all(
    names.map(async (name) => {
      const file = path.join(directory, name)
      const stat = await fs.stat(file, { bigint: true })
      return {
        name,
        content: await fs.readFile(file),
        ino: stat.ino,
        size: stat.size,
        mode: stat.mode,
        // Git refreshes shared-index expiry even with --no-optional-locks; its contents stay immutable.
        ...(name.startsWith("sharedindex.") ? {} : { mtime: stat.mtimeNs, ctime: stat.ctimeNs }),
      }
    }),
  )
}

const provider = (input: Partial<VcsDefinition> = {}) =>
  ({
    id: "custom",
    name: "Custom VCS",
    info: () => Effect.succeed({ branch: { current: "feature", default: "main" } }),
    branches: () => Effect.succeed(["feature", "main"]),
    status: () => Effect.succeed([{ file: "file.txt", additions: 1, deletions: 0, status: "added" }]),
    diff: () => Effect.succeed([{ file: "file.txt", patch: "+hello", additions: 1, deletions: 0, status: "added" }]),
    ...input,
  }) satisfies VcsDefinition

describe("Vcs", () => {
  it.live("routes initialization through the requested provider before a repository exists", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        const calls: string[] = []
        yield* vcs.transform((editor) => {
          editor.add(provider({ id: "read-only" }))
          editor.add(
            provider({
              id: "custom",
              init: (input) => Effect.sync(() => void calls.push(input.worktree)),
            }),
          )
        })
        expect(yield* vcs.initialize("missing").pipe(Effect.flip)).toMatchObject({ kind: "unknown" })
        expect(yield* vcs.initialize("read-only").pipe(Effect.flip)).toMatchObject({ kind: "unsupported" })
        expect(calls).toEqual([])
        yield* vcs.initialize("custom")
        expect(calls).toEqual([directory])
      }).pipe(provide(directory)),
    ),
  )

  it.live("returns empty results outside version control", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        expect(yield* vcs.info()).toEqual({ branch: {} })
        expect(yield* vcs.branches()).toEqual([])
        expect(yield* vcs.base()).toBeNull()
        expect(yield* vcs.status()).toEqual([])
        expect(yield* vcs.diff("working")).toEqual([])
        expect(yield* vcs.diff("branch")).toEqual([])
      }).pipe(provide(directory)),
    ),
  )

  it.live("serves scoped providers and restores the fallback after disposal", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        const registration = yield* vcs.transform((editor) => {
          editor.add(provider())
          editor.default.set("custom")
        })

        expect(yield* vcs.info()).toEqual({ provider: "custom", branch: { current: "feature", default: "main" } })
        expect(yield* vcs.base()).toBeNull()
        expect(yield* vcs.branches()).toEqual(["feature", "main"])
        expect(yield* vcs.status()).toEqual([{ file: "file.txt", additions: 1, deletions: 0, status: "added" }])
        expect(yield* vcs.diff("working")).toEqual([
          { file: "file.txt", patch: "+hello", additions: 1, deletions: 0, status: "added" },
        ])

        yield* registration.dispose
        expect(yield* vcs.info()).toEqual({ branch: {} })
        expect(yield* vcs.status()).toEqual([])
      }).pipe(provide(directory)),
    ),
  )

  it.live("automatically selects a provider matching the resolved repository", () =>
    withGit(() =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        const registration = yield* vcs.transform((editor) => editor.add(provider({ id: "git" })))
        expect(yield* vcs.info()).toEqual({ provider: "git", branch: { current: "feature", default: "main" } })

        yield* registration.dispose
        expect(yield* vcs.info()).toEqual({ provider: "git", branch: { current: "main", default: undefined } })
      }),
    ),
  )

  synthetic.effect("reads batched providers without refreshing intermediate selections", () =>
    Effect.gen(function* () {
      const vcs = yield* Vcs.Service
      const reads: string[] = []
      yield* State.batch(
        Effect.gen(function* () {
          yield* vcs.transform((editor) => {
            editor.add(
              provider({
                info: () =>
                  Effect.sync(() => {
                    reads.push("intermediate")
                    return { branch: { current: "intermediate" } }
                  }),
              }),
            )
            editor.default.set("custom")
          })
          expect((yield* vcs.status())[0]?.file).toBe("file.txt")
          expect(yield* vcs.info()).toEqual({ branch: {} })
          yield* vcs.transform((editor) =>
            editor.add(
              provider({
                info: () =>
                  Effect.sync(() => {
                    reads.push("final")
                    return { branch: { current: "final" } }
                  }),
              }),
            ),
          )
        }),
      )
      expect(reads).toEqual(["final"])
      expect(yield* vcs.info()).toEqual({ provider: "custom", branch: { current: "final" } })
    }),
  )

  it.live("passes location scope and bounded diff options to providers", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const observed: VcsDiffInput[] = []
        const vcs = yield* Vcs.Service
        yield* vcs.transform((editor) => {
          editor.add(
            provider({
              diff: (input) =>
                Effect.sync(() => {
                  observed.push(input)
                  return [{ file: "file.txt", patch: "+hello", additions: 1, deletions: 0, status: "added" }]
                }),
            }),
          )
          editor.default.set("custom")
        })

        yield* vcs.diff("committed", { context: 3, base: "release", path: "file.txt" })
        expect(observed).toEqual([
          {
            directory,
            worktree: directory,
            canonical: directory,
            mode: "committed",
            base: "release",
            path: "file.txt",
            context: 3,
            maxOutputBytes: 10_000_000,
          },
        ])
      }).pipe(provide(directory)),
    ),
  )

  it.live("validates provider results and bounds oversized patches", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        yield* vcs.transform((editor) => {
          editor.add(
            provider({
              status: () => Effect.succeed([{ file: "file.txt", additions: -1, deletions: 0, status: "added" }]),
              diff: () =>
                Effect.succeed([
                  { file: "file.txt", patch: "x".repeat(10_000_001), additions: 1, deletions: 0, status: "added" },
                ]),
            }),
          )
          editor.default.set("custom")
        })

        expect(yield* vcs.status()).toEqual([])
        const rows = yield* vcs.diff("working")
        expect(rows).toHaveLength(1)
        expect(Buffer.byteLength(rows[0].patch)).toBeLessThan(1000)
        expect(rows[0].additions).toBe(1)
      }).pipe(provide(directory)),
    ),
  )

  it.live("preserves provider interruption", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        let interrupt = false
        yield* vcs.transform((editor) => {
          editor.add(
            provider({
              info: () => (interrupt ? Effect.interrupt : Effect.succeed({ branch: { current: "feature" } })),
              status: () => Effect.never,
              diff: () => Effect.never,
              base: () => Effect.never,
            }),
          )
          editor.default.set("custom")
        })

        const fiber = yield* Effect.forkChild(vcs.status())
        yield* Fiber.interrupt(fiber)
        const exit = yield* Fiber.await(fiber)
        expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBeTrue()
        const diff = yield* Effect.forkChild(vcs.diff("committed"))
        yield* Fiber.interrupt(diff)
        const interrupted = yield* Fiber.await(diff)
        expect(Exit.isFailure(interrupted) && Cause.hasInterrupts(interrupted.cause)).toBeTrue()
        const base = yield* Effect.forkChild(vcs.base())
        yield* Fiber.interrupt(base)
        const cancelled = yield* Fiber.await(base)
        expect(Exit.isFailure(cancelled) && Cause.hasInterrupts(cancelled.cause)).toBeTrue()

        interrupt = true
        const refreshed = yield* vcs.reload().pipe(Effect.exit)
        expect(Exit.isFailure(refreshed) && Cause.hasInterruptsOnly(refreshed.cause)).toBeTrue()
      }).pipe(provide(directory)),
    ),
  )

  it.effect("stops in-flight and queued VCS reloads when its layer closes", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const root = yield* Scope.make()
      yield* Effect.addFinalizer(() =>
        Deferred.succeed(release, undefined).pipe(Effect.andThen(State.shutdown(Scope.close(root, Exit.void)))),
      )
      const context = yield* Layer.buildWithScope(
        LayerNode.compile(Vcs.node, { replacements: [Bus.node.replace(Layer.succeed(Bus.Service, bus)), here] }),
        root,
      )
      const vcs = Context.get(context, Vcs.Service)
      const reads: string[] = []
      const observed: (string | undefined)[] = []
      yield* Effect.acquireRelease(
        bus.listen((event) =>
          Effect.sync(() => {
            if (event.type !== VcsEvent.BranchUpdated.type) return
            observed.push(Schema.decodeUnknownSync(VcsEvent.BranchUpdated.data)(event.data).branch)
          }),
        ),
        (unsubscribe) => unsubscribe,
      )
      let branch = "initial"
      let block = false
      yield* vcs
        .transform((editor) => {
          editor.add(
            provider({
              info: () =>
                Effect.gen(function* () {
                  const value = branch
                  reads.push(value)
                  if (block) {
                    block = false
                    yield* Deferred.succeed(entered, undefined)
                    yield* Deferred.await(release)
                  }
                  return { branch: { current: value } }
                }),
            }),
          )
          editor.default.set("custom")
        })
        .pipe(Scope.provide(root))
      observed.length = 0

      block = true
      const first = yield* vcs.reload().pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(entered)
      branch = "late"
      const second = yield* vcs.reload().pipe(Effect.forkChild({ startImmediately: true }))
      expect(reads).toEqual(["initial", "initial"])
      expect(first.pollUnsafe()).toBeUndefined()
      expect(second.pollUnsafe()).toBeUndefined()
      const snapshot = yield* vcs.info()

      const shutdown = yield* State.shutdown(Scope.close(root, Exit.void)).pipe(
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust("1 millis")
      expect(shutdown.pollUnsafe()).toBeDefined()
      expect(first.pollUnsafe()).toBeDefined()
      expect(second.pollUnsafe()).toBeDefined()
      expect(yield* Deferred.isDone(release)).toBe(false)
      yield* Fiber.join(shutdown)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      expect(reads).toEqual(["initial", "initial"])
      expect(observed).toEqual([])
      expect(yield* vcs.info()).toBe(snapshot)
    }).pipe(Effect.provide(LayerNode.compile(Bus.node))),
  )

  it.live("keeps watching HEAD changes after a transform replay failure", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        const bus = yield* Bus.Service
        const replayed = yield* Deferred.make<void>()
        const faulty = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(faulty, Exit.void))
        let branch = "initial"
        yield* vcs.transform((editor) =>
          editor.add(provider({ id: "git", info: () => Effect.sync(() => ({ branch: { current: branch } })) })),
        )
        const failure = new Error("fixture replay failed")
        let replays = 0
        const failed = yield* vcs
          .transform(() => {
            if (++replays === 2) Deferred.doneUnsafe(replayed, Exit.void)
            throw failure
          })
          .pipe(Scope.provide(faulty), Effect.exit)
        expect(Exit.isFailure(failed) && Cause.squash(failed.cause)).toBe(failure)

        yield* bus.publish(FileSystem.Event.Changed, { file: path.join(directory, ".git", "HEAD"), event: "change" })
        yield* Deferred.await(replayed).pipe(Effect.timeout("1 second"))
        yield* Effect.yieldNow
        const status = yield* vcs.status().pipe(Effect.exit)
        expect(Exit.isFailure(status) && Cause.squash(status.cause)).toBe(failure)
        expect((yield* vcs.info()).branch.current).toBe("initial")

        branch = "recovered"
        yield* Scope.close(faulty, Exit.void)
        expect((yield* vcs.info()).branch.current).toBe("recovered")
        const updated = yield* bus
          .subscribe(VcsEvent.BranchUpdated)
          .pipe(Stream.runHead, Effect.timeout("1 second"), Effect.forkScoped({ startImmediately: true }))
        branch = "after-recovery"
        yield* bus.publish(FileSystem.Event.Changed, { file: path.join(directory, ".git", "HEAD"), event: "change" })
        expect(Option.getOrUndefined(yield* Fiber.join(updated))).toMatchObject({ data: { branch: "after-recovery" } })
        expect((yield* vcs.info()).branch.current).toBe("after-recovery")
      }),
    ),
  )

  it.live("serializes filesystem and config refreshes while reading the latest desired provider", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        const bus = yield* Bus.Service
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const accepted = yield* Deferred.make<void>()
        const reads: string[] = []
        yield* vcs.transform((editor) =>
          editor.add(
            provider({
              id: "git",
              info: () =>
                Effect.gen(function* () {
                  reads.push(reads.length === 0 ? "initial" : "filesystem")
                  if (reads.length === 1) return { branch: { current: "initial" } }
                  yield* Deferred.succeed(started, undefined)
                  yield* Deferred.await(release)
                  return { branch: { current: "filesystem" } }
                }),
            }),
          ),
        )
        const updates = yield* bus
          .subscribe(VcsEvent.BranchUpdated)
          .pipe(Stream.take(2), Stream.runLast, Effect.forkScoped({ startImmediately: true }))

        yield* Effect.gen(function* () {
          yield* bus.publish(FileSystem.Event.Changed, { file: path.join(directory, ".git", "HEAD"), event: "change" })
          yield* Deferred.await(started)
          const configured = yield* State.batch(
            Effect.gen(function* () {
              yield* vcs.transform((editor) =>
                editor.add(
                  provider({
                    id: "git",
                    info: () =>
                      Effect.sync(() => {
                        reads.push("config")
                        return { branch: { current: "config" } }
                      }),
                    status: () => Effect.succeed([{ file: "config.txt", additions: 1, deletions: 0, status: "added" }]),
                  }),
                ),
              )
              expect((yield* vcs.status())[0]?.file).toBe("config.txt")
              expect(yield* vcs.info()).toEqual({ provider: "git", branch: { current: "initial" } })
              yield* Deferred.succeed(accepted, undefined)
            }),
          ).pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.await(accepted)
          expect(reads).toEqual(["initial", "filesystem"])

          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(configured)
          expect(Option.getOrUndefined(yield* Fiber.join(updates))?.data.branch).toBe("config")
          expect(yield* vcs.info()).toEqual({ provider: "git", branch: { current: "config" } })
          expect(reads).toEqual(["initial", "filesystem", "config"])
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
      }),
    ),
  )

  synthetic.effect("keeps branch streams current when listeners change the selected provider", () =>
    Effect.gen(function* () {
      const vcs = yield* Vcs.Service
      const bus = yield* Bus.Service
      const scope = yield* Effect.scope
      const updates = yield* bus.subscribe([VcsEvent.BranchUpdated, Done]).pipe(
        Stream.takeUntil((event) => event.type === Done.type),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      )
      const unsubscribe = yield* bus.listen((event) => {
        if (
          event.type !== VcsEvent.BranchUpdated.type ||
          Schema.decodeUnknownSync(VcsEvent.BranchUpdated.data)(event.data).branch !== "feature"
        )
          return Effect.void
        return vcs
          .transform((editor) =>
            editor.add(provider({ info: () => Effect.succeed({ branch: { current: "listener" } }) })),
          )
          .pipe(Scope.provide(scope), Effect.asVoid)
      })
      yield* Effect.gen(function* () {
        yield* vcs.transform((editor) => {
          editor.add(provider())
          editor.default.set("custom")
        })
        yield* bus.publish(Done, {})
        const events = (yield* Fiber.join(updates)).filter((event) => event.type === VcsEvent.BranchUpdated.type)
        expect(yield* vcs.info()).toEqual({ provider: "custom", branch: { current: "listener" } })
        expect(events.length).toBeGreaterThanOrEqual(2)
        expect(events.at(-1)?.data.branch).toBe((yield* vcs.info()).branch.current)
      }).pipe(Effect.ensuring(unsubscribe))
    }),
  )

  it.live("lists local branches by recent activity", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "one\n")
          await commitAll(directory, "initial")
          await $`git checkout -b z-recent`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "file.txt"), "two\n")
          await $`git add -A`.cwd(directory).quiet()
          await $`git commit -m recent`
            .cwd(directory)
            .env({
              ...process.env,
              GIT_AUTHOR_DATE: "2030-01-01T00:00:00Z",
              GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z",
            })
            .quiet()
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.branches()).toEqual(["z-recent", "main"])
        expect(yield* vcs.branches({ limit: 1 })).toEqual(["z-recent"])
        expect(yield* vcs.branches({ search: "MAIN", limit: 1 })).toEqual(["main"])
        expect(yield* vcs.branches({ search: "*" })).toEqual([])
      }),
    ),
  )

  it.live("lists remote branches without remote HEAD symrefs", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "one\n")
          await commitAll(directory, "initial")
          await $`git tag main`.cwd(directory).quiet()
          await $`git remote add origin ${directory}`.cwd(directory).quiet()
          await $`git remote add fork ${directory}`.cwd(directory).quiet()
          await $`git fetch --quiet origin`.cwd(directory).quiet()
          await $`git fetch --quiet fork`.cwd(directory).quiet()
          await $`git remote set-head origin main`.cwd(directory).quiet()
          await $`git remote set-head fork main`.cwd(directory).quiet()
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.branches()).toEqual(["main", "fork/main", "origin/main"])
        expect(yield* vcs.branches({ limit: 2 })).toEqual(["main", "fork/main"])
        expect(yield* vcs.branches({ search: "origin" })).toEqual(["origin/main"])
        expect(yield* vcs.branches({ search: "MAIN", limit: 2 })).toEqual(["main", "fork/main"])
      }),
    ),
  )

  it.live("lists real branches ending in /HEAD while excluding symbolic refs", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await git(directory, "commit", "--allow-empty", "-m", "initial")
          await git(directory, "branch", "topic/HEAD")
          await git(directory, "update-ref", "refs/remotes/origin/main", "HEAD")
          await git(directory, "update-ref", "refs/remotes/origin/topic/HEAD", "HEAD")
          await git(directory, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.branches()).toEqual(["main", "topic/HEAD", "origin/main", "origin/topic/HEAD"])
        expect(yield* vcs.branches({ search: "topic" })).toEqual(["topic/HEAD", "origin/topic/HEAD"])
        expect(yield* vcs.branches({ search: "HEAD" })).toEqual(["topic/HEAD", "origin/topic/HEAD"])
        expect(yield* vcs.branches({ search: "HEAD", limit: 1 })).toEqual(["topic/HEAD"])
      }),
    ),
  )

  it.live("reports modified, deleted, and untracked files", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "keep.txt"), "one\ntwo\n")
          await fs.writeFile(path.join(directory, "gone.txt"), "bye\n")
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(directory, "keep.txt"), "one\nthree\n")
          await fs.rm(path.join(directory, "gone.txt"))
          await fs.writeFile(path.join(directory, "new.txt"), "hello\nworld\n")
        })
        const vcs = yield* Vcs.Service
        const status = yield* vcs.status()
        expect(status).toEqual([
          { file: "gone.txt", additions: 0, deletions: 1, status: "deleted" },
          { file: "keep.txt", additions: 1, deletions: 1, status: "modified" },
          { file: "new.txt", additions: 2, deletions: 0, status: "added" },
        ])
      }),
    ),
  )

  it.live("batches untracked files without spawning Git per file or touching the index", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const count = 40
        yield* Effect.promise(async () => {
          await initGit(directory, "-b", "main")
          await fs.writeFile(path.join(directory, "keep.txt"), "one\n")
          await fs.writeFile(path.join(directory, ".gitignore"), "*.log\n")
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(directory, "staged.txt"), "staged\n")
          await $`git add staged.txt`.cwd(directory).quiet()
          await fs.mkdir(path.join(directory, "evals/nested"), { recursive: true })
          await Promise.all(
            Array.from({ length: count }, (_, index) =>
              fs.writeFile(path.join(directory, `evals/nested/file-${index}.md`), `line ${index}\nmore\n`),
            ),
          )
          await fs.writeFile(path.join(directory, "evals/ignored.log"), "ignored\n")
        })
        const index = yield* Effect.promise(() => fs.readFile(path.join(directory, ".git/index")))
        const vcs = yield* Vcs.Service
        const processes = yield* AppProcess.Service
        let spawned = 0
        const context = host()
        yield* VcsGitPlugin.Plugin.effect({
          ...context,
          vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
        }).pipe(
          Effect.provideService(
            AppProcess.Service,
            AppProcess.Service.of({
              ...processes,
              run: (command, options) => {
                spawned++
                return processes.run(command, options)
              },
            }),
          ),
        )

        const diff = yield* vcs.diff("working")
        const status = yield* vcs.status()
        expect(spawned).toBeLessThan(count)
        expect(diff.map((row) => row.file)).toEqual(status.map((row) => row.file))
        expect(diff).toHaveLength(count + 1)
        expect(diff.some((row) => row.file.endsWith(".log"))).toBeFalse()
        expect(diff.find((row) => row.file === "staged.txt")).toMatchObject({ status: "added", additions: 1 })
        expect(diff.find((row) => row.file === "evals/nested/file-7.md")).toMatchObject({
          status: "added",
          additions: 2,
          deletions: 0,
        })
        expect(diff.find((row) => row.file === "evals/nested/file-7.md")?.patch).toContain("+line 7")
        expect(status.find((row) => row.file === "evals/nested/file-7.md")).toMatchObject({ additions: 2 })
        expect(yield* Effect.promise(() => fs.readFile(path.join(directory, ".git/index")))).toEqual(index)
      }).pipe(provide(directory, { git: true, worktree: directory })),
    ),
  )

  it.live("reads tracked and untracked files inside initialized submodules without writing their indexes", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        const child = yield* Effect.promise(() => addSubmodule(directory, "modules/lib[1]"))
        const nested = yield* Effect.promise(() => addSubmodule(child, "vendor/inner"))
        yield* Effect.promise(async () => {
          await commitAll(child, "nested submodule")
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(child, "src/file[1].txt"), "changed\n")
          await fs.rm(path.join(child, "src/gone.txt"))
          await fs.writeFile(path.join(child, "src/new.txt"), "untracked\n")
          await fs.writeFile(path.join(child, "src/ignored.log"), "ignored\n")
          await fs.writeFile(path.join(nested, "src/file[1].txt"), "nested change\n")
        })
        const vcs = yield* Vcs.Service
        const file = "modules/lib[1]/src/file[1].txt"
        const stores = yield* Effect.promise(() =>
          Promise.all(
            [directory, child, nested].map(async (cwd) =>
              (await $`git rev-parse --absolute-git-dir`.cwd(cwd).quiet().text()).trim(),
            ),
          ),
        )
        const before = yield* Effect.promise(() => Promise.all(stores.map(gitMetadata)))
        const folders = yield* vcs.diff("working", { untracked: "folders" })
        expect(folders).toEqual([
          { file: "modules/lib[1]/", patch: "", additions: 0, deletions: 0, status: "modified", submodule: true },
        ])
        const rows = yield* submoduleFolder(vcs, "modules/lib[1]")
        expect(rows.find((row) => row.file === file)).toMatchObject({
          status: "modified",
          additions: 1,
          deletions: 1,
        })
        expect(rows.find((row) => row.file === file)?.patch).toContain("-base\n+changed")
        expect(rows.find((row) => row.file === "modules/lib[1]/src/gone.txt")?.status).toBe("deleted")
        expect(rows.find((row) => row.file === "modules/lib[1]/src/new.txt")?.patch).toContain("+untracked")
        expect(rows.find((row) => row.file === file)?.patch).toContain(`+++ b/${file}`)
        expect(rows.find((row) => row.file === "modules/lib[1]/vendor/inner/")).toMatchObject({ submodule: true })
        const nestedRows = yield* submoduleFolder(vcs, "modules/lib[1]/vendor/inner/src")
        expect(nestedRows[0]?.file).toBe("modules/lib[1]/vendor/inner/src/file[1].txt")
        expect(nestedRows[0]?.patch).toContain("+nested change")
        expect(rows.some((row) => row.file.endsWith(".log"))).toBe(false)
        expect((yield* vcs.diff("working", { path: file }))[0]?.patch).toContain("-base\n+changed")
        expect((yield* vcs.diff("working", { path: "modules/lib[1]/src/new.txt" }))[0]?.patch).toContain("+untracked")
        expect(yield* vcs.diff("working", { path: "modules/lib[1]/src/file1.txt" })).toEqual([])
        expect(yield* Effect.promise(() => Promise.all(stores.map(gitMetadata)))).toEqual(before)
        yield* Effect.promise(() =>
          Promise.all(stores.map((store) => fs.writeFile(path.join(store, "index.lock"), "owned by another writer\n"))),
        )
        expect(yield* vcs.diff("working", { untracked: "folders" })).toEqual(folders)
        expect(yield* submoduleFolder(vcs, "modules/lib[1]")).toEqual(rows)
        expect(yield* Effect.promise(() => Promise.all(stores.map(gitMetadata)))).toEqual(before)
        expect(
          yield* Effect.promise(() =>
            Promise.all(stores.map((store) => fs.readFile(path.join(store, "index.lock"), "utf8"))),
          ),
        ).toEqual(stores.map(() => "owned by another writer\n"))
      }),
    ),
  )

  it.live("reads added submodules and changes consisting only of untracked submodule files", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        const child = yield* Effect.promise(() => addSubmodule(directory, "module"))
        const vcs = yield* Vcs.Service
        expect((yield* vcs.diff("working")).find((row) => row.file === "module/src/file[1].txt")).toMatchObject({
          status: "added",
          patch: expect.stringContaining("+base"),
        })
        expect(
          (yield* submoduleFolder(vcs, "module/src")).find((row) => row.file.endsWith("file[1].txt"))?.patch,
        ).toContain("+base")
        yield* Effect.promise(async () => {
          await commitAll(directory, "initial")
          await fs.mkdir(path.join(child, "scratch/deep"), { recursive: true })
          await fs.writeFile(path.join(child, "scratch/deep/new[1].txt"), "new file\n")
        })
        const rows = yield* vcs.diff("working", { untracked: "folders" })
        expect(rows.map((row) => row.file)).toEqual(["module/"])
        const ordinary = yield* submoduleFolder(vcs, "module")
        expect(ordinary.map((row) => row.file)).toEqual(["module/scratch/"])
        expect(ordinary[0]).not.toHaveProperty("submodule")
        expect((yield* submoduleFolder(vcs, "module/scratch/deep"))[0]?.patch).toContain("+new file")
        const file = "module/scratch/deep/new[1].txt"
        expect((yield* vcs.diff("working", { path: file }))[0]).toMatchObject({
          file,
          status: "added",
          additions: 1,
          patch: expect.stringContaining(`+++ b/${file}`),
        })
        expect((yield* vcs.diff("working")).find((row) => row.file === file)?.patch).toContain("+new file")
      }),
    ),
  )

  it.live("uses the parent gitlink commits for submodule working, branch, and committed diffs", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        const child = yield* Effect.promise(() => addSubmodule(directory, "module"))
        yield* Effect.promise(async () => {
          await commitAll(directory, "initial")
          await $`git checkout -b feature main`.cwd(directory).quiet()
          await fs.writeFile(path.join(child, "src/file[1].txt"), "committed\n")
          await commitAll(child, "child update")
          await commitAll(directory, "update gitlink")
          await fs.writeFile(path.join(child, "src/file[1].txt"), "dirty\n")
          await fs.writeFile(path.join(child, "src/new.txt"), "untracked\n")
        })
        const vcs = yield* Vcs.Service
        const file = "module/src/file[1].txt"
        expect(
          (yield* vcs.diff("branch", { untracked: "folders" })).find((row) => row.file === "module/"),
        ).toMatchObject({ submodule: true })
        const committed = yield* vcs.diff("committed")
        expect(committed.find((row) => row.file === file)?.patch).toContain("-base\n+committed")
        expect(committed.some((row) => row.file.endsWith("new.txt"))).toBe(false)
        expect(committed.find((row) => row.file === "module")?.patch).toContain("Subproject commit")
        expect((yield* vcs.diff("working", { path: file }))[0]?.patch).toContain("-committed\n+dirty")
        expect((yield* vcs.diff("branch", { path: file }))[0]?.patch).toContain("-base\n+dirty")
        expect((yield* vcs.diff("committed", { path: file }))[0]?.patch).toContain("-base\n+committed")
        expect((yield* vcs.diff("branch")).find((row) => row.file === "module/src/new.txt")?.patch).toContain(
          "+untracked",
        )
        yield* Effect.promise(async () => {
          await $`git add src/file[1].txt`.cwd(child).quiet()
          await fs.writeFile(path.join(child, "src/file[1].txt"), "unstaged\n")
        })
        expect((yield* vcs.diff("working", { path: file }))[0]?.patch).toContain("-committed\n+unstaged")
        yield* Effect.promise(() => commitAll(child, "child ahead of parent"))
        expect((yield* vcs.diff("working", { path: file }))[0]?.patch).toContain("-committed\n+unstaged")
        expect(yield* vcs.diff("committed")).toEqual(committed)
        yield* Effect.promise(() => $`git rm --cached -- module`.cwd(directory).quiet())
        expect((yield* vcs.diff("committed", { folder: "module/src" }))[0]?.patch).toContain("-base\n+committed")
      }),
    ),
  )

  it.live("retains gitlink diffs for uninitialized and deleted submodules", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        const child = yield* Effect.promise(() => addSubmodule(directory, "module"))
        yield* Effect.promise(async () => {
          await commitAll(directory, "initial")
          await $`git checkout -b feature main`.cwd(directory).quiet()
          await fs.writeFile(path.join(child, "src/file[1].txt"), "committed\n")
          await commitAll(child, "child update")
          await commitAll(directory, "update gitlink")
          await $`git submodule deinit -f module`.cwd(directory).quiet()
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.diff("working")).toEqual([])
        const committed = yield* vcs.diff("committed")
        expect(committed.map((row) => row.file)).toEqual(["module"])
        expect(committed[0]?.patch).toContain("Subproject commit")
        expect(yield* vcs.diff("committed", { path: "module/src/file[1].txt" })).toEqual([])
        yield* Effect.promise(() => fs.rm(child, { recursive: true }))
        expect((yield* vcs.diff("working")).find((row) => row.file === "module")?.status).toBe("deleted")
        expect(yield* vcs.diff("working", { path: "module/src/file[1].txt" })).toEqual([])
      }),
    ),
  )

  it.live("rejects unrelated nested repositories and outside symlinks when expanding submodule folders", () =>
    withTmp((outside) =>
      withGit((directory) =>
        Effect.gen(function* () {
          const child = yield* Effect.promise(() => addSubmodule(directory, "module"))
          yield* Effect.promise(async () => {
            await commitAll(directory, "initial")
            await initGit(path.join(directory, "unrelated"), "-b", "main")
            await initGit(path.join(child, "unrelated"), "-b", "main")
            await fs.symlink(outside, path.join(directory, "outside"), "junction")
            await fs.symlink(outside, path.join(child, "outside"), "junction")
          })
          const vcs = yield* Vcs.Service
          for (const folder of ["unrelated", "module/unrelated"])
            expect(yield* submoduleFolder(vcs, folder).pipe(Effect.flip)).toMatchObject({
              _tag: "Vcs.DiffError",
              message: "Review folder belongs to another repository",
            })
          for (const folder of ["outside", "module/outside"])
            expect(yield* submoduleFolder(vcs, folder).pipe(Effect.flip)).toMatchObject({
              _tag: "Vcs.DiffError",
              message: "Invalid review folder",
            })
        }),
      ),
    ),
  )

  it.live("reuses root folder scans without changing repository index or config metadata", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await initGit(directory, "-b", "main")
          await Promise.all(
            Array.from({ length: 6 }, async (_, index) => {
              const folder = path.join(directory, `folder-${index}`)
              await fs.mkdir(folder)
              await fs.writeFile(path.join(folder, "keep.txt"), "tracked\n")
            }),
          )
          await $`git add .`.cwd(directory).quiet()
          await Promise.all(
            Array.from({ length: 6 }, async (_, index) => {
              const folder = path.join(directory, `folder-${index}`)
              await fs.writeFile(path.join(folder, "new.yaml"), "untracked\n")
              // Stable directory mtimes make cache eligibility independent of the test's clock tick.
              await fs.utimes(folder, 1_600_000_000, 1_600_000_000)
            }),
          )
          await fs.utimes(directory, 1_600_000_000, 1_600_000_000)
        })
        const metadata = () => gitMetadata(path.join(directory, ".git"))
        const before = yield* Effect.promise(metadata)
        const vcs = yield* Vcs.Service
        const processes = yield* AppProcess.Service
        const context = host()
        const scans: { paths: number; opens: number | undefined }[] = []
        yield* VcsGitPlugin.Plugin.effect({
          ...context,
          vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
        }).pipe(
          Effect.provideService(
            AppProcess.Service,
            AppProcess.Service.of({
              ...processes,
              run: (command, options) => {
                if (
                  command._tag !== "StandardCommand" ||
                  !command.args.includes("status") ||
                  command.args.includes("--untracked-files=no")
                )
                  return processes.run(command, options)
                return processes.run(ChildProcess.setEnv(command, { GIT_TRACE2_PERF: "1" }), options).pipe(
                  Effect.tap((result) =>
                    Effect.sync(() => {
                      expect(result.exitCode).toBe(0)
                      expect(result.stderrTruncated).toBe(false)
                      const trace = result.stderr.toString("utf8")
                      const paths = trace.match(/\bpaths-visited:(\d+)/)
                      const opens = trace.match(/\bopendir:(\d+)/)
                      expect(paths).not.toBeNull()
                      scans.push({ paths: Number(paths?.[1]), opens: opens ? Number(opens[1]) : undefined })
                    }),
                  ),
                )
              },
            }),
          ),
        )
        const first = yield* vcs.diff("working", { untracked: "folders" })
        const repeated = yield* Effect.all(
          [vcs.diff("working", { untracked: "folders" }), vcs.diff("working", { untracked: "folders" })],
          { concurrency: "unbounded" },
        )
        expect(first.filter((row) => row.file.endsWith("new.yaml"))).toHaveLength(6)
        expect(repeated).toEqual([first, first])
        expect(yield* Effect.promise(metadata)).toEqual(before)
        expect(scans).toHaveLength(3)
        const cold = scans[0]?.paths ?? 0
        expect(cold).toBeGreaterThan(0)
        for (const scan of scans.slice(1)) {
          expect(scan.paths).toBeLessThan(cold)
          expect(scan.opens).toBe(0)
        }
      }).pipe(provide(directory, { git: true, worktree: directory })),
    ),
  )

  it.live("keeps root folder listings fresh across filesystem and index changes without changing staging", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "keep.txt"), "base\n")
          await fs.writeFile(path.join(directory, ".gitignore"), "*.log\n")
          await commitAll(directory, "initial")
          await fs.mkdir(path.join(directory, "new"))
          await fs.writeFile(path.join(directory, "new", "child.yaml"), "child\n")
        })
        const vcs = yield* Vcs.Service
        // Git diff may refresh stat-only index entries; verify staging and config across actual file edits.
        // The stable scan keeper above separately requires byte-for-byte index and metadata preservation.
        const metadata = () =>
          Promise.all([
            $`git --no-optional-locks ls-files --stage -z`.cwd(directory).quiet().arrayBuffer(),
            fs.readFile(path.join(directory, ".git", "config")),
          ])
        const read = Effect.fnUntraced(function* () {
          const before = yield* Effect.promise(metadata)
          const rows = yield* vcs.diff("working", { untracked: "folders" })
          expect(yield* Effect.promise(metadata)).toEqual(before)
          return rows.map((row) => row.file)
        })
        expect(yield* read()).toEqual(["new/"])
        expect(yield* read()).toEqual(["new/"])

        yield* Effect.promise(() => fs.writeFile(path.join(directory, "created.yaml"), "created\n"))
        expect(yield* read()).toEqual(["created.yaml", "new/"])
        yield* Effect.promise(() =>
          fs.rename(path.join(directory, "created.yaml"), path.join(directory, "renamed.yaml")),
        )
        expect(yield* read()).toEqual(["new/", "renamed.yaml"])
        yield* Effect.promise(() => fs.rm(path.join(directory, "renamed.yaml")))
        expect(yield* read()).toEqual(["new/"])

        yield* Effect.promise(() => fs.writeFile(path.join(directory, ".gitignore"), "*.log\nnew/\n"))
        expect(yield* read()).toEqual([".gitignore"])
        yield* Effect.promise(() => fs.writeFile(path.join(directory, ".gitignore"), "*.log\n"))
        expect(yield* read()).toEqual(["new/"])

        const index = path.join(directory, ".git", "index")
        const saved = path.join(directory, ".git", "saved.index")
        yield* Effect.promise(async () => {
          await fs.copyFile(index, saved)
          await $`git add new/child.yaml`.cwd(directory).quiet()
        })
        expect(yield* read()).toEqual(["new/child.yaml"])
        // A different process can replace the index while this adapter remains alive.
        yield* Effect.promise(() => fs.rename(saved, index))
        expect(yield* read()).toEqual(["new/"])

        yield* Effect.promise(() => $`git update-index --split-index`.cwd(directory).quiet())
        expect(
          (yield* Effect.promise(() => fs.readdir(path.join(directory, ".git")))).some((name) =>
            name.startsWith("sharedindex."),
          ),
        ).toBe(true)
        expect(yield* read()).toEqual(["new/"])

        const lock = path.join(directory, ".git", "index.lock")
        yield* Effect.promise(() => fs.writeFile(lock, "another Git operation owns this lock\n"))
        expect(yield* read()).toEqual(["new/"])
        expect(yield* Effect.promise(() => fs.readFile(lock, "utf8"))).toBe("another Git operation owns this lock\n")
      }),
    ),
  )

  it.live("lists nested Git folders using the existing location", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, ".gitignore"), "*.log\n")
          await commitAll(directory, "initial")
          await fs.mkdir(path.join(directory, "research/deep"), { recursive: true })
          await fs.mkdir(path.join(directory, "research/empty"))
          await fs.writeFile(path.join(directory, "research/first.yaml"), "first\n")
          await fs.writeFile(path.join(directory, "research/deep/second.yaml"), "second\n")
          await fs.writeFile(path.join(directory, "research/ignored.log"), "ignored\n")
          await fs.writeFile(path.join(directory, "outside.yaml"), "outside\n")
        })
        const vcs = yield* Vcs.Service
        const location = yield* Location.Service
        const folder = yield* vcs.diff("working", { untracked: "folders", folder: "research" })
        expect(folder.map((row) => row.file).toSorted()).toEqual(["research/deep/", "research/first.yaml"])
        expect(folder.find((row) => row.file.endsWith("first.yaml"))?.patch).toContain("+first")
        const nested = yield* vcs.diff("working", { untracked: "folders", folder: "research/deep" })
        expect(nested.map((row) => row.file)).toEqual(["research/deep/second.yaml"])
        expect(yield* vcs.diff("working", { untracked: "folders", folder: "research/empty" })).toEqual([])
        expect(location.directory).toBe(AbsolutePath.make(directory))
        expect((yield* vcs.diff("working", { untracked: "folders" })).map((row) => row.file)).toEqual([
          "outside.yaml",
          "research/",
        ])
        for (const folder of ["..", directory, "missing", "outside.yaml"])
          expect(Exit.isFailure(yield* Effect.exit(vcs.diff("working", { folder })))).toBe(true)
        expect(
          Exit.isFailure(yield* Effect.exit(vcs.diff("working", { folder: "research", path: "outside.yaml" }))),
        ).toBe(true)
        yield* Effect.promise(() => initGit(path.join(directory, "research/deep"), "-b", "main"))
        expect(Exit.isFailure(yield* Effect.exit(vcs.diff("working", { folder: "research/deep" })))).toBe(true)
      }),
    ),
  )

  it.live("does not report an unregistered repository provider as an empty diff", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        expect(Exit.isFailure(yield* Effect.exit(vcs.diff("working")))).toBe(true)
        yield* vcs.transform((editor) => editor.add(provider({ id: "git" })))
        expect((yield* vcs.diff("working")).map((row) => row.file)).toEqual(["file.txt"])
      }).pipe(provide(directory, { git: true })),
    ),
  )

  it.live("lists an untracked folder as one entry and its entries from inside it when asked for folders", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await initGit(directory, "-b", "main")
          await fs.writeFile(path.join(directory, "keep.txt"), "one\n")
          await fs.writeFile(path.join(directory, ".gitignore"), "artifacts/\nresearch/noisy/a-*\n")
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(directory, "keep.txt"), "two\n")
          await fs.mkdir(path.join(directory, "artifacts"))
          await fs.mkdir(path.join(directory, "research/deep"), { recursive: true })
          await fs.mkdir(path.join(directory, "research/wide"), { recursive: true })
          await fs.mkdir(path.join(directory, "research/noisy"), { recursive: true })
          await fs.writeFile(path.join(directory, "research/noisy/z-important.ts"), "keep\n")
          await fs.writeFile(path.join(directory, "research/deep/inner.md"), "inner\n")
          await Promise.all(
            Array.from({ length: 505 }, (_, index) =>
              Promise.all([
                fs.writeFile(path.join(directory, `research/wide/${String(index).padStart(3, "0")}.md`), "wide\n"),
                fs.writeFile(path.join(directory, `research/noisy/a-${index}.log`), "ignored\n"),
              ]),
            ),
          )
          await Promise.all(
            Array.from({ length: 50 }, (_, index) =>
              Promise.all([
                fs.writeFile(path.join(directory, `artifacts/${index}.txt`), "ignored\n"),
                fs.writeFile(path.join(directory, `research/${index}.md`), `line ${index}\n`),
              ]),
            ),
          )
        })
        const review = (scope: string) =>
          Effect.gen(function* () {
            const vcs = yield* Vcs.Service
            const context = host()
            yield* VcsGitPlugin.Plugin.effect({
              ...context,
              vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
            })
            return {
              diff: yield* vcs.diff("working", { untracked: "folders" }),
              all: yield* vcs.diff("working"),
              status: yield* vcs.status(),
            }
          }).pipe(provide(path.join(directory, scope), { git: true, worktree: directory }))

        const root = yield* review(".")
        expect(root.diff.map((row) => row.file)).toEqual(["keep.txt", "research/"])
        expect(root.diff[1]).toMatchObject({ status: "added", additions: 0, deletions: 0 })
        // Callers that do not ask for folders, such as the TUI and plugins, still get every file.
        expect(root.all).toHaveLength(1 + 50 + 1 + 505 + 1)
        expect(root.status).toHaveLength(1 + 50 + 1 + 505 + 1)

        const folder = yield* review("research")
        expect(folder.diff).toHaveLength(53)
        expect(folder.diff.find((row) => row.file === "research/7.md")).toMatchObject({
          status: "added",
          additions: 1,
        })
        expect(folder.diff.find((row) => row.file === "research/7.md")?.patch).toContain("+line 7")
        expect(folder.diff.filter((row) => row.file.endsWith("/")).map((row) => row.file)).toEqual([
          "research/deep/",
          "research/noisy/",
          "research/wide/",
        ])
        expect(folder.diff.some((row) => row.more)).toBeFalse()
        expect((yield* review("research/deep")).diff.map((row) => row.file)).toEqual(["research/deep/inner.md"])

        const wide = (yield* review("research/wide")).diff
        expect(wide).toHaveLength(501)
        expect(wide.at(-2)?.file).toBe("research/wide/499.md")
        expect(wide.at(-1)).toMatchObject({ file: "research/wide/", more: true })

        // 505 ignored entries sort before the one that lists.
        expect((yield* review("research/noisy")).diff.map((row) => [row.file, row.more])).toEqual([
          ["research/noisy/z-important.ts", undefined],
        ])
      }),
    ),
  )

  it.live("stops listing an untracked folder after its scan budget and says more were not checked", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await initGit(directory, "-b", "main")
          await fs.writeFile(path.join(directory, ".gitignore"), "huge/a-*\n")
          await commitAll(directory, "initial")
          await fs.mkdir(path.join(directory, "huge"))
          await Promise.all(
            Array.from({ length: 5_000 }, (_, index) =>
              fs.writeFile(path.join(directory, `huge/a-${String(index).padStart(4, "0")}.log`), ""),
            ),
          )
          await fs.writeFile(path.join(directory, "huge/z-visible.ts"), "visible\n")
        })
        const vcs = yield* Vcs.Service
        const processes = yield* AppProcess.Service
        const context = host()
        let statuses = 0
        yield* VcsGitPlugin.Plugin.effect({
          ...context,
          vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
        }).pipe(
          Effect.provideService(
            AppProcess.Service,
            AppProcess.Service.of({
              ...processes,
              run: (command, options) => {
                if ("args" in command && command.args.includes("status")) statuses++
                return processes.run(command, options)
              },
            }),
          ),
        )

        const diff = yield* vcs.diff("working", { untracked: "folders" })
        expect(diff.map((row) => [row.file, row.more])).toEqual([["huge/", true]])
        // One status for the folder, then at most ten batches of 500.
        expect(statuses).toBeGreaterThan(1)
        expect(statuses).toBeLessThanOrEqual(11)
      }).pipe(provide(path.join(directory, "huge"), { git: true, worktree: directory })),
    ),
  )

  it.live("caches branch info and publishes HEAD changes", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "one\n")
          await commitAll(directory, "initial")
        })
        const vcs = yield* Vcs.Service
        const bus = yield* Bus.Service
        expect(yield* vcs.info()).toEqual({ provider: "git", branch: { current: "main", default: undefined } })

        const updated = yield* bus
          .subscribe(VcsEvent.BranchUpdated)
          .pipe(Stream.take(1), Stream.runHead, Effect.forkScoped({ startImmediately: true }))
        yield* Effect.promise(() => $`git checkout -q -b feature`.cwd(directory).quiet())

        yield* bus.publish(FileSystem.Event.Changed, { file: path.join(directory, "HEAD"), event: "change" })
        expect(yield* vcs.info()).toEqual({ provider: "git", branch: { current: "main", default: undefined } })

        yield* bus.publish(FileSystem.Event.Changed, { file: path.join(directory, ".git", "HEAD"), event: "change" })
        expect(yield* Fiber.join(updated)).toMatchObject({
          _tag: "Some",
          value: { location: { directory }, data: { branch: "feature" } },
        })
        expect(yield* vcs.info()).toEqual({ provider: "git", branch: { current: "feature", default: "main" } })
      }),
    ),
  )

  it.live("diffs the working copy against HEAD with patches", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "keep.txt"), "one\ntwo\n")
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(directory, "keep.txt"), "one\nthree\n")
          await fs.writeFile(path.join(directory, "spaced name.txt"), "hello\n")
        })
        const vcs = yield* Vcs.Service
        const diff = yield* vcs.diff("working")
        expect(diff.map((item) => ({ file: item.file, status: item.status }))).toEqual([
          { file: "keep.txt", status: "modified" },
          { file: "spaced name.txt", status: "added" },
        ])
        expect(diff[0].patch).toContain("-two")
        expect(diff[0].patch).toContain("+three")
        expect(diff[0].additions).toBe(1)
        expect(diff[0].deletions).toBe(1)
        expect(diff[1].patch).toContain("+hello")
        expect(diff[1].additions).toBe(1)
      }),
    ),
  )

  it.live("respects the repository's line-ending conversion", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        const body = Array.from({ length: 20 }, (_, index) => `line-${index}`).join("\r\n") + "\r\n"
        yield* Effect.promise(async () => {
          await fs.appendFile(path.join(directory, ".git", "config"), "[core]\n\tautocrlf = true\n")
          await fs.writeFile(path.join(directory, "file.txt"), body)
          await fs.writeFile(path.join(directory, "same.txt"), body)
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(directory, "file.txt"), body.replace("line-10", "changed"))
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.status()).toEqual([{ file: "file.txt", additions: 1, deletions: 1, status: "modified" }])
        const diff = yield* vcs.diff("working")
        expect(diff.map((item) => [item.file, item.additions, item.deletions])).toEqual([["file.txt", 1, 1]])
        expect(diff[0].patch).toContain("-line-10")
        expect(diff[0].patch).toContain("+changed")
      }),
    ),
  )

  it.live("respects the repository's symlink setting", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          // Git checks a symlink out as a plain file holding its target when the checkout cannot create symlinks.
          await fs.appendFile(path.join(directory, ".git", "config"), "[core]\n\tsymlinks = false\n")
          await fs.writeFile(path.join(directory, "link"), "target.txt")
          const hash = (await $`git hash-object -w link`.cwd(directory).text()).trim()
          await $`git update-index --add --cacheinfo 120000,${hash},link`.cwd(directory).quiet()
          await $`git commit -m initial`.cwd(directory).quiet()
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.status()).toEqual([])
        expect(yield* vcs.diff("working")).toEqual([])
      }),
    ),
  )

  it.live("recovers an exact file after a larger sibling exhausts the patch budget", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        const file = "nested/z-Swiftfile[1]"
        const options = { path: file, context: 3 }
        const lines = Math.ceil(10_000_000 / 80) + 1
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(directory, "nested"))
          await fs.writeFile(path.join(directory, "nested/a-large.txt"), "")
          await fs.writeFile(path.join(directory, file), "")
          await fs.writeFile(path.join(directory, "nested/z-Swiftfile1"), "")
          await commitAll(directory, "initial")
          await $`git checkout -b feature main`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "nested/a-large.txt"), `${"x".repeat(79)}\n`.repeat(lines))
          await fs.writeFile(path.join(directory, file), Array.from({ length: 17 }, (_, i) => `small-${i}\n`).join(""))
          await fs.writeFile(path.join(directory, "nested/z-Swiftfile1"), "decoy\n")
        })
        const vcs = yield* Vcs.Service
        const index = yield* Effect.promise(() => fs.readFile(path.join(directory, ".git/index")))
        const all = yield* vcs.diff("working", { context: 3 })
        expect(all).toHaveLength(3)
        expect(all.find((row) => row.file === file)).toMatchObject({ additions: 17, deletions: 0 })
        expect(all.find((row) => row.file === file)?.patch).not.toContain("@@")

        const selected = yield* vcs.diff("working", options)
        expect(selected.find((row) => row.file === file)?.patch).toContain("+small-16")
        expect(selected).toHaveLength(1)
        expect(selected[0]).toMatchObject({ file, additions: 17, deletions: 0 })
        const large = yield* vcs.diff("working", { ...options, path: "nested/a-large.txt" })
        expect(large).toHaveLength(1)
        expect(large[0]).toMatchObject({ additions: lines, deletions: 0 })
        expect(large[0].patch).not.toContain("@@")
        expect(Buffer.byteLength(large[0].patch)).toBeLessThan(10_000_000)
        expect(yield* vcs.diff("working", { ...options, path: "nested/missing.txt" })).toEqual([])
        expect(yield* Effect.promise(() => fs.readFile(path.join(directory, ".git/index")))).toEqual(index)

        yield* Effect.promise(() => commitAll(directory, "feature"))
        for (const mode of ["branch", "committed"] as const) {
          expect(yield* vcs.diff(mode, options)).toEqual(selected)
        }
      }),
    ),
  )

  it.live("selects repository-relative literal paths from a nested location across file states", () =>
    withGit(
      (directory) =>
        Effect.gen(function* () {
          const file = "nested/file[1].txt"
          const options = { path: file, context: 3 }
          yield* Effect.promise(async () => {
            await fs.writeFile(path.join(directory, file), "small\n")
            await fs.writeFile(path.join(directory, "nested/file1.txt"), "decoy\n")
            await fs.writeFile(path.join(directory, "outside.txt"), "outside\n")
          })
          const vcs = yield* Vcs.Service
          const unborn = yield* vcs.diff("working", options)
          expect(unborn).toHaveLength(1)
          expect(unborn[0]).toMatchObject({ file, additions: 1, deletions: 0 })
          expect(unborn[0].patch).toContain("+small")
          expect(yield* vcs.diff("branch", options)).toEqual(unborn)
          expect(yield* vcs.diff("committed", options)).toEqual([])
          expect(yield* vcs.diff("working", { ...options, path: "outside.txt" })).toMatchObject([
            { file: "outside.txt", additions: 1 },
          ])
          yield* Effect.promise(async () => {
            await commitAll(directory, "initial")
            await fs.rm(path.join(directory, file))
            await fs.writeFile(path.join(directory, "nested/new[1].txt"), "untracked\n")
            await fs.writeFile(path.join(directory, "nested/new1.txt"), "decoy\n")
          })
          const deleted = yield* vcs.diff("working", options)
          expect(deleted).toHaveLength(1)
          expect(deleted[0]).toMatchObject({ file, status: "deleted", additions: 0, deletions: 1 })
          expect(deleted[0].patch).toContain("-small")
          expect(yield* vcs.diff("working", { ...options, path: "nested/new[1].txt" })).toMatchObject([
            { file: "nested/new[1].txt", patch: expect.stringContaining("+untracked"), additions: 1 },
          ])
          expect(yield* vcs.diff("working", { ...options, path: "nested" })).toEqual([])
        }),
      { scope: "nested" },
    ),
  )

  it.live("respects the context option", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        const body = Array.from({ length: 20 }, (_, index) => `line-${index}`).join("\n") + "\n"
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), body)
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(directory, "file.txt"), body.replace("line-10", "changed"))
        })
        const vcs = yield* Vcs.Service
        const full = yield* vcs.diff("working")
        expect(full[0].patch).toContain("line-0")
        expect(full[0].patch).toContain("line-19")
        const tight = yield* vcs.diff("working", { context: 1 })
        expect(tight[0].patch).toContain("line-9")
        expect(tight[0].patch).not.toContain("line-0")
      }),
    ),
  )

  it.live("diffs before the first commit", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "new.txt"), "hello\n")
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.status()).toEqual([{ file: "new.txt", additions: 1, deletions: 0, status: "added" }])
        const diff = yield* vcs.diff("working")
        expect(diff).toHaveLength(1)
        expect(diff[0].patch).toContain("+hello")
        expect(yield* vcs.base()).toBeNull()
        expect(yield* vcs.diff("branch")).toEqual(diff)
        expect(yield* vcs.diff("committed")).toEqual([])
      }),
    ),
  )

  it.live("separates committed, combined, and staged/unstaged/untracked working changes", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git checkout -b feature main`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "file.txt"), "committed\n")
          await commitAll(directory, "feature")
          await fs.writeFile(path.join(directory, "staged.txt"), "staged\n")
          await $`git add staged.txt`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "file.txt"), "unstaged\n")
          await fs.writeFile(path.join(directory, "untracked.txt"), "untracked\n")
        })
        const vcs = yield* Vcs.Service
        const committed = yield* vcs.diff("committed")
        expect(committed.map((row) => row.file)).toEqual(["file.txt"])
        expect(committed[0].patch).toContain("-base\n+committed")
        expect(committed[0]).toMatchObject({ additions: 1, deletions: 1 })
        const combined = yield* vcs.diff("branch")
        expect(combined.map((row) => row.file)).toEqual(["file.txt", "staged.txt", "untracked.txt"])
        expect(combined[0].patch).toContain("-base\n+unstaged")
        const working = yield* vcs.diff("working")
        expect(working.map((row) => row.file)).toEqual(["file.txt", "staged.txt", "untracked.txt"])
        expect(working[0].patch).toContain("-committed\n+unstaged")
      }),
    ),
  )

  it.live("keeps a locally undone commit visible only in committed and working modes", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git checkout -b feature main`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "file.txt"), "committed\n")
          await commitAll(directory, "feature")
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.diff("branch")).toEqual([])
        expect((yield* vcs.diff("committed"))[0].patch).toContain("-base\n+committed")
        expect((yield* vcs.diff("working"))[0].patch).toContain("-committed\n+base")
      }),
    ),
  )

  it.live("shows local WIP on the default branch", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await fs.writeFile(path.join(directory, "file.txt"), "dirty\n")
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.base()).toEqual({ name: "main", ref: "refs/heads/main", source: "default" })
        expect(yield* vcs.diff("branch")).toEqual(yield* vcs.diff("working"))
        expect(yield* vcs.diff("committed")).toEqual([])
      }),
    ),
  )

  it.live("keeps unpushed default-branch commits in the resolved review", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git remote add origin ${directory}`.cwd(directory).quiet()
          await $`git update-ref refs/remotes/origin/main HEAD`.cwd(directory).quiet()
          await $`git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "file.txt"), "committed\n")
          await commitAll(directory, "unpushed")
          await fs.writeFile(path.join(directory, "file.txt"), "dirty\n")
        })
        const vcs = yield* Vcs.Service
        const base = yield* vcs.base()
        expect(base).toEqual({ name: "main", ref: "refs/remotes/origin/main", source: "default" })
        expect((yield* vcs.diff("committed", { base: base?.ref }))[0].patch).toContain("-base\n+committed")
        expect((yield* vcs.diff("branch", { base: base?.ref }))[0].patch).toContain("-base\n+dirty")
        expect((yield* vcs.diff("working"))[0].patch).toContain("-committed\n+dirty")
      }),
    ),
  )

  it.live("scopes committed diffs to nested paths and retains binary, rename, and deletion metadata", () =>
    withGit(
      (directory) =>
        Effect.gen(function* () {
          yield* Effect.promise(async () => {
            await fs.writeFile(path.join(directory, "outside.txt"), "base\n")
            await fs.writeFile(path.join(directory, "nested/old.txt"), "rename me\n")
            await fs.writeFile(path.join(directory, "nested/gone.txt"), "delete me\n")
            await fs.writeFile(path.join(directory, "nested/image.png"), Buffer.from([137, 80, 78, 71, 0, 1]))
            await commitAll(directory, "initial")
            await $`git checkout -b feature main`.cwd(directory).quiet()
            await fs.writeFile(path.join(directory, "outside.txt"), "changed\n")
            await fs.rename(path.join(directory, "nested/old.txt"), path.join(directory, "nested/new.txt"))
            await fs.rm(path.join(directory, "nested/gone.txt"))
            await fs.writeFile(path.join(directory, "nested/image.png"), Buffer.from([137, 80, 78, 71, 0, 2]))
            await commitAll(directory, "feature")
          })
          const vcs = yield* Vcs.Service
          const committed = yield* vcs.diff("committed")
          expect(committed.map((row) => ({ file: row.file, status: row.status }))).toEqual([
            { file: "nested/gone.txt", status: "deleted" },
            { file: "nested/image.png", status: "modified" },
            { file: "nested/new.txt", status: "added" },
            { file: "nested/old.txt", status: "deleted" },
          ])
          expect(committed[0].patch).toContain("-delete me")
          expect(committed[1]).toMatchObject({ additions: 0, deletions: 0 })
          expect(committed[1].patch).toContain("Binary files")
          expect(committed[2].patch).toContain("+rename me")
          yield* Effect.promise(async () => {
            await fs.rm(path.join(directory, "nested/image.png"))
            await fs.writeFile(path.join(directory, "nested/new.txt"), "dirty\n")
            await fs.writeFile(path.join(directory, "nested/gone.txt"), "untracked resurrection\n")
            await $`git add nested/new.txt`.cwd(directory).quiet()
          })
          expect(yield* vcs.diff("committed")).toEqual(committed)
        }),
      { scope: "nested" },
    ),
  )

  it.live("uses an explicit diff base without treating upstream or Git config as a parent", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git checkout -b release`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "release.txt"), "release\n")
          await commitAll(directory, "release")
          await $`git checkout -b feature`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "feature.txt"), "feature\n")
          await commitAll(directory, "feature")
          await $`git branch --set-upstream-to=release feature`.cwd(directory).quiet()
          await $`git config branch.feature.opencode-merge-base refs/heads/release`.cwd(directory).quiet()
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
        expect((yield* vcs.diff("committed", { base: "release" })).map((row) => row.file)).toEqual(["feature.txt"])
        expect((yield* vcs.diff("committed")).map((row) => row.file)).toEqual(["feature.txt", "release.txt"])
        expect((yield* vcs.diff("branch", { base: "release" })).map((row) => row.file)).toEqual(["feature.txt"])
        expect((yield* vcs.diff("branch")).map((row) => row.file)).toEqual(["feature.txt", "release.txt"])
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
      }),
    ),
  )

  it.live("reports missing explicit bases and missing default bases without calling them clean", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git branch -m feature`.cwd(directory).quiet()
        })
        const vcs = yield* Vcs.Service
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
        expect(yield* vcs.diff("committed").pipe(Effect.flip)).toMatchObject({ _tag: "Vcs.DiffError" })
        expect(yield* vcs.diff("branch").pipe(Effect.flip)).toMatchObject({
          _tag: "Vcs.DiffError",
          message: "No review base available",
        })
        expect(yield* vcs.diff("branch", { base: "missing" }).pipe(Effect.flip)).toMatchObject({
          _tag: "Vcs.DiffError",
        })
        expect(yield* vcs.diff("working", { base: "missing" })).toEqual([])
      }),
    ),
  )

  it.live("diffs explicit remote-only bases without borrowing another fork's branch", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git remote add origin https://github.com/team/project.git`.cwd(directory).quiet()
          await $`git remote add other https://github.com/other/project.git`.cwd(directory).quiet()
          await $`git update-ref refs/remotes/other/release HEAD`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "release.txt"), "release parent\n")
          await $`git checkout -b feature`.cwd(directory).quiet()
          await commitAll(directory, "release parent")
          await $`git update-ref refs/remotes/origin/release HEAD`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "feature.txt"), "feature\n")
          await commitAll(directory, "feature")
        })
        const vcs = yield* Vcs.Service
        expect((yield* vcs.diff("committed", { base: "refs/remotes/origin/release" })).map((row) => row.file)).toEqual([
          "feature.txt",
        ])
        expect((yield* vcs.diff("committed")).map((row) => row.file)).toEqual(["feature.txt", "release.txt"])
        expect((yield* vcs.diff("committed", { base: "refs/remotes/other/release" })).map((row) => row.file)).toEqual([
          "feature.txt",
          "release.txt",
        ])
        yield* Effect.promise(async () => {
          await $`git update-ref -d refs/remotes/origin/release`.cwd(directory).quiet()
        })
        expect(yield* vcs.diff("committed", { base: "refs/remotes/origin/release" }).pipe(Effect.flip)).toMatchObject({
          _tag: "Vcs.DiffError",
        })
        expect((yield* vcs.diff("committed", { base: "refs/remotes/other/release" })).map((row) => row.file)).toEqual([
          "feature.txt",
          "release.txt",
        ])
      }),
    ),
  )

  for (const scenario of [
    { name: "failed", base: () => Effect.fail(new Error("provider failed")) },
    {
      name: "invalid",
      base: () =>
        Effect.succeed({
          name: "release",
          ref: "refs/heads/release",
          source: "invalid" as const,
        }),
    },
  ]) {
    it.live(`reports ${scenario.name} base metadata as unavailable rather than absent`, () =>
      withTmp((directory) =>
        Effect.gen(function* () {
          const vcs = yield* Vcs.Service
          yield* vcs.transform((editor) => {
            // @ts-expect-error Invalid third-party wire metadata must be checked at runtime.
            editor.add(provider({ base: scenario.base }))
            editor.default.set("custom")
          })
          expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ _tag: "Vcs.DiffError" })
        }).pipe(provide(directory)),
      ),
    )
  }

  it.live("reports provider failures and validates optional base metadata", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        yield* vcs.transform((editor) => {
          editor.add(
            provider({
              base: () => Effect.succeed({ name: "release", ref: "refs/heads/release", source: "reflog" }),
              diff: () => Effect.fail(new Error("failed")),
            }),
          )
          editor.default.set("custom")
        })
        expect((yield* vcs.base())?.source).toBe("reflog")
        expect(yield* vcs.diff("committed").pipe(Effect.flip)).toMatchObject({ _tag: "Vcs.DiffError" })
      }).pipe(provide(directory)),
    ),
  )

  it.live("reviews every feature commit and local changes against inferred v2, not the unrelated default", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "base.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git remote add origin https://example.com/team/repo.git`.cwd(directory).quiet()
          await $`git update-ref refs/remotes/origin/dev HEAD`.cwd(directory).quiet()
          await $`git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/dev`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "v2.txt"), "v2 parent\n")
          await commitAll(directory, "v2")
          await $`git update-ref refs/remotes/origin/v2 HEAD`.cwd(directory).quiet()
          await $`git checkout -b feature origin/v2`.cwd(directory).quiet()
          await $`git config branch.feature.opencode-merge-base refs/remotes/origin/dev`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "feature.txt"), "feature\n")
          await commitAll(directory, "feature")
          await fs.writeFile(path.join(directory, "second.txt"), "second\n")
          await commitAll(directory, "second")
          await fs.writeFile(path.join(directory, "third.txt"), "third\n")
          await commitAll(directory, "third")
          await fs.writeFile(path.join(directory, "untracked.txt"), "local\n")
        })
        const vcs = yield* Vcs.Service
        const config = yield* Effect.promise(() => fs.readFile(path.join(directory, ".git/config"), "utf8"))
        const base = yield* vcs.base()
        expect(base).toEqual({ name: "v2", ref: "refs/remotes/origin/v2", source: "reflog" })
        expect((yield* vcs.diff("committed", { base: base?.ref })).map((row) => row.file)).toEqual([
          "feature.txt",
          "second.txt",
          "third.txt",
        ])
        expect((yield* vcs.diff("branch", { base: base?.ref })).map((row) => row.file)).toEqual([
          "feature.txt",
          "second.txt",
          "third.txt",
          "untracked.txt",
        ])
        expect((yield* vcs.diff("committed")).map((row) => row.file)).toEqual([
          "feature.txt",
          "second.txt",
          "third.txt",
          "v2.txt",
        ])
        expect(yield* Effect.promise(() => fs.readFile(path.join(directory, ".git/config"), "utf8"))).toBe(config)
        expect(
          yield* Effect.promise(() => Bun.file(path.join(directory, ".git/opencode-review.json")).exists()),
        ).toBeFalse()
        yield* Effect.promise(() => $`git config branch.feature.opencode-merge-base missing`.cwd(directory).quiet())
        expect(yield* vcs.base()).toEqual({ name: "v2", ref: "refs/remotes/origin/v2", source: "reflog" })
        yield* Effect.promise(() => $`git checkout -b uncertain HEAD`.cwd(directory).quiet())
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
      }),
    ),
  )

  it.live("ignores stale, deleted, renamed, and self-mirroring creation hints", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "base.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git branch parent`.cwd(directory).quiet()
          await $`git checkout -b feature parent`.cwd(directory).quiet()
        })
        const vcs = yield* Vcs.Service
        expect((yield* vcs.base())?.source).toBe("reflog")
        yield* Effect.promise(() => $`git branch -m renamed`.cwd(directory).quiet())
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
        yield* Effect.promise(async () => {
          await $`git checkout -b deleted parent`.cwd(directory).quiet()
          await $`git branch -D parent`.cwd(directory).quiet()
        })
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
        yield* Effect.promise(async () => {
          await $`git update-ref refs/remotes/origin/mirror HEAD`.cwd(directory).quiet()
          await $`git checkout -b mirror origin/mirror`.cwd(directory).quiet()
        })
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
        yield* Effect.promise(async () => {
          await $`git checkout -b stale main`.cwd(directory).quiet()
          await $`git checkout --orphan unrelated`.cwd(directory).quiet()
          await $`git commit -m unrelated`.cwd(directory).quiet()
          await $`git branch -f main HEAD`.cwd(directory).quiet()
          await $`git checkout stale`.cwd(directory).quiet()
        })
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
        yield* Effect.promise(async () => {
          await $`git checkout -b rebased unrelated`.cwd(directory).quiet()
          await $`git reset --soft stale`.cwd(directory).quiet()
        })
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
      }),
    ),
  )

  it.live("creates detached worktrees without review metadata and requires an explicit base without a named hint", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "base.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git remote add origin https://example.com/team/repo.git`.cwd(directory).quiet()
          await $`git update-ref refs/remotes/origin/dev HEAD`.cwd(directory).quiet()
          await $`git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/dev`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "v2.txt"), "v2\n")
          await commitAll(directory, "v2")
          await $`git update-ref refs/remotes/origin/v2 HEAD`.cwd(directory).quiet()
        })
        const git = yield* Git.Service
        const repository = yield* git.repo.discover(AbsolutePath.make(directory))
        if (!repository) throw new Error("Expected Git repository")
        const linked = yield* git.worktree.create({
          repository,
          directory: AbsolutePath.make(path.join(directory, "linked")),
          ref: "origin/v2",
        })
        expect(yield* git.history.branch(linked)).toBeUndefined()
        expect(
          yield* Effect.promise(() => Bun.file(path.join(linked.gitDirectory, "opencode-review.json")).exists()),
        ).toBeFalse()
        yield* Effect.gen(function* () {
          const vcs = yield* Vcs.Service
          const context = host()
          yield* VcsGitPlugin.Plugin.effect({
            ...context,
            vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
          })
          expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
          expect(yield* vcs.diff("committed", { base: "origin/v2" })).toEqual([])
          expect((yield* vcs.diff("committed", { base: "origin/dev" })).map((row) => row.file)).toEqual(["v2.txt"])
          yield* Effect.promise(() => $`git checkout -b child`.cwd(linked.worktree).quiet())
          expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
          yield* Effect.promise(() => $`git checkout -b named origin/v2`.cwd(linked.worktree).quiet())
          expect(yield* vcs.base()).toEqual({ name: "v2", ref: "refs/remotes/origin/v2", source: "reflog" })
        }).pipe(provide(linked.worktree, { git: true }))
        expect(
          yield* Effect.promise(() => Bun.file(path.join(linked.gitDirectory, "opencode-review.json")).exists()),
        ).toBeFalse()
        const fromHead = yield* git.worktree.create({
          repository,
          directory: AbsolutePath.make(path.join(directory, "from-head")),
        })
        expect(
          yield* Effect.promise(() => Bun.file(path.join(fromHead.gitDirectory, "opencode-review.json")).exists()),
        ).toBeFalse()
        const detached = yield* git.worktree.create({
          repository: fromHead,
          directory: AbsolutePath.make(path.join(directory, "detached-source")),
        })
        expect(
          yield* Effect.promise(() => Bun.file(path.join(detached.gitDirectory, "opencode-review.json")).exists()),
        ).toBeFalse()
      }),
    ),
  )

  it.live("rejects a branch creation anchor removed by rebase", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "base.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git checkout -b parent main`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "parent.txt"), "parent\n")
          await commitAll(directory, "parent")
          await $`git checkout -b feature parent`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "feature.txt"), "feature\n")
          await commitAll(directory, "feature")
        })
        const vcs = yield* Vcs.Service
        expect((yield* vcs.base())?.name).toBe("parent")
        yield* Effect.promise(() => $`git rebase --onto main parent feature`.cwd(directory).quiet())
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
      }),
    ),
  )

  it.live("does not infer beyond the bounded creation-reflog window", () =>
    withGit((directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(directory, "file.txt"), "base\n")
          await commitAll(directory, "initial")
          await $`git checkout -b feature main`.cwd(directory).quiet()
          await fs.writeFile(path.join(directory, "file.txt"), "feature\n")
          await commitAll(directory, "feature")
        })
        const vcs = yield* Vcs.Service
        expect((yield* vcs.base())?.source).toBe("reflog")
        yield* Effect.promise(async () => {
          const before = (await $`git rev-parse main`.cwd(directory).text()).trim()
          const after = (await $`git rev-parse HEAD`.cwd(directory).text()).trim()
          const updates = Array.from(
            { length: 260 },
            (_, index) => `start\nupdate refs/heads/feature ${index % 2 === 0 ? before : after}\nprepare\ncommit\n`,
          ).join("")
          await $`git update-ref -m test --stdin < ${Buffer.from(updates)}`.cwd(directory).quiet()
        })
        expect(yield* vcs.base().pipe(Effect.flip)).toMatchObject({ message: "Choose a review base" })
      }),
    ),
  )
})
