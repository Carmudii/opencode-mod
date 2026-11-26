export * as LocationWatcher from "./location-watcher.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Cause, Context, Effect, Exit, Layer, Scope, Semaphore, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { FileSystem } from "@opencode/schema/filesystem"
import { AppProcess } from "@opencode/util/process"
import path from "path"
import { Bus } from "../bus.js"
import { FSUtil } from "@opencode/util/fs-util"
import { Git } from "../git.js"
import { Location } from "../location.js"
import { Plugin } from "../plugin.js"
import { LocationWatcherPolicy } from "./location-watcher-policy.js"
import { Watcher } from "./watcher.js"
import { gitExecutable } from "../util/git-executable.js"

export interface Interface {}

export class Service extends Context.Service<Service, Interface>()("@opencode/LocationWatcher") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const watcher = yield* Watcher.Service
    const bus = yield* Bus.Service
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const processes = yield* AppProcess.Service
    const lifetime = yield* Effect.scope
    const policy = yield* LocationWatcherPolicy.Service
    const publish = (update: { type: "create" | "update" | "delete"; path: string }) =>
      bus.publish(FileSystem.Event.Changed, {
        file: update.path,
        event: update.type === "create" ? "add" : update.type === "update" ? "change" : "unlink",
      })
    const target = yield* Effect.cached(
      Effect.gen(function* () {
        if (location.vcs?.type === "git") {
          const repository = yield* git.repo.discover(location.directory)
          const resolved = repository?.gitDirectory
          const vcs = resolved ? yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)) : undefined
          if (vcs && repository)
            return {
              type: "git" as const,
              root: repository.worktree,
              path: path.join(vcs, "HEAD"),
              aliases: [".git", vcs, ...(resolved ? [resolved] : [])],
            }
        }
        if (location.vcs?.type === "hg") {
          const store = location.vcs.store
          const vcs = yield* fs.realPath(store).pipe(Effect.orElseSucceed(() => store))
          return {
            type: "hg" as const,
            root: location.project.directory,
            path: path.join(vcs, "branch"),
            aliases: [".hg", vcs],
          }
        }
      }).pipe(
        Effect.withSpan("LocationWatcher.target", { attributes: { directory: location.directory } }),
        Effect.catchCause((cause) =>
          Effect.logError("failed to resolve location watcher target", { cause }).pipe(Effect.as(undefined)),
        ),
      ),
    )
    // Let the VCS interpret nested ignore files, negations and tracked paths. Check whole event bursts together.
    const ignored = Effect.fn("LocationWatcher.ignored")(
      function* (repository: { type: "git" | "hg"; root: string }, files?: readonly string[]) {
        const args =
          repository.type === "git"
            ? [
                "--no-optional-locks",
                "-c",
                "core.fsmonitor=false",
                ...(files
                  ? ["check-ignore", "--stdin", "-z"]
                  : [
                      "ls-files",
                      "--others",
                      "--ignored",
                      "--exclude-standard",
                      "--directory",
                      "--no-empty-directory",
                      "-z",
                    ]),
              ]
            : ["status", "--ignored", "--no-status", "--print0", ...(files?.map((file) => `path:${file}`) ?? [])]
        const result = yield* processes.run(
          ChildProcess.make(repository.type === "git" ? gitExecutable() : "hg", args, {
            cwd: repository.root,
            env: { HGPLAIN: "1" },
            extendEnv: true,
            stdin: files && repository.type === "git" ? "pipe" : "ignore",
          }),
          { ...(files && repository.type === "git" ? { stdin: files.join("\0") + "\0" } : {}), timeout: "5 seconds" },
        )
        yield* AppProcess.requireExitIn(repository.type === "git" && files ? [0, 1] : [0])(result)
        if (result.stdoutTruncated) return []
        return result.stdout.toString("utf8").split("\0").filter(Boolean)
      },
      Effect.catch((cause) => Effect.logWarning("failed to read workspace ignores", { cause }).pipe(Effect.as([]))),
    )
    const lock = Semaphore.makeUnsafe(1)
    let stopped = false
    const active = new Map<string, Scope.Closeable>()
    const reconcile = (): Effect.Effect<void> =>
      lock.withPermit(
        Effect.gen(function* () {
          if (stopped) return
          const resolved = yield* target
          if (!resolved) return
          // Exclude existing ignored output trees from native recursion as well as suppressing their events.
          const excluded = (yield* ignored(resolved)).filter(
            (file) => file.endsWith("/") && !/[*?\[\]{}()!]/.test(file),
          )
          const ignore = [
            ...new Set([...FSUtil.ignoreGlobs, ".hg", ...resolved.aliases, ...policy.current(), ...excluded]),
          ].toSorted()
          // Force-adding a file can invalidate an ignored-directory exclusion without editing an ignore file.
          const index =
            resolved.type === "git" && excluded.length ? path.join(path.dirname(resolved.path), "index") : undefined
          const plans: Watcher.WatchInput[] = [
            { path: resolved.root, type: "directory", ignore },
            ...(resolved.aliases.some((alias) => policy.current().includes(alias))
              ? []
              : [
                  { path: resolved.path, type: "file" as const },
                  ...(index ? [{ path: index, type: "file" as const }] : []),
                ]),
          ]
          const next = new Map(plans.map((plan) => [JSON.stringify(plan), plan]))
          for (const [key, scope] of active) {
            if (next.has(key)) continue
            active.delete(key)
            yield* Scope.close(scope, Exit.void)
          }
          for (const [key, plan] of next) {
            if (active.has(key)) continue
            const scope = yield* Scope.make()
            active.set(key, scope)
            yield* Effect.gen(function* () {
              const updates = yield* watcher.subscribe(plan)
              if (plan.type !== "directory")
                return yield* Stream.runForEach(updates, (update) =>
                  publish(update).pipe(
                    Effect.andThen(plan.path === index ? reconcile().pipe(Effect.forkIn(lifetime)) : Effect.void),
                  ),
                )
              yield* updates.pipe(
                Stream.groupedWithin(256, "100 millis"),
                Stream.runForEach((updates) =>
                  Effect.gen(function* () {
                    const files = new Map(
                      updates
                        .filter(
                          (update) => update.path !== resolved.root && FSUtil.contains(resolved.root, update.path),
                        )
                        .map((update) => [path.relative(resolved.root, update.path).split(path.sep).join("/"), update]),
                    )
                    if (!files.size) return
                    const skipped = new Set(yield* ignored(resolved, [...files.keys()]))
                    yield* Effect.forEach(
                      [...files].filter(([file]) => !skipped.has(file)),
                      ([, update]) => publish(update),
                      { discard: true },
                    )
                    if ([...files.keys()].some((file) => path.basename(file) === ".gitignore" || file === ".hgignore"))
                      yield* reconcile().pipe(Effect.forkIn(lifetime))
                  }),
                ),
              )
            }).pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterrupts(cause),
                (cause) => Effect.logError("location watcher subscription failed", { path: plan.path, cause }),
              ),
              Effect.forkIn(scope, { startImmediately: true }),
            )
          }
        }).pipe(Effect.withSpan("LocationWatcher.reconcile", { attributes: { directory: location.directory } })),
      )
    yield* Effect.addFinalizer(() =>
      lock.withPermit(
        Effect.gen(function* () {
          stopped = true
          yield* Effect.forEach(active.values(), (scope) => Scope.close(scope, Exit.void), { discard: true })
          active.clear()
        }),
      ),
    )
    yield* policy.observe(reconcile)
    yield* Effect.gen(function* () {
      yield* Plugin.awaitActivation
      yield* reconcile()
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) => Effect.logError("failed to start location watcher", { cause }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    return Service.of({})
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Watcher.node,
    FSUtil.node,
    Location.node,
    Git.node,
    AppProcess.node,
    Bus.node,
    Plugin.node,
    LocationWatcherPolicy.node,
  ],
})
