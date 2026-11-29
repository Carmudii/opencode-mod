import { IosReview } from "@opencode/schema/ios-review"
import type { IosSimulator } from "@opencode/schema/ios-simulator"

type Export = typeof IosSimulator.SourceMapOutput.Type
type Match = Export["matches"][number]

function measure(match: Match, target: string, peer?: Match["frame"]) {
  if (peer) {
    const frame = match.frame
    if (target === "spacing:horizontal") return peer.x - frame.x - frame.width
    if (target === "spacing:vertical") return peer.y - frame.y - frame.height
    if (target === "alignment:centerX") return peer.x + peer.width / 2 - frame.x - frame.width / 2
    if (target === "alignment:centerY") return peer.y + peer.height / 2 - frame.y - frame.height / 2
  }
  if (target.startsWith("constraint:")) {
    const name = target.slice("constraint:".length)
    const field = name.match(/:(constant|priority|isActive|multiplier)$/)?.[1]
    const key = field ? name.slice(0, -field.length - 1) : name
    const edges = match.constraintDetails?.filter((edge) => edge.identifier === key)
    if (edges?.length !== 1) return
    const edge = edges[0]!
    if (field === "priority") return edge.priority
    if (field === "isActive") return edge.isActive
    if (field === "multiplier") return edge.multiplier
    return edge.constant
  }
  if (target.startsWith("modifier:")) return match.properties?.[target]
  if (!target.startsWith("property:")) return
  const key = target.slice("property:".length)
  if (key === "x" || key === "y" || key === "width" || key === "height") return match.frame[key]
  if (key === "isHidden" || key === "alpha") return match.appearance?.[key]
  return match.properties?.[key]
}

/** Only measurements captured after this review under a comparable configuration count as evidence. */
export function compare(
  comment: IosReview.Comment,
  snapshot: Export,
  now: Date,
  acknowledged = false,
): IosReview.Observation {
  const observation = {
    at: now.toISOString(),
    capturedAt: snapshot.capturedAt,
    ...(snapshot.build && { buildId: snapshot.build.id }),
  }
  const missing = (reason: string): IosReview.Observation => ({ ...observation, outcome: "unavailable", reason })
  const time = Date.parse(snapshot.capturedAt)
  const baseline = Math.max(Date.parse(comment.createdAt), Date.parse(comment.capturedAt ?? comment.createdAt))
  // The first SDK emitted whole seconds. A matching, single-use refresh nonce orders two captures within one second.
  const sameSecond =
    acknowledged && Math.floor(time / 1000) === Math.floor(baseline / 1000) && baseline <= now.getTime()
  if (
    !Number.isFinite(time) ||
    !Number.isFinite(baseline) ||
    (!sameSecond && time <= baseline) ||
    time > now.getTime() + 3000
  )
    return {
      ...observation,
      outcome: "outdated",
      reason: "Capture this application again after the review was submitted.",
    }
  if (snapshot.previewActive === undefined)
    return missing("This app uses an older inspection SDK that cannot confirm whether a runtime preview is active.")
  if (snapshot.previewActive) return missing("Reset the temporary runtime preview before verifying the rebuilt app.")
  const original = comment.screen
  const current = snapshot.screen
  if (
    !original ||
    !current ||
    original.width !== current.width ||
    original.height !== current.height ||
    (["interfaceOrientation", "contentSizeCategory", "userInterfaceStyle"] as const).some(
      (key) => original[key] && original[key] !== current[key],
    )
  )
    return missing(
      "Reinspect with a captured baseline and the same screen size, orientation, appearance and Dynamic Type settings.",
    )
  if (comment.attempts.length > 0) {
    if (!comment.buildId || !snapshot.build?.id)
      return missing("A source correction needs the original and rebuilt application IDs.")
    if (comment.buildId === snapshot.build.id)
      return missing("The original build is still running. Rebuild and relaunch the corrected application.")
  }
  if (!comment.expected) return missing("This comment needs a developer's visual assessment.")
  const view = comment.viewHierarchy
  if (view?.kind === "sdk") {
    if (!IosReview.matchesNativeView(view, snapshot))
      return missing("Reinspect the selected UIKit instance in its original build, runtime session and hierarchy path.")
  } else if (!comment.identifier) return missing("The target has no stable runtime identifier.")
  if (snapshot.matches.length > 1) return missing("Several runtime instances match this identifier.")
  const exists = comment.target === "property:exists"
  const first = snapshot.matches[0]
  if (!first && !exists) return missing("The reviewed element was absent from the new export.")
  const paired = comment.target.startsWith("spacing:") || comment.target.startsWith("alignment:")
  const peer = snapshot.peer
  if (
    paired &&
    (!comment.peer ||
      comment.peer.identifier === comment.identifier ||
      peer?.identifier !== comment.peer.identifier ||
      peer.frames.length !== 1)
  )
    return missing("The two reviewed elements must have distinct, unique identities in the same capture.")
  const actual = exists ? !!first : measure(first!, comment.target, paired ? peer?.frames[0] : undefined)
  if (actual == null) return missing("The app did not report an unambiguous measurement for this target.")
  const expected = comment.expected.value
  const passed =
    typeof actual === "number" && typeof expected === "number"
      ? Math.abs(actual - expected) <= (comment.expected.tolerance ?? 0)
      : actual === expected
  return {
    ...observation,
    actual,
    outcome: passed ? "passed" : "failed",
    reason: passed
      ? "Runtime measurement meets the review criterion."
      : "Runtime measurement differs from the review criterion.",
  }
}
