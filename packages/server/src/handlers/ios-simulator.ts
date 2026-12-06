import { simulatorLiveHierarchy } from "@opencode/core/ios-simulator-live-hierarchy"
import { simulatorInspectionFrame } from "@opencode/core/ios-simulator-inspection-frame"
import { Instance } from "@opencode/core/instance/service"
import { lookupSourceCandidates } from "@opencode/core/ios-source-candidate-lookup"
import { nativePointerAvailable } from "@opencode/core/ios-simulator-native-pointer"
import { isFrameDeviceId, simulatorFrame, simulatorLiveFrame } from "@opencode/core/ios-simulator-frame"
import { Permission } from "@opencode/core/permission"
import {
  viewScene,
  viewScenePermission,
  sourceMapPermission,
  sourceTargetsPermission,
  sourceMap,
  sourceTargets,
  TrackedRangeError,
  NativeSelectorError,
} from "@opencode/core/ios-simulator-source"
import { Session } from "@opencode/core/session"
import type { IosSimulator } from "@opencode/schema/ios-simulator"
import { missingSession } from "./session-error"
import { Simulator } from "@opencode/core/ios-simulator"
import { InvalidRequestError, ServiceUnavailableError } from "@opencode/protocol/errors"
import { Effect, Option, Stream } from "effect"
import { HttpServerResponse } from "effect/http"

const unavailable = (error: { message: string }) =>
  new ServiceUnavailableError({ message: error.message, service: "iOS simulator" })
const failed = (error: { _tag?: string; message: string }) =>
  error instanceof NativeSelectorError
    ? new InvalidRequestError({ message: error.message, field: "identifier" })
    : error instanceof TrackedRangeError
      ? new InvalidRequestError({ message: error.message, field: "file" })
      : error._tag === "DeviceSelectionError"
        ? new InvalidRequestError({ message: error.message, field: "udid" })
        : unavailable(error)
export const liveHierarchy = (udid: string, after?: string, fresh?: boolean) => simulatorLiveHierarchy(udid, after, fresh).pipe(Effect.mapError(failed))
export const liveFrame = (udid: string, after?: string, visualOnly?: boolean, responsive?: boolean) => {
  if (visualOnly && responsive)
    return Effect.fail(new InvalidRequestError({ field: "responsive", message: "Choose one live display mode" }))
  return simulatorLiveFrame(udid, after, visualOnly ? "watch" : responsive ? "responsive" : "strict").pipe(
    Effect.mapError(failed),
  )
}
function frameEvents<A, E>(frames: Stream.Stream<A, E>) {
  return HttpServerResponse.stream(
    frames.pipe(
      Stream.map((sample) => `data: ${JSON.stringify(sample)}\n\n`),
      Stream.encodeText,
    ),
    {
      contentType: "text/event-stream",
      headers: { "Cache-Control": "private, no-store, no-transform", "X-Accel-Buffering": "no" },
    },
  )
}
export const liveFrames = Effect.fn(function* (
  udid: string,
  after?: string,
  visualOnly?: boolean,
  responsive?: boolean,
) {
  const read = (cursor?: string) => liveFrame(udid, cursor, visualOnly, responsive)
  const first = yield* read(after)
  const more = Stream.paginate(first.cursor, (cursor) =>
    read(cursor).pipe(Effect.map((sample) => [[sample], Option.some(sample.cursor)] as const)),
  )
  return frameEvents(Stream.make(first).pipe(Stream.concat(more)))
})
export const frame = Effect.fn(function* (udid: string, mode?: "calibrated" | "passive") {
  const capture = simulatorFrame(udid, mode).pipe(Effect.mapError(failed))
  if (mode === "passive" || !isFrameDeviceId(udid)) return yield* capture

  const [image, ready] = yield* Effect.all(
    [capture, Effect.promise((signal) => nativePointerAvailable(udid, signal).catch(() => false))],
    { concurrency: 2 },
  )
  return ready && "logicalWidth" in image && image.logicalWidth && image.logicalHeight
    ? { ...image, pointer: true, ...(image.pointerGeometry && { scrollBegin: true as const }) }
    : image
})
export const simulatorDevices = () => Simulator.simulatorDevices().pipe(Effect.mapError(unavailable))
export const simulatorSnapshot = (udid: string, detail?: "quick" | "full", allowFullFallback?: boolean) =>
  Simulator.simulatorSnapshot(udid, detail, allowFullFallback).pipe(
    Effect.map(({ image, width, height, elements, runtime, hierarchyKind }) => ({
      image,
      width,
      height,
      elements,
      runtime,
      hierarchyKind,
    })),
    Effect.mapError(failed),
  )
