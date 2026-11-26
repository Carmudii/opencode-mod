export * as Vcs from "./vcs.js"

import path from "path"
import { Cause, Context, Effect, FiberSet, Layer, Schema, Semaphore, Stream } from "effect"
import { ChildProcess } from "effect/process"
import type { VcsDefinition, VcsEditor } from "@opencode/plugin/effect/vcs"
import { FileDiff } from "@opencode/schema/file-diff"
import { FileSystem } from "@opencode/schema/filesystem"
import { Base, BranchList, FileStatus, Info, Mode, Untracked } from "@opencode/schema/vcs"
import { VcsEvent } from "@opencode/schema/vcs-event"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { AbsolutePath } from "./schema.js"
import { Location } from "./location.js"
import { Project } from "./project.js"
import { Bus } from "./bus.js"
import { State } from "./state.js"
import { emptyPatch, MAX_TOTAL_PATCH_BYTES, PATCH_CONTEXT_LINES } from "./vcs/patch.js"
import { gitExecutable } from "./util/git-executable.js"

export { Base, BranchList, FileStatus, Info, Mode, Untracked }

export class DiffError extends Schema.TaggedError<DiffError>()("Vcs.DiffError", {
  message: Schema.String,
}) {}

export class InitializeError extends Schema.TaggedError<InitializeError>()("Vcs.InitializeError", {
  kind: Schema.Literals(["missing", "conflict", "unknown", "unsupported", "failed"]),
}) {}

export interface DiffOptions {
  readonly context?: number
  readonly base?: string
  readonly path?: string
  /** Repository-relative directory, without creating another Location. */
  readonly folder?: string
  readonly untracked?: Untracked
}

export interface BranchOptions {
  readonly search?: string
  readonly limit?: number
}

export interface Adapter {
  readonly info: () => Effect.Effect<Info>
  readonly base?: () => Effect.Effect<Base | null, DiffError>
  readonly branches: (options?: BranchOptions) => Effect.Effect<BranchList>
  readonly status: () => Effect.Effect<FileStatus[]>
  readonly diff: (mode: Mode, options?: DiffOptions) => Effect.Effect<FileDiff.Info[], DiffError>
}

export interface Interface extends Adapter, State.Transformable<VcsEditor> {
  readonly base: () => Effect.Effect<Base | null, DiffError>
  readonly initialize: (providerID: string) => Effect.Effect<void, InitializeError>
}

