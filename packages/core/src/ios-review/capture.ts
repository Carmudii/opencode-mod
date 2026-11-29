import { Effect } from "effect"
import type { IosReview } from "@opencode/schema/ios-review"
import { captureComponent } from "../ios-simulator-source.js"
import { ReviewError } from "./error.js"

export function capturePermission(sessionID: string, row: IosReview.Comment) {
  return {
    action: "ios_review_attach_evidence",
    resources: [sessionID + "/" + row.id, row.udid + "/" + (row.bundleId ?? "")],
    metadata: { id: row.id, udid: row.udid, bundleId: row.bundleId },
  }
}

export const captureTarget = Effect.fn("IosReview.captureTarget")(function* (
  row: IosReview.Comment,
  directory: string,
  kind: "before" | "after",
) {
  if (row.viewHierarchy?.kind === "sdk")
    return yield* new ReviewError({
      message: "Capture this UIKit view in the view debugger to preserve its instance and path.",
    })
  if (!row.bundleId || !row.identifier)
    return yield* new ReviewError({ message: "Select an instrumented app and a uniquely identified element." })
  if (kind === "before" && (!row.buildId || !row.runtimeSessionId))
    return yield* new ReviewError({ message: "The original review has no recorded app build and runtime session." })
  const shot = yield* captureComponent(directory, {
    udid: row.udid,
    bundleId: row.bundleId,
    identifier: row.identifier,
  }).pipe(Effect.mapError((error) => new ReviewError({ message: error.message })))
  if (kind === "before" && (shot.buildId !== row.buildId || shot.runtimeSessionId !== row.runtimeSessionId))
    return yield* new ReviewError({ message: "The app has relaunched or changed since the original review." })
  if (kind === "after" && row.verification?.outcome === "passed" && row.verification.buildId !== shot.buildId)
    return yield* new ReviewError({ message: "Verify the current build before attaching its result." })
  return shot
})
