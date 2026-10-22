import { Temporary } from "@opencode/schema/temporary"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { ServiceUnavailableError } from "../errors.js"

export class TemporaryNotFoundError extends Schema.TaggedError<TemporaryNotFoundError>()(
  "TemporaryNotFoundError",
  { id: Schema.String, message: Schema.String },
  { httpApiStatus: 404 },
) {}

export const TemporaryGroup = HttpApiGroup.make("server.temporary")
  .add(
    HttpApiEndpoint.post("temporary.create", "/api/temporary", {
      success: Temporary.Lease,
      error: ServiceUnavailableError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "temporary.create",
        summary: "Create a temporary session backend",
        description:
          "Create an isolated in-memory history store. Tool artifacts may use private temporary disk; provider privacy policies and project file changes are unaffected.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("temporary.heartbeat", "/api/temporary/:id/heartbeat", {
      params: Schema.Struct({ id: Temporary.ID }),
      success: Temporary.Lease,
      error: TemporaryNotFoundError,
    }).annotateMerge(
      OpenApi.annotations({ identifier: "temporary.heartbeat", summary: "Renew a temporary backend lease" }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("temporary.close", "/api/temporary/:id", {
      params: Schema.Struct({ id: Temporary.ID }),
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      OpenApi.annotations({ identifier: "temporary.close", summary: "Dispose a temporary backend and its artifacts" }),
    ),
  )
  .annotateMerge(OpenApi.annotations({ title: "temporary", description: "Temporary, isolated session backends." }))