interface Data {
  readonly providers: Map<string, VcsDefinition>
  selection?: string
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Vcs") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const processes = yield* AppProcess.Service
    const location = yield* Location.Service
    const bus = yield* Bus.Service
    const root = yield* Effect.scope
    const fork = yield* FiberSet.makeRuntime<never, void, never>()
    const vcs = location.vcs
    const current: { info: Info } = { info: { branch: {} } }
    const refreshLock = Semaphore.makeUnsafe(1)
    const scope = {
      directory: location.directory,
      worktree: location.project.directory,
      canonical: location.project.canonical,
      ...(vcs ? { store: vcs.store } : {}),
    }
    const decodeInfo = Schema.decodeUnknownEffect(Schema.toType(Info))
    const decodeBase = Schema.decodeUnknownEffect(Schema.NullOr(Base))
    const decodeBranches = Schema.decodeUnknownEffect(BranchList)
    const decodeStatus = Schema.decodeUnknownEffect(Schema.Array(FileStatus))
    const decodeDiff = Schema.decodeUnknownEffect(Schema.Array(FileDiff.Info))
    const state: State.Interface<Data, VcsEditor> = State.create<Data, VcsEditor>({
      name: "vcs",
      initial: () => ({ providers: new Map() }),
      editor: (editor) => ({
        add: (provider) => editor.providers.set(provider.id, provider),
        default: {
          get: () => editor.selection,
          set: (selection) => (editor.selection = selection),
        },
      }),
      notify: () => State.reconcile(root, fork, () => refresh()),
    })
    const selected = () => {
      const value = state.get()
      const id = value.selection ?? vcs?.type
      return id ? value.providers.get(id) : undefined
    }
    const protect = <A>(provider: VcsDefinition, operation: string, effect: Effect.Effect<A, unknown>, fallback: A) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.failCause(cause).pipe(Effect.orDie)
            : Effect.logWarning("vcs provider failed", { provider: provider.id, operation, cause }).pipe(
                Effect.as(fallback),
              ),
        ),
      )
    const review = <A>(provider: VcsDefinition, operation: "base" | "diff", effect: Effect.Effect<A, unknown>) =>
      effect.pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterrupts(cause)) return Effect.failCause(cause).pipe(Effect.orDie)
          const error = Cause.squash(cause)
          return Effect.logWarning("vcs provider failed", { provider: provider.id, operation, cause }).pipe(
            Effect.andThen(
              Effect.fail(
                error instanceof DiffError
                  ? error
                  : new DiffError({
                      message:
                        operation === "base"
                          ? "VCS provider could not resolve a review base"
                          : "VCS provider could not produce a diff",
                    }),
              ),
            ),
          )
        }),
      )
    const refresh = Effect.fn("Vcs.refresh")(function* () {
      const changed = yield* Effect.gen(function* () {
        const provider = selected()
        const next: Info = provider
          ? {
              ...(yield* protect(provider, "info", provider.info(scope).pipe(Effect.flatMap(decodeInfo)), {
                branch: {},
              })),
              provider: provider.id,
            }
          : { branch: {} }
        const changed = current.info.branch.current !== next.branch.current
        current.info = next
        return changed
      }).pipe(Semaphore.withPermit(refreshLock))
      if (!changed) return
      // Legacy listeners can publish nested updates before streams and SSE receive
      // this event. Re-announce the latest branch if publication was overtaken.
      while (true) {
        const branch = current.info.branch.current
        yield* bus.publish(VcsEvent.BranchUpdated, { branch })
        if (branch === current.info.branch.current) return
      }
    })

    if (vcs) {
      const store = yield* fs.realPath(vcs.store).pipe(Effect.orElseSucceed(() => vcs.store))
      const isBranchMetadata =
        vcs.type === "git"
          ? (file: string) => path.basename(file) === "HEAD" && FSUtil.contains(store, file)
          : (file: string) => path.resolve(file) === path.join(store, "branch")
      yield* bus.subscribe(FileSystem.Event.Changed).pipe(
        Stream.filter((event) => isBranchMetadata(event.data.file)),
        Stream.runForEach((event) =>
          refresh().pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              (cause) => Effect.logWarning("vcs refresh failed", { file: event.data.file, cause }),
            ),
            Effect.withSpan("Vcs.refreshBranch", { attributes: { file: event.data.file } }),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
    }

    return Service.of({
      transform: state.transform,
      reload: state.reload,
      initialize: Effect.fn("Vcs.initialize")(function* (providerID: string) {
        if (!(yield* fs.isDir(location.project.directory))) return yield* new InitializeError({ kind: "missing" })
        if (yield* Project.root(fs, location.project.directory)) return yield* new InitializeError({ kind: "conflict" })
        const provider = state.get().providers.get(providerID)
        if (!provider) return yield* new InitializeError({ kind: "unknown" })
        if (!provider.init) return yield* new InitializeError({ kind: "unsupported" })
        yield* provider
          .init(scope)
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.failCause(cause).pipe(Effect.orDie)
                : Effect.logWarning("vcs initialization failed", { provider: providerID, cause }).pipe(
                    Effect.andThen(Effect.fail(new InitializeError({ kind: "failed" }))),
                  ),
            ),
          )
      }),
      info: Effect.fn("Vcs.info")(function* () {
        return current.info
      }),
      base: Effect.fn("Vcs.base")(function* () {
        const provider = selected()
        if (!provider?.base) return null
        return yield* review(provider, "base", provider.base(scope).pipe(Effect.flatMap(decodeBase)))
      }),
      branches: Effect.fn("Vcs.branches")(function* (options?: BranchOptions) {
        const provider = selected()
        if (provider)
          return yield* protect(
            provider,
            "branches",
            provider.branches({ ...scope, ...options }).pipe(Effect.flatMap(decodeBranches)),
            [],
          )
        return []
      }),
      status: Effect.fn("Vcs.status")(function* () {
        const provider = selected()
        if (provider)
          return yield* protect(
            provider,
            "status",
            provider.status(scope).pipe(
              Effect.flatMap(decodeStatus),
              Effect.map((rows) => Array.from(rows)),
            ),
            [],
          )
        return []
      }),
      diff: Effect.fn("Vcs.diff")(function* (mode: Mode, options?: DiffOptions) {
        const provider = selected()
        if (!provider) {
          if (vcs || state.get().selection)
            return yield* new DiffError({ message: "VCS provider is not ready. Try again." })
          return []
        }
        const directory = options?.folder === undefined ? scope.directory : path.resolve(scope.worktree, options.folder)
        if (options?.folder !== undefined) {
          if (
            options.path !== undefined ||
            path.isAbsolute(options.folder) ||
            !FSUtil.contains(scope.worktree, directory)
          )
            return yield* new DiffError({ message: "Invalid review folder" })
          const resolved = yield* fs
            .realPath(directory)
            .pipe(Effect.mapError(() => new DiffError({ message: "Review folder is unavailable" })))
          const worktree = yield* fs
            .realPath(scope.worktree)
            .pipe(Effect.mapError(() => new DiffError({ message: "Review worktree is unavailable" })))
          if (!FSUtil.contains(worktree, resolved) || !(yield* fs.isDir(resolved)))
            return yield* new DiffError({ message: "Invalid review folder" })
          if (vcs) {
            const repository = yield* Project.root(fs, AbsolutePath.make(resolved), [`.${vcs.type}`])
            if (
              repository !== worktree &&
              (vcs.type !== "git" || !(yield* isSubmoduleFolder(fs, processes, worktree, repository)))
            )
              return yield* new DiffError({ message: "Review folder belongs to another repository" })
          }
        }
        const rows = yield* review(
          provider,
          "diff",
          provider
            .diff({
              ...scope,
              directory,
              mode,
              ...(options?.base !== undefined ? { base: options.base } : {}),
              ...(options?.path !== undefined ? { path: options.path } : {}),
              ...(options?.untracked !== undefined ? { untracked: options.untracked } : {}),
              context: options?.context ?? PATCH_CONTEXT_LINES,
              maxOutputBytes: MAX_TOTAL_PATCH_BYTES,
            })
            .pipe(Effect.flatMap(decodeDiff)),
        )
        let total = 0
        return rows
          .filter((row) => options?.path === undefined || row.file === options.path)
          .map((row) => {
            const bytes = Buffer.byteLength(row.patch)
            if (total + bytes > MAX_TOTAL_PATCH_BYTES) return { ...row, patch: emptyPatch(row.file) }
            total += bytes
            return row
          })
      }),
    })
  }),
)

