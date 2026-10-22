import { Effect } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { Api } from "../api"
import { Temporary } from "../temporary"

export const TemporaryHandler = HttpApiBuilder.group(Api, "server.temporary", (handlers) =>
  Effect.gen(function* () {
    const temporary = yield* Temporary.Service
    return handlers
      .handle("temporary.create", () => temporary.create)
      .handle("temporary.heartbeat", (ctx) => temporary.heartbeat(ctx.params.id))
      .handle("temporary.close", (ctx) =>
        temporary.close(ctx.params.id).pipe(Effect.as(HttpApiSchema.NoContent.make())),
      )
  }),
)
