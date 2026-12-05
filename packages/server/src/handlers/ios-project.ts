import { Instance } from "@opencode/core/instance/service"
import { effectiveProjectCommand, permissionFor, projectEffect } from "@opencode/core/ios-project"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { InvalidRequestError, ServiceUnavailableError } from "@opencode/protocol/errors"
import type { IosProject } from "@opencode/schema/ios-project"
import { Effect } from "effect"
import { missingSession } from "./session-error"

export const makeIosProject = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const instances = yield* Instance.Service
  return Effect.fn(function* ({ sessionID, command }: typeof IosProject.Input.Type) {
    const session = yield* sessions.get(sessionID).pipe(Effect.mapError(missingSession))
    if (session.location.workspaceID)
      return yield* new InvalidRequestError({ message: "Xcode requires a local session" })
    const directory = session.location.directory
    const effective = yield* effectiveProjectCommand(directory, command).pipe(
      Effect.mapError((error) => new InvalidRequestError({ message: error.message })),
    )
    yield* Permission.Service.use((permission) =>
      permission.assert({ sessionID, ...permissionFor(directory, effective) }),
    ).pipe(
      instances.provide(session),
      Effect.mapError((error) => new InvalidRequestError({ message: error.message })),
    )
    return yield* projectEffect(directory, effective).pipe(
      Effect.mapError((error) => new ServiceUnavailableError({ service: "Xcode", message: error.message })),
    )
  })
})
