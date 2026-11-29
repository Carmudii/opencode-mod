import { IosProject } from "@opencode/schema/ios-project"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { InvalidRequestError, ServiceUnavailableError, SessionNotFoundError } from "../errors.js"

export const IosProjectEndpoints = [
  HttpApiEndpoint.post("iosProject.run", "/api/experimental/ios-project/run", {
    payload: IosProject.Input,
    success: IosProject.Output,
    error: [SessionNotFoundError, InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosProject.run",
      summary: "Run an Xcode project or simulator lifecycle operation",
      description: "Experimental: may change without compatibility guarantees.",
    }),
  ),
] as const