export const simulatorPointer = (input: Parameters<typeof Simulator.simulatorPointer>[0]) =>
  Simulator.simulatorPointer(input).pipe(Effect.mapError(failed))
export const simulatorAction = (input: Parameters<typeof Simulator.simulatorAction>[0]) =>
  Simulator.simulatorAction(input).pipe(Effect.mapError(failed))

export const capabilities = (udid: string) => Simulator.capabilities(udid).pipe(Effect.mapError(failed))
export const system = (input: Parameters<typeof Simulator.system>[0]) =>
  Simulator.system(input).pipe(Effect.mapError(failed))

export const makeSourceMap = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const instances = yield* Instance.Service
  const local = Effect.fn(function* (id: Session.ID) {
    const session = yield* sessions.get(id).pipe(Effect.mapError(missingSession))
    if (session.location.workspaceID)
      return yield* new InvalidRequestError({ message: "Source mapping requires a local session" })
    return session
  })
  const authorizedDirectory = Effect.fn(function* (
    sessionID: Session.ID,
    request: Pick<Permission.AssertInput, "action" | "resources" | "metadata" | "save">,
  ) {
    const session = yield* local(sessionID)
    yield* Permission.Service.use((permission) => permission.assert({ sessionID, ...request })).pipe(
      instances.provide(session),
      Effect.mapError((error) => new InvalidRequestError({ message: error.message })),
    )
    return session.location.directory
  })
  type FrameRequest = IosSimulator.InspectionFrameInput & { sessionID: Session.ID }
  const inspectionFrame = Effect.fn(function* ({ sessionID, ...input }: FrameRequest) {
    const directory = yield* authorizedDirectory(
      sessionID,
      viewScenePermission({ udid: input.udid, bundleId: input.bundleId }),
    )
    return yield* simulatorInspectionFrame(directory, input).pipe(Effect.mapError(failed))
  })
  return {
    inspectionFrame,
    inspectionFrames: Effect.fn(function* (input: FrameRequest) {
      const first = yield* inspectionFrame(input)
      const more =
        first.kind === "unavailable"
          ? Stream.empty
          : Stream.paginate(first.cursor, (after) =>
              inspectionFrame({ ...input, after }).pipe(
                Effect.map(
                  (sample) =>
                    [
                      [sample],
                      sample.kind === "unavailable" ? Option.none<string>() : Option.some(sample.cursor),
                    ] as const,
                ),
              ),
            )
      return frameEvents(Stream.make(first).pipe(Stream.concat(more)))
    }),
    scene: Effect.fn(function* ({
      sessionID,
      ...input
    }: typeof IosSimulator.ViewSceneInput.Type & { sessionID: Session.ID }) {
      return yield* viewScene(yield* authorizedDirectory(sessionID, viewScenePermission(input)), input).pipe(
        Effect.mapError(failed),
      )
    }),
    candidates: Effect.fn(function* (
      input: typeof IosSimulator.SourceCandidatesInput.Type & { sessionID: Session.ID },
    ) {
      const session = yield* local(input.sessionID)
      return yield* lookupSourceCandidates(session.location.directory, input.identifier, {
        sessionID: input.sessionID,
      }).pipe(
        instances.provide(session),
        Effect.mapError((error) => new InvalidRequestError({ message: error.message })),
      )
    }),
    map: Effect.fn(function* ({
      sessionID,
      ...input
    }: typeof IosSimulator.SourceMapInput.Type & { sessionID: Session.ID }) {
      return yield* sourceMap(yield* authorizedDirectory(sessionID, sourceMapPermission(input)), input).pipe(
        Effect.mapError(failed),
      )
    }),
    targets: Effect.fn(function* ({
      sessionID,
      ...input
    }: typeof IosSimulator.SourceTargetsInput.Type & { sessionID: Session.ID }) {
      return yield* sourceTargets(yield* authorizedDirectory(sessionID, sourceTargetsPermission(input)), input).pipe(
        Effect.mapError(failed),
      )
    }),
  }
})
