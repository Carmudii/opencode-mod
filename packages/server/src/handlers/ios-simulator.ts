import { Instance } from "@opencode/core/instance/service"
import { lookupSourceCandidates } from "@opencode/core/ios-source-candidate-lookup"
import { simulatorFrame } from "@opencode/core/ios-simulator-frame"
import { Permission } from "@opencode/core/permission"
import {
  sourceMapPermission,
  sourceTargetsPermission,
  sourceMap,
  sourceTargets,
  TrackedRangeError,
} from "@opencode/core/ios-simulator-source"
import { Session } from "@opencode/core/session"
import type { IosSimulator } from "@opencode/schema/ios-simulator"
import { missingSession } from "./session-error"
import { Simulator } from "@opencode/core/ios-simulator"
import { InvalidRequestError, ServiceUnavailableError } from "@opencode/protocol/errors"
import { Effect } from "effect"

const unavailable = (error: { message: string }) =>
  new ServiceUnavailableError({ message: error.message, service: "iOS simulator" })
const failed = (error: { _tag?: string; message: string }) =>
  error instanceof TrackedRangeError
    ? new InvalidRequestError({ message: error.message, field: "file" })
    : error._tag === "DeviceSelectionError"
      ? new InvalidRequestError({ message: error.message, field: "udid" })
      : unavailable(error)
export const frame = (udid: string, mode?: "calibrated" | "passive") =>
  simulatorFrame(udid, mode).pipe(Effect.mapError(failed))
export const simulatorDevices = () => Simulator.simulatorDevices().pipe(Effect.mapError(unavailable))
export const simulatorSnapshot = (udid: string, detail?: "quick" | "full") =>
  Simulator.simulatorSnapshot(udid, detail).pipe(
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
  return {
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
