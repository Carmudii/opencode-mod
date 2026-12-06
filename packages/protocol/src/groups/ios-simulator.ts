import { IosSimulatorPointer } from "@opencode/schema/ios-simulator-pointer"
import { IosSimulator } from "@opencode/schema/ios-simulator"
import { Session } from "@opencode/schema/session"
import { Schema, SchemaGetter } from "effect"
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api"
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

const frameReference = Schema.Struct({ pixelWidth: Schema.Int, pixelHeight: Schema.Int, capturedAt: Schema.String })
const booleanQuery = Schema.Literals(["true", "false"]).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform((value) => value === "true"),
    encode: SchemaGetter.transform((value): "true" | "false" => (value ? "true" : "false")),
  }),
)
const cursor = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))
const liveFrameQuery = {
  udid: Schema.String,
  after: Schema.optionalKey(cursor),
  visualOnly: Schema.optionalKey(booleanQuery),
  responsive: Schema.optionalKey(booleanQuery),
}
const liveFrameResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("frame"),
    cursor,
    image: Schema.String,
    pixelWidth: Schema.Int,
    pixelHeight: Schema.Int,
    capturedAt: Schema.String,
    reference: Schema.optionalKey(frameReference),
  }),
  Schema.Struct({ kind: Schema.Literal("idle"), cursor }),
])

export const IosSimulatorEndpoints = [
  HttpApiEndpoint.get("iosSimulator.devices", "/api/experimental/ios-simulator/devices", {
    success: Schema.Struct({ devices: Schema.Array(Schema.Struct({ udid: Schema.String, name: Schema.String })) }),
    error: [ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({ identifier: "experimental.iosSimulator.devices", summary: "List booted iOS simulators" }),
  ),
  HttpApiEndpoint.get("iosSimulator.liveHierarchy", "/api/experimental/ios-simulator/live-hierarchy", {
    query: { udid: Schema.String, after: Schema.optionalKey(cursor), fresh: Schema.optionalKey(booleanQuery) },
    success: Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("hierarchy"),
        udid: Schema.String,
        cursor,
        capturedAt: Schema.String,
        width: Schema.Int,
        height: Schema.Int,
        hierarchyKind: Schema.Literal("accessibility"),
        elements: Schema.Array(element),
      }),
      Schema.Struct({ kind: Schema.Literal("idle"), udid: Schema.String, cursor }),
    ]),
    error: [InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosSimulator.liveHierarchy",
      summary: "Observe changed simulator accessibility elements in screen points",
      description: "Reads the foreground accessibility hierarchy with Xcode. For an explicit refresh, fresh=true replaces any in-flight observation for this device while its observers wait for the new sample. An idle heartbeat confirms unchanged accessibility data. A service error invalidates the last observation. Use snapshot explicitly for a full tree.",
    }),
  ),
  HttpApiEndpoint.get("iosSimulator.liveFrame", "/api/experimental/ios-simulator/live-frame", {
    query: liveFrameQuery,
    success: liveFrameResult,
    error: [InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosSimulator.liveFrame",
      summary: "Wait for a changed simulator frame or an idle heartbeat",
      description: "Use visualOnly for passive display, or responsive for immediate display with a reference only on independently confirmed native pixels. Both modes reacquire orientation after size changes or expiry. A same-aspect external rotation may show transitional display pixels until remeasurement, for up to four seconds. Use a calibrated frame for input coordinates.",
    }),
  ),
  HttpApiEndpoint.get("iosSimulator.liveFrames", "/api/experimental/ios-simulator/live-frames", {
    query: liveFrameQuery,
    success: HttpApiSchema.StreamSse({ data: liveFrameResult }),
    error: [InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosSimulator.liveFrames",
      summary: "Stream changed simulator display frames over one connection",
      description:
        "Uses the same display modes, cursors and calibration as liveFrame. Pass the last cursor to resume. An idle heartbeat keeps a stationary display connected.",
    }),
  ),
  HttpApiEndpoint.get("iosSimulator.frame", "/api/experimental/ios-simulator/frame", {
    query: { udid: Schema.String, mode: Schema.optionalKey(Schema.Literals(["calibrated", "passive"])) },
    success: Schema.Struct({
      image: Schema.String,
      pixelWidth: Schema.Int,
      pixelHeight: Schema.Int,
      logicalWidth: Schema.optionalKey(Schema.Number),
      logicalHeight: Schema.optionalKey(Schema.Number),
      pointer: Schema.optionalKey(Schema.Boolean),
      pointerGeometry: Schema.optionalKey(Schema.String),
      scrollBegin: Schema.optionalKey(Schema.Literal(true)),
      capturedAt: Schema.String,
      reference: Schema.optionalKey(frameReference),
    }),
    error: [InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosSimulator.frame",
      summary: "Capture a live JPEG frame without reading accessibility metadata",
    }),
  ),
  HttpApiEndpoint.get("iosSimulator.snapshot", "/api/experimental/ios-simulator/snapshot", {
    query: {
      udid: Schema.String,
      detail: Schema.optionalKey(Schema.Literals(["quick", "full"])),
      allowFullFallback: Schema.optionalKey(booleanQuery),
    },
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
      description: "Quick captures fall back to a full capture by default. Set allowFullFallback to false to report unavailable accessibility data immediately.",
    }),
  ),
  HttpApiEndpoint.post("iosSimulator.pointer", "/api/experimental/ios-simulator/pointer", {
    payload: IosSimulatorPointer.Input,
    success: IosSimulatorPointer.Output,
    error: [InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosSimulator.pointer",
      summary: "Stream one sequenced pointer event to the selected simulator",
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
  HttpApiEndpoint.post("iosSimulator.inspectionFrame", "/api/experimental/ios-simulator/inspection-frame", {
    payload: Schema.Struct({ ...IosSimulator.InspectionFrameInput.fields, sessionID: Session.ID }),
    success: IosSimulator.InspectionFrameOutput,
    error: [SessionNotFoundError, InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosSimulator.inspectionFrame",
      summary: "Observe a Debug Inspector image and its UIKit geometry from the same display sample",
      description:
        "Pass the last cursor to wait for a newer sample. An unavailable result invalidates the previous sample. Coordinates are in screen points.",
    }),
  ),
  HttpApiEndpoint.get("iosSimulator.inspectionFrames", "/api/experimental/ios-simulator/inspection-frames", {
    query: {
      sessionID: Session.ID,
      udid: IosSimulator.InspectionFrameInput.fields.udid,
      bundleId: IosSimulator.InspectionFrameInput.fields.bundleId,
      after: IosSimulator.InspectionFrameInput.fields.after,
    },
    success: HttpApiSchema.StreamSse({ data: IosSimulator.InspectionFrameOutput }),
    error: [SessionNotFoundError, InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosSimulator.inspectionFrames",
      summary: "Stream paired Debug Inspector frames as the app moves",
      description:
        "Continue from the last presented cursor. Each frame contains its own image and geometry. The stream ends when inspection becomes unavailable.",
    }),
  ),
  HttpApiEndpoint.post("iosSimulator.viewScene", "/api/experimental/ios-simulator/view-scene", {
    payload: Schema.Struct({ ...IosSimulator.ViewSceneInput.fields, sessionID: Session.ID }),
    success: IosSimulator.ViewSceneOutput,
    error: [SessionNotFoundError, InvalidRequestError, ServiceUnavailableError],
  }).annotateMerge(
    OpenApi.annotations({
      identifier: "experimental.iosSimulator.viewScene",
      summary: "Capture native layers from the foreground simulator app",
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