/** Every crossed repository boundary must be an initialized gitlink in its enclosing repository. */
const isSubmoduleFolder = Effect.fn("Vcs.isSubmoduleFolder")(
  function* (fs: FSUtil.Interface, processes: AppProcess.Interface, worktree: string, repository?: string) {
    if (!repository) return false
    const run = (cwd: string, args: string[]) =>
      processes.run(
        ChildProcess.make(
          gitExecutable(),
          ["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args],
          { cwd, stdin: "ignore" },
        ),
        { maxOutputBytes: 64 * 1024 },
      )
    for (let current = repository; current !== worktree; ) {
      if (!FSUtil.contains(worktree, current)) return false
      const parent = yield* Project.root(fs, AbsolutePath.make(path.dirname(current)), [".git"])
      if (!parent || !FSUtil.contains(worktree, parent)) return false
      const root = yield* run(current, ["rev-parse", "--show-toplevel"])
      if (root.exitCode !== 0 || root.stdoutTruncated) return false
      if ((yield* fs.realPath(root.stdout.toString("utf8").trim())) !== current) return false
      const file = path.relative(parent, current).split(path.sep).join("/")
      const index = yield* run(parent, ["ls-files", "--stage", "-z", "--", file])
      if (index.exitCode !== 0 || index.stdoutTruncated) return false
      if (!hasGitlink(index.stdout.toString("utf8"), file)) {
        // A staged removal still has a reviewable gitlink in HEAD.
        const head = yield* run(parent, ["ls-tree", "-z", "HEAD", "--", file])
        if (head.exitCode !== 0 || head.stdoutTruncated || !hasGitlink(head.stdout.toString("utf8"), file)) return false
      }
      current = parent
    }
    return true
  },
  Effect.orElseSucceed(() => false),
)

const hasGitlink = (text: string, file: string) =>
  text.split("\0").some((entry) => {
    const tab = entry.indexOf("\t")
    return /^160000 (?:[a-f0-9]+ 0|commit [a-f0-9]+)$/.test(entry.slice(0, tab)) && entry.slice(tab + 1) === file
  })

export const node = makeLocationNode({
  service: Service,
  layer: layer,
  deps: [FSUtil.node, AppProcess.node, Location.node, Bus.node],
})
