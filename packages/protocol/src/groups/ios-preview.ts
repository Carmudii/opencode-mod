import { IosPreview } from "@opencode/schema/ios-preview"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { InvalidRequestError, ServiceUnavailableError, SessionNotFoundError } from "../errors.js"

export const IosPreviewEndpoints = [
  HttpApiEndpoint.post("iosPreview.run", "/api/experimental/ios-preview/run", {
    payload: IosPreview.Input,
    success: IosPreview.Output,
    error: [SessionNotFoundError, InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosPreview.run",
      summary: "Apply or restore a temporary UIKit preview",
      description: "Experimental: may change without compatibility guarantees.",
    }),
  ),
] as const
