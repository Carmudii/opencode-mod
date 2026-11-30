export * as LocationWatcher from "./location-watcher.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Cause, Context, Deferred, Effect, Equal, Exit, Layer, Queue, Scope, Semaphore, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { FileSystem } from "@opencode/schema/filesystem"
import { AppProcess } from "@opencode/util/process"
import path from "path"
import { Bus } from "../bus.js"
import { FSUtil } from "@opencode/util/fs-util"
import { Git } from "../git.js"
import { Location } from "../location.js"
import { Plugin } from "../plugin.js"
import { gitExecutable } from "../util/git-executable.js"
import { LocationWatcherPolicy } from "./location-watcher-policy.js"
import { Protected } from "./protected.js"
import { Watcher } from "./watcher.js"

export interface Interface {
  /** Start observing external edits on demand without holding a diff behind a slow native subscription. */
  readonly watchWorktree: Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/LocationWatcher") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const watcher = yield* Watcher.Service
    const bus = yield* Bus.Service
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const policy = yield* LocationWatcherPolicy.Service
    const processes = yield* AppProcess.Service
    const lifetime = yield* Effect.scope
    const publish = (update: { type: "create" | "update" | "delete"; path: string }) =>
      bus.publish(FileSystem.Event.Changed, {
        file: update.path,
        event: update.type === "create" ? "add" : update.type === "update" ? "change" : "unlink",
      })
    const target = yield* Effect.cached(
      Effect.gen(function* () {
        if (location.vcs?.type === "git") {
          const resolved = (yield* git.repo.discover(location.directory))?.gitDirectory
          const vcs = resolved ? yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)) : undefined
          if (vcs) return { path: path.join(vcs, "HEAD"), aliases: [".git", vcs, ...(resolved ? [resolved] : [])] }
        }
        if (location.vcs?.type === "hg") {
          const store = location.vcs.store
          const vcs = yield* fs.realPath(store).pipe(Effect.orElseSucceed(() => store))
          return { path: path.join(vcs, "branch"), aliases: [".hg", vcs] }
        }
      }).pipe(
        Effect.withSpan("LocationWatcher.target", { attributes: { directory: location.directory } }),
        Effect.catchCause((cause) =>
          Effect.logError("failed to resolve location watcher target", { cause }).pipe(Effect.as(undefined)),
        ),
      ),
    )
    const lock = Semaphore.makeUnsafe(1)
    let stopped = false
    let active: { path: string; scope: Scope.Closeable } | undefined
    const reconcile = () =>
      lock.withPermit(
        Effect.gen(function* () {
          if (stopped) return
          const resolved = yield* target
          const ignore = policy.current()
          const next = resolved && !resolved.aliases.some((alias) => ignore.includes(alias)) ? resolved.path : undefined
          if (active?.path === next) return
          if (active) yield* Scope.close(active.scope, Exit.void)
          active = undefined
          if (!next) return
          const scope = yield* Scope.make()
          active = { path: next, scope }
          yield* Effect.gen(function* () {
            const updates = yield* watcher.subscribe({ path: next, type: "file" })
            yield* Stream.runForEach(updates, publish)
          }).pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              (cause) => Effect.logError("location watcher subscription failed", { path: next, cause }),
            ),
            Effect.forkIn(scope, { startImmediately: true }),
          )
        }).pipe(Effect.withSpan("LocationWatcher.reconcile", { attributes: { directory: location.directory } })),
      )
    yield* Effect.addFinalizer(() =>
      lock.withPermit(
        Effect.gen(function* () {
          stopped = true
          if (active) yield* Scope.close(active.scope, Exit.void)
          active = undefined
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
    const startWorktree = yield* Effect.cached(
      Effect.gen(function* () {
        const vcs = location.vcs
        if (vcs?.type !== "git" && vcs?.type !== "hg") return Effect.void
        const directory = location.directory
        const ready = yield* Deferred.make<void>()
        const release = Deferred.succeed(ready, undefined)
        const attached = Effect.gen(function* () {
          // If a read already proceeded, it may have missed edits before this subscription became active.
          if (!(yield* release)) yield* publish({ path: directory, type: "update" })
        })
        const publishBatch = Effect.fnUntraced(function* (batch: readonly Watcher.Update[]) {
          const files = new Map(
            batch
              .filter((update) => update.path !== directory && FSUtil.contains(directory, update.path))
              .map((update) => [path.relative(directory, update.path).split(path.sep).join("/"), update]),
          )
          if (!files.size) return
          // Git's index decides whether a tracked file under an ignore rule still counts.
          const ignored = yield* processes
            .run(
              vcs.type === "git"
                ? ChildProcess.make(
                    gitExecutable(),
                    ["--no-optional-locks", "-c", "core.fsmonitor=false", "check-ignore", "--stdin", "-z"],
                    { cwd: directory, stdin: "pipe" },
                  )
                : ChildProcess.make(
                    "hg",
                    ["status", "-in0", "--", ...Array.from(files.keys(), (file) => "relpath:" + file)],
                    { cwd: directory, stdin: "ignore", env: { HGPLAIN: "1" }, extendEnv: true },
                  ),
              { ...(vcs.type === "git" ? { stdin: [...files.keys()].join("\0") + "\0" } : {}), timeout: "5 seconds" },
            )
            .pipe(
              Effect.map(
                (result) =>
                  new Set(result.exitCode === 0 && !result.stdoutTruncated ? result.stdout.toString().split("\0") : []),
              ),
              Effect.orElseSucceed(() => new Set<string>()),
            )
          for (const [file, update] of files) {
            if (!ignored.has(file)) yield* publish(update)
          }
        })
        // The location owns one native watch across diff reads. Reloading ignore settings replaces its subscription.
        yield* Stream.callback<readonly string[]>((queue) =>
          Effect.gen(function* () {
            const update = (ignore: readonly string[]) => Queue.offer(queue, ignore).pipe(Effect.asVoid)
            yield* policy.observe(update)
            yield* update(policy.current())
          }),
        ).pipe(
          Stream.changesWith((previous, next) => Equal.equals(previous, next)),
          Stream.switchMap((ignore) =>
            Stream.unwrap(
              watcher.subscribe(
                {
                  path: directory,
                  type: "directory",
                  background: true,
                  ignore: [
                    ...FSUtil.ignoreGlobs,
                    ".hg",
                    "**/.hg/**",
                    ...(Protected.isHome(directory) ? Protected.names() : []),
                    ...ignore,
                  ],
                },
                attached,
              ),
            ).pipe(Stream.groupedWithin(256, "50 millis"), Stream.tap(publishBatch), Stream.ensuring(release)),
          ),
          Stream.runDrain,
          Effect.ensuring(release),
          Effect.forkIn(lifetime, { startImmediately: true }),
        )
        // Share one brief wait across list reads. A slow acquisition stays owned by the location.
        return yield* Effect.cached(
          Deferred.await(ready).pipe(
            Effect.timeoutOrElse({ duration: "75 millis", orElse: () => release }),
            Effect.asVoid,
          ),
        )
      }).pipe(Effect.uninterruptible),
    )
    return Service.of({ watchWorktree: Effect.flatten(startWorktree) })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Watcher.node,
    FSUtil.node,
    AppProcess.node,
    Location.node,
    Git.node,
    Bus.node,
    Plugin.node,
    LocationWatcherPolicy.node,
  ],
})
