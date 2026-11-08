export * as Temporary from "./temporary"

import fs from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { Credential } from "@opencode/core/credential"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Temporary } from "@opencode/schema/temporary"
import { ServiceUnavailableError } from "@opencode/protocol/errors"
import { TemporaryNotFoundError } from "@opencode/protocol/groups/temporary"
import { hasPtyConnectTicketURL } from "@opencode/protocol/groups/pty"
import { hasPersistentPtyConnectTicketURL } from "@opencode/protocol/groups/persistent-pty"
import { Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Schedule, Scope, Stream } from "effect"
import { HttpBody, HttpRouter, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ServerAuth } from "./auth"
import { Authorization, authorizedRequest, unauthorizedResponse } from "./middleware/authorization"

type Application = ReturnType<HttpRouter.HttpRouter["asHttpEffect"]>
export type ChildFactory = (
  overrides: LayerNode.Replacements,
) => Effect.Effect<Application, ServiceUnavailableError, Scope.Scope>

export interface Interface {
  readonly create: Effect.Effect<Temporary.Lease, ServiceUnavailableError>
  readonly heartbeat: (id: string) => Effect.Effect<Temporary.Lease, TemporaryNotFoundError>
  readonly close: (id: string) => Effect.Effect<void>
  readonly forward: (
    id: string,
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, Scope.Scope>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Temporary") {}

const heartbeatIntervalMs = 30_000
const idleTimeoutMs = 30 * 60_000
const missing = (id: string) => new TemporaryNotFoundError({ id, message: "Temporary backend is closed or expired" })
const unavailable = () =>
  new ServiceUnavailableError({ service: "temporary", message: "Temporary backends are unavailable in this context" })

export const disabled = Layer.succeed(Service, {
  create: Effect.fail(unavailable()),
  heartbeat: (id) => Effect.fail(missing(id)),
  close: () => Effect.void,
  forward: (id) => Effect.succeed(HttpServerResponse.jsonUnsafe(missing(id), { status: 404 })),
})

export function layer(factory: ChildFactory) {
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const global = yield* Global.Service
      const credentials = yield* Credential.Service
      const owner = yield* Scope.Scope
      const clock = yield* Clock.Clock
      const construction = yield* Effect.context<never>()
      const leases = new Map<
        string,
        {
          info: Temporary.Lease
          scope: Scope.Closeable
          application: Application
          closed: Deferred.Deferred<void>
        }
      >()

      const close = Effect.fn("Temporary.close")(function* (id: string) {
        const lease = leases.get(id)
        if (!lease) return
        // Revoke admission before cancelling in-flight requests and disposing the child graph.
        leases.delete(id)
        yield* Scope.close(lease.scope, Exit.void)
      })
      const get = Effect.fn("Temporary.get")(function* (id: string) {
        const lease = leases.get(id)
        if (!lease) return yield* missing(id)
        if (lease.info.expiresAt > (yield* clock.currentTimeMillis)) return lease
        yield* close(id)
        return yield* missing(id)
      })
      yield* Effect.addFinalizer(() => Effect.forEach([...leases.keys()], close, { discard: true }))
      yield* Effect.gen(function* () {
        const now = yield* clock.currentTimeMillis
        yield* Effect.forEach(
          [...leases.values()].filter((lease) => lease.info.expiresAt <= now),
          (lease) => close(lease.info.id),
          { discard: true },
        )
      }).pipe(Effect.repeat(Schedule.spaced(heartbeatIntervalMs)), Effect.forkScoped)

      return Service.of({
        create: Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const scope = yield* Scope.fork(owner, "sequential")
            const application = yield* restore(
              Effect.gen(function* () {
                const root = yield* Effect.acquireRelease(
                  Effect.tryPromise({ try: () => fs.mkdtemp(path.join(global.tmp, "temporary-")), catch: unavailable }),
                  (root) => Effect.promise(() => fs.rm(root, { recursive: true, force: true })),
                )
                yield* Effect.tryPromise({ try: () => fs.chmod(root, 0o700), catch: unavailable })
                return yield* factory([
                  Global.node.replace(
                    Global.layerWith({
                      ...global,
                      data: path.join(root, "data"),
                      state: path.join(root, "state"),
                      tmp: path.join(root, "tmp"),
                      cache: path.join(root, "cache"),
                      bin: path.join(root, "bin"),
                      log: path.join(root, "log"),
                      repos: path.join(root, "repos"),
                    }),
                  ),
                  Credential.node.replace(Layer.succeed(Credential.Service, borrowedCredentials(credentials))),
                ])
              }).pipe(
                // HttpApi handlers capture construction context. Never capture the create request's body/route.
                Effect.updateContext<never, Scope.Scope>(() =>
                  construction.pipe(
                    Context.add(Scope.Scope, scope),
                    // Host loggers can write to normal data storage; child diagnostics must not leak history there.
                    Context.add(Logger.CurrentLoggers, new Set()),
                  ),
                ),
              ),
            ).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)))
            const id = randomUUID()
            const info: Temporary.Lease = {
              id,
              basePath: `/temporary/${id}`,
              expiresAt: (yield* clock.currentTimeMillis) + idleTimeoutMs,
              heartbeatIntervalMs,
              idleTimeoutMs,
              capabilities: { history: "memory", artifacts: "temporary-disk", providerPrivacy: false },
            }
            const closed = yield* Deferred.make<void>()
            yield* Scope.addFinalizer(scope, Deferred.succeed(closed, undefined).pipe(Effect.asVoid))
            leases.set(id, { info, scope, application, closed })
            return info
          }),
        ),
        heartbeat: Effect.fn("Temporary.heartbeat")(function* (id) {
          const lease = yield* get(id)
          lease.info = { ...lease.info, expiresAt: (yield* clock.currentTimeMillis) + idleTimeoutMs }
          return lease.info
        }),
        close,
        forward: (id, request) =>
          Effect.gen(function* () {
            const lease = yield* get(id)
            const fiber = yield* lease.application.pipe(
              Effect.provideService(HttpServerRequest.HttpServerRequest, request),
              Effect.provideService(Logger.CurrentLoggers, new Set()),
              Effect.catchCause((cause) =>
                HttpServerError.causeResponse(cause).pipe(Effect.map(([response]) => response)),
              ),
              Effect.forkIn(lease.scope, { startImmediately: true }),
            )
            const response = yield* Fiber.join(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)))
            if (response.body._tag !== "Stream") return response
            return HttpServerResponse.setBody(
              response,
              HttpBody.stream(
                response.body.stream.pipe(
                  Stream.interruptWhen(Deferred.await(lease.closed)),
                  Stream.provideService(Logger.CurrentLoggers, new Set()),
                ),
                response.body.contentType,
                response.body.contentLength,
              ),
            )
          }).pipe(
            Effect.catchTag("TemporaryNotFoundError", (error) =>
              Effect.succeed(HttpServerResponse.jsonUnsafe(error, { status: 404 })),
            ),
          ),
      })
    }),
  )
}

