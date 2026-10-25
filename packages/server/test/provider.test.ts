import { expect } from "bun:test"
import { Plugin } from "@opencode/core/plugin"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Context, Deferred, Effect, Fiber, Layer, Option } from "effect"
import { HttpEffect, HttpRouter, HttpServer, HttpServerRequest } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createRoutes } from "../src/routes"

for (const endpoint of [
  { route: "/api/provider", data: expect.arrayContaining([expect.objectContaining({ id: "custom" })]) },
  { route: "/api/provider/custom", data: expect.objectContaining({ id: "custom" }) },
  { route: "/api/agent", data: expect.arrayContaining([expect.objectContaining({ id: "custom-agent" })]) },
  { route: "/api/agent/custom-agent", data: expect.objectContaining({ id: "custom-agent" }) },
])
  it.live(`${endpoint.route} waits for plugin activation before reading its catalog`, () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("opencode-provider-endpoints-")
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const waiting = yield* Deferred.make<void>()
      const context = yield* Layer.build(
        createRoutes(
          {
            password: "secret",
            database: { path: ":memory:" },
            models: { fetch: false },
            fs: { filewatcher: false },
            config: {
              directory: tmp.path,
              project: false,
              content: JSON.stringify({
                providers: {
                  custom: {
                    name: "Configured Custom Provider",
                    package: "@opencode/ai/providers/openai-compatible",
                    settings: { apiKey: "secret" },
                    models: { chat: {} },
                  },
                },
              }),
            },
          },
          () => [],
          [
            Plugin.node.replace(
              Plugin.node.mapLayer((layer) =>
                Layer.flatMap(layer, (context) => {
                  const plugins = Context.get(context, Plugin.Service)
                  return Layer.succeed(Plugin.Service, {
                    ...plugins,
                    awaitActivation: Effect.gen(function* () {
                      const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest)
                      if (
                        Option.isSome(request) &&
                        new URL(request.value.url, "http://opencode.local").pathname === endpoint.route
                      )
                        yield* Deferred.succeed(waiting, undefined)
                      yield* plugins.awaitActivation
                    }),
                  })
                }),
              ),
            ),
          ],
        ).pipe(Layer.provide(HttpServer.layerServices)),
      )
      const sdk = Context.get(context, SdkPlugins.Service)
      yield* sdk.register({
        id: "slow-plugin",
        effect: (ctx) =>
          Effect.gen(function* () {
            // Plugin-host reads must not wait on their own activation.
            yield* ctx.provider.list()
            yield* ctx.agent.list({})
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
            yield* ctx.agent.transform((editor) =>
              editor.update("custom-agent", (agent) => {
                agent.description = "Delayed plugin agent"
              }),
            )
          }).pipe(Effect.orDie),
      })
      const handler = Context.get(context, HttpRouter.HttpRouter)
        .asHttpEffect()
        .pipe(HttpEffect.toWebHandlerWith(context))
      const request = (method: "GET" | "POST", route: string) =>
        Effect.promise((signal) => {
          const url = new URL(route, "http://opencode.local")
          url.searchParams.set("location[directory]", tmp.path)
          return handler(
            new Request(url, {
              method,
              headers: { authorization: `Basic ${btoa("opencode:secret")}` },
              signal,
            }),
          )
        })
      yield* request("GET", "/api/location")
      yield* Deferred.await(started)
      const pending = yield* request("GET", endpoint.route).pipe(Effect.forkScoped)
      // Observe the real activation barrier or an early HTTP response, without a timed sleep.
      expect(
        yield* Effect.raceFirst(
          Deferred.await(waiting).pipe(Effect.as("waiting")),
          Fiber.join(pending).pipe(Effect.map((response) => `responded ${response.status}`)),
        ),
      ).toBe("waiting")
      expect(pending.pollUnsafe()).toBeUndefined()
      yield* Deferred.succeed(release, undefined)
      const response = yield* Fiber.join(pending)
      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        location: { directory: tmp.path },
        data: endpoint.data,
      })
      const missing = yield* request("GET", `${endpoint.route.split("/").slice(0, 3).join("/")}/missing`)
      expect(missing.status).toBe(404)
      expect(yield* Effect.promise(() => missing.json())).toMatchObject(
        endpoint.route.startsWith("/api/provider")
          ? { _tag: "ProviderNotFoundError", providerID: "missing" }
          : { _tag: "AgentNotFoundError", agentID: "missing" },
      )
      const discovered = yield* request("GET", "/api/integration")
      expect(discovered.status).toBe(200)
      expect(yield* Effect.promise(() => discovered.json())).toMatchObject({
        data: expect.arrayContaining([expect.objectContaining({ id: "opencode" })]),
      })
    }),
  )
