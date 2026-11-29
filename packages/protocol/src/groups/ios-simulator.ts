import { IosSimulator } from "@opencode/schema/ios-simulator"
import { Session } from "@opencode/schema/session"
import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { SessionNotFoundError, InvalidRequestError, ServiceUnavailableError } from "../errors.js"

const identity = {
  label: Schema.String,
  identifier: Schema.String,
  role: Schema.String,
}
const path = Schema.Array(Schema.Int)
const element = Schema.Struct({
  ...identity,
  attributes: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  path: Schema.optionalKey(path),
  ancestors: Schema.optionalKey(Schema.Array(Schema.Struct({ ...identity, path }))),
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
})

export const IosSimulatorEndpoints = [
  HttpApiEndpoint.get("iosSimulator.devices", "/api/experimental/ios-simulator/devices", {
    success: Schema.Struct({ devices: Schema.Array(Schema.Struct({ udid: Schema.String, name: Schema.String })) }),
    error: [ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({ identifier: "experimental.iosSimulator.devices", summary: "List booted iOS simulators" }),
  ),
  HttpApiEndpoint.get("iosSimulator.frame", "/api/experimental/ios-simulator/frame", {
    query: { udid: Schema.String, mode: Schema.optionalKey(Schema.Literals(["calibrated", "passive"])) },
    success: Schema.Struct({
      image: Schema.String,
      pixelWidth: Schema.Int,
      pixelHeight: Schema.Int,
      logicalWidth: Schema.optionalKey(Schema.Number),
      logicalHeight: Schema.optionalKey(Schema.Number),
      capturedAt: Schema.String,
      reference: Schema.optionalKey(
        Schema.Struct({
          pixelWidth: Schema.Int,
          pixelHeight: Schema.Int,
          capturedAt: Schema.String,
        }),
      ),
    }),
    error: [InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosSimulator.frame",
      summary: "Capture a live JPEG frame without reading accessibility metadata",
    }),
  ),
  HttpApiEndpoint.get("iosSimulator.snapshot", "/api/experimental/ios-simulator/snapshot", {
    query: { udid: Schema.String, detail: Schema.optionalKey(Schema.Literals(["quick", "full"])) },
    success: Schema.Struct({
      runtime: Schema.optionalKey(Schema.String),
      hierarchyKind: Schema.optionalKey(IosSimulator.HierarchyKind),
      image: Schema.String,
      width: Schema.Number,
      height: Schema.Number,
      elements: Schema.Array(element),
    }),
    error: [InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosSimulator.snapshot",
      summary: "Inspect a booted iOS simulator in screen points",
    }),
  ),
  HttpApiEndpoint.post("iosSimulator.action", "/api/experimental/ios-simulator/action", {
    payload: IosSimulator.ActionInput,
    success: Schema.Struct({ ok: Schema.Literal(true) }),
    error: [InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({ identifier: "experimental.iosSimulator.action", summary: "Control a booted iOS simulator" }),
  ),
  HttpApiEndpoint.get("iosSimulator.capabilities", "/api/experimental/ios-simulator/capabilities", {
    query: { udid: Schema.String },
    success: Schema.Struct({ capabilities: Schema.Record(Schema.String, Schema.Boolean) }),
    error: [InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosSimulator.capabilities",
      summary: "Discover supported simulator system commands",
    }),
  ),
  HttpApiEndpoint.post("iosSimulator.system", "/api/experimental/ios-simulator/system", {
    payload: IosSimulator.SystemInput,
    success: IosSimulator.SystemOutput,
    error: [InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosSimulator.system",
      summary: "Run a supported simulator system command",
    }),
  ),
  HttpApiEndpoint.get("iosSimulator.sourceMap", "/api/experimental/ios-simulator/source-map", {
    query: { ...IosSimulator.SourceMapInput.fields, sessionID: Session.ID },
    success: IosSimulator.SourceMapOutput,
    error: [SessionNotFoundError, InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosSimulator.sourceMap",
      summary: "Resolve exported component anchors in the session project",
    }),
  ),
  HttpApiEndpoint.post("iosSimulator.sourceCandidates", "/api/experimental/ios-simulator/source-candidates", {
    payload: Schema.Struct({ ...IosSimulator.SourceCandidatesInput.fields, sessionID: Session.ID }),
    success: IosSimulator.SourceCandidatesOutput,
    error: [SessionNotFoundError, InvalidRequestError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosSimulator.sourceCandidates",
      summary: "Search the session workspace for candidate identifier declarations",
    }),
  ),
  HttpApiEndpoint.post("iosSimulator.sourceTargets", "/api/experimental/ios-simulator/source-targets", {
    payload: Schema.Struct({ ...IosSimulator.SourceTargetsInput.fields, sessionID: Session.ID }),
    success: IosSimulator.SourceTargetsOutput,
    error: [SessionNotFoundError, InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosSimulator.sourceTargets",
      summary: "Find runtime components registered against a project source range",
      description:
        "Send the SHA-256 recorded when the lines were selected to require the same file contents. A mismatch rejects the request. Without sha256, the range refers to the current workspace file. selectionBasis reports which check was applied.",
    }),
  ),
] as const
