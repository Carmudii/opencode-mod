import { IosReview } from "@opencode/schema/ios-review"
import { Session } from "@opencode/schema/session"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { ConflictError, InvalidRequestError, SessionNotFoundError, ServiceUnavailableError } from "../errors.js"

const errors = [ConflictError, InvalidRequestError, SessionNotFoundError, ServiceUnavailableError] as const
const session = { sessionID: Session.ID }
const path = "/api/experimental/ios-review"
export const IosReviewEndpoints = [
  HttpApiEndpoint.get("iosReview.list", path, { query: session, success: IosReview.List, error: errors }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosReview.list",
      summary: "Read the session's submitted simulator review",
    }),
  ),
  HttpApiEndpoint.post("iosReview.submit", path, {
    payload: Schema.Struct({ ...session, ...IosReview.Submit.fields }),
    success: IosReview.List,
    error: errors,
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosReview.submit",
      summary: "Save a batch of visual comments before sending them to the session agent",
    }),
  ),
  HttpApiEndpoint.get("iosReview.evidence", `${path}/evidence`, {
    query: { ...session, ...IosReview.EvidenceKey.fields },
    success: IosReview.Evidence,
    error: errors,
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosReview.evidence",
      summary: "Open a selected visual review attachment",
    }),
  ),
  HttpApiEndpoint.post("iosReview.attach", `${path}/evidence`, {
    payload: Schema.Struct({ ...session, ...IosReview.Attach.fields }),
    success: IosReview.EvidenceKey,
    error: errors,
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosReview.attach",
      summary: "Attach a bounded PNG to a review conversation",
    }),
  ),
  HttpApiEndpoint.post("iosReview.capture", `${path}/capture`, {
    payload: Schema.Struct({ ...session, ...IosReview.Capture.fields }),
    success: IosReview.EvidenceKey,
    error: errors,
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosReview.capture",
      summary: "Capture the reviewed component from its running app",
    }),
  ),
  HttpApiEndpoint.post("iosReview.mutate", `${path}/comment`, {
    payload: Schema.Struct({ ...session, ...IosReview.Mutation.fields }),
    success: IosReview.List,
    error: errors,
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosReview.mutate",
      summary: "Update a review thread or verify its criterion on the simulator",
    }),
  ),
] as const