function childURL(url: URL) {
  const match = /^\/temporary\/([^/]+)(\/api(?:\/.*)?)$/.exec(url.pathname)
  return match ? { id: match[1], url: new URL(`${match[2]}${url.search}`, url.origin) } : undefined
}

// The process dispatcher may delegate these requests without a password; the child consumes its own one-use ticket.
export function hasPtyConnectTicketURLInLease(url: URL) {
  const child = childURL(url)
  return !!child && (hasPtyConnectTicketURL(child.url) || hasPersistentPtyConnectTicketURL(child.url))
}

// Enforce policy after route selection, at the child HttpApi handler boundary. Group identity is unaffected by
// case folding, percent decoding, repeated slashes or alternate experimental endpoint paths.
export const authorizationLayer = Layer.succeed(
  Authorization,
  Authorization.of((effect, { group, endpoint }) =>
    endpoint.method !== "GET" &&
    endpoint.method !== "HEAD" &&
    ["server.config", "server.credential", "server.integration", "server.plugin"].includes(group.identifier)
      ? Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { _tag: "ForbiddenError", message: "Account and configuration changes are unavailable in temporary mode" },
            { status: 403 },
          ),
        )
      : effect,
  ),
)

export const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const temporary = yield* Service
    const auth = yield* ServerAuth.Config
    yield* router.add("*", "/temporary/*", (request) =>
      Effect.gen(function* () {
        const url = new URL(request.url, "http://localhost")
        if (
          ServerAuth.required(auth) &&
          !(request.method === "GET" && hasPtyConnectTicketURLInLease(url)) &&
          !(yield* authorizedRequest(request, auth))
        )
          return unauthorizedResponse(request)
        const child = childURL(url)
        if (!child) return HttpServerResponse.empty({ status: 404 })
        return yield* temporary.forward(child.id, request.modify({ url: `${child.url.pathname}${child.url.search}` }))
      }),
    )
  }),
)

function borrowedCredentials(parent: Credential.Interface): Credential.Interface {
  // OAuth refresh has no shared owner yet, and plugins can refresh directly. Omit its secret material on every
  // read, including accounts added after admission, while preserving key and externally managed connections.
  const readable = (entries: Credential.Info[]) => entries.filter((entry) => entry.value.type !== "oauth")
  return {
    all: () => parent.all().pipe(Effect.map(readable)),
    list: (id) => parent.list(id).pipe(Effect.map(readable)),
    get: (id) => parent.get(id).pipe(Effect.map((entry) => (entry?.value.type === "oauth" ? undefined : entry))),
    // A parent's in-flight refresh returns OAuth material, so child locks must not join it.
    lock: () => Effect.succeed(undefined),
    update: () => Effect.die(unavailable()),
    create: () => Effect.die(unavailable()),
    activate: () => Effect.die(unavailable()),
    remove: () => Effect.die(unavailable()),
  }
}
