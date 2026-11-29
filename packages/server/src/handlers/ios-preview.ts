import { Instance } from "@opencode/core/instance/service"
import { previewPermission, preview } from "@opencode/core/ios-preview"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { InvalidRequestError, ServiceUnavailableError } from "@opencode/protocol/errors"
import type { IosPreview } from "@opencode/schema/ios-preview"
import { Effect } from "effect"
import { missingSession } from "./session-error"

export const makeIosPreview = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const instances = yield* Instance.Service
  return Effect.fn(function* ({ sessionID, ...target }: typeof IosPreview.Input.Type) {
    const session = yield* sessions.get(sessionID).pipe(Effect.mapError(missingSession))
    if (session.location.workspaceID)
      return yield* new InvalidRequestError({ message: "Preview requires a local session" })
    yield* Permission.Service.use((permission) => permission.assert({ sessionID, ...previewPermission(target) })).pipe(
      instances.provide(session),
      Effect.mapError((error) => new InvalidRequestError({ message: error.message })),
    )
    return yield* preview(sessionID, target).pipe(
      Effect.mapError(
        (error) => new ServiceUnavailableError({ service: "iOS inspector preview", message: error.message }),
      ),
    )
  })
})
