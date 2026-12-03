export * as IosReview from "./ios-review.js"

import { Option, Schema, Struct } from "effect"
import { IosSimulator } from "./ios-simulator.js"
import { NonNegativeInt, optional } from "./schema.js"

const short = Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(1024))
const note = Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(8192))
const context = Schema.String.check(Schema.isMaxLength(32768))
const id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/))
export const Value = Schema.Union([Schema.String.check(Schema.isMaxLength(8192)), Schema.Finite, Schema.Boolean])
const screen = IosSimulator.SourceMapOutput.fields.screen
export const Status = Schema.Literals([
  "DRAFT",
  "OPEN",
  "IN_PROGRESS",
  "FIX_PROPOSED",
  "BUILDING",
  "VERIFYING",
  "AWAITING_REVIEW",
  "RESOLVED",
  "REOPENED",
  "FAILED",
  "OUTDATED",
  "CANNOT_VERIFY",
])

const path = Schema.Array(NonNegativeInt).check(Schema.isMaxLength(128))
const layer = IosSimulator.ViewLayerOutput.fields.layer.fields
const spatial = {
  path,
  depth: NonNegativeInt,
  siblingIndex: NonNegativeInt,
  siblingCount: NonNegativeInt.pipe(optional),
  parentPath: path.pipe(optional),
  coordinateSpace: Schema.Literal("screen-points"),
  frame: layer.bounds,
  capturedAt: short,
  runtime: short.pipe(optional),
}
// A note can carry measurements for one selected view. Its texture and the rest of the scene stay in the inspector.
export const ViewHierarchy = Schema.Union([
  Schema.Struct({
    ...spatial,
    kind: Schema.Literal("sdk"),
    path: layer.path,
    parentPath: layer.path.pipe(optional),
    frame: layer.bounds.pipe(optional),
    bundleId: IosSimulator.ViewLayerOutput.fields.bundleId,
    buildId: IosSimulator.ViewLayerOutput.fields.buildId,
    runtimeSessionId: IosSimulator.ViewLayerOutput.fields.runtimeSessionId,
    instanceId: layer.instanceId,
    parentInstanceId: layer.parentId,
    className: layer.className.pipe(optional),
    localBounds: layer.bounds.pipe(optional),
    quad: layer.quad,
    hidden: layer.hidden.pipe(optional),
    effectivelyHidden: layer.effectivelyHidden,
    alpha: layer.alpha.pipe(optional),
    clipsToBounds: layer.clipsToBounds.pipe(optional),
    zPosition: layer.zPosition.pipe(optional),
    windowLevel: layer.windowLevel,
  }),
  Schema.Struct({ ...spatial, kind: Schema.Literal("accessibility"), hierarchyKind: IosSimulator.HierarchyKind }),
]).annotate({ identifier: "IosReview.ViewHierarchy" })
export type ViewHierarchy = typeof ViewHierarchy.Type
type NativeView = Extract<ViewHierarchy, { kind: "sdk" }>

const readView = Schema.decodeUnknownSync(ViewHierarchy)

/** Detach just the selected measurements when opening a review, including its paths and screen geometry. */
export function selectedView(value: ViewHierarchy) {
  const { path, parentPath, ...view } = readView(
    Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)),
  )
  const position = { path: path.slice(), ...(parentPath && { parentPath: parentPath.slice() }) }
  if (view.kind === "accessibility") return { ...view, ...position, frame: { ...view.frame } }
  const { frame, quad, localBounds, ...node } = view
  return {
    ...node,
    ...position,
    ...(frame && { frame: { ...frame } }),
    ...(localBounds && { localBounds: { ...localBounds } }),
    ...(quad && { quad: quad.map((point) => ({ ...point })) }),
  }
}

export function nativeSelector(view: NativeView) {
  return {
    identifier: "",
    nativeInstanceId: view.instanceId,
    nativePath: view.path.join("/"),
    buildId: view.buildId,
    runtimeSessionId: view.runtimeSessionId,
  }
}

export function matchesNativeView(view: NativeView, mapping: typeof IosSimulator.SourceMapOutput.Type) {
  const [match] = mapping.matches
  return (
    mapping.build?.id === view.buildId &&
    mapping.runtimeSessionId === view.runtimeSessionId &&
    mapping.matches.length === 1 &&
    match?.instanceId === view.instanceId &&
    match.path.join("/") === view.path.join("/")
  )
}

export const Draft = Schema.Struct({
  id,
  udid: short,
  bundleId: short.pipe(optional),
  identifier: Schema.String.check(Schema.isMaxLength(1024)),
  title: short,
  target: short,
  note,
  before: context.pipe(optional),
  properties: context.pipe(optional),
  mapping: context.pipe(optional),
  capturedAt: short.pipe(optional),
  buildId: short.pipe(optional),
  runtimeSessionId: short.pipe(optional),
  viewHierarchy: ViewHierarchy.pipe(optional),
  peer: Schema.Struct({
    identifier: short,
    title: short.pipe(optional),
    frame: Schema.Struct({ x: Schema.Finite, y: Schema.Finite, width: Schema.Finite, height: Schema.Finite }),
  }).pipe(optional),
  screen,
  path: Schema.Array(NonNegativeInt).check(Schema.isMaxLength(128)).pipe(optional),
  accessibilityPath: Schema.Struct({
    kind: IosSimulator.HierarchyKind,
    path: Schema.Array(NonNegativeInt).check(Schema.isMaxLength(128)),
  }).pipe(optional),
  expected: Schema.Struct({
    value: Value,
    tolerance: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).pipe(optional),
  }).pipe(optional),
}).annotate({ identifier: "IosReview.Draft" })
export interface Draft extends Schema.Schema.Type<typeof Draft> {}

export const maxSessionComments = 128
const subjectPrefix = "the selected iOS Simulator component\n"
const composerContext = Schema.Struct(Struct.omit(Draft.fields, ["note"]))
const readContext = Schema.decodeUnknownOption(Schema.fromJsonString(composerContext))
const readCard = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("note"),
    origin: Schema.Literal("ios-simulator"),
    href: id,
    subject: Schema.String.check(Schema.isStartingWith(subjectPrefix), Schema.isMaxLength(1_048_576)),
    comment: Schema.Trim.check(Schema.isNonEmpty()),
  }),
)

export function composerSubject(context: Omit<Draft, "note">): string {
  const fields = Struct.pick(context, Struct.keys(composerContext.fields))
  return (
    subjectPrefix +
    JSON.stringify(fields.viewHierarchy ? { ...fields, viewHierarchy: selectedView(fields.viewHierarchy) } : fields)
  )
}

export function composerDraft(value: unknown): Draft | undefined {
  const card = Option.getOrUndefined(readCard(value))
  if (!card) return
  const target = Option.getOrUndefined(readContext(card.subject.slice(subjectPrefix.length)))
  if (target && target.id === card.href) return { ...target, note: card.comment }
}

export function composerDrafts(comments: unknown): Draft[] {
  if (!Array.isArray(comments)) return []
  const selected = new Map<string, Draft>()
  for (const comment of comments) {
    const draft = composerDraft(comment)
    if (!draft || selected.has(draft.id)) continue
    selected.set(draft.id, draft)
    if (selected.size === maxSessionComments) break
  }
  return [...selected.values()]
}

export const Observation = Schema.Struct({
  at: Schema.String,
  outcome: Schema.Literals(["passed", "failed", "outdated", "unavailable"]),
  reason: Schema.String,
  actual: Value.pipe(optional),
  buildId: Schema.String.pipe(optional),
  capturedAt: Schema.String.pipe(optional),
}).annotate({ identifier: "IosReview.Observation" })
export interface Observation extends Schema.Schema.Type<typeof Observation> {}

const author = Schema.Literals(["developer", "agent"])
export const Comment = Schema.Struct({
  ...Draft.fields,
  revision: NonNegativeInt,
  status: Status,
  createdAt: Schema.String,
  replies: Schema.Array(Schema.Struct({ author, text: note, at: Schema.String })),
  attempts: Schema.Array(Schema.Struct({ strategy: short, at: Schema.String, failure: note.pipe(optional) })),
  verification: Observation.pipe(optional),
  history: Schema.Array(Observation).pipe(optional),
}).annotate({ identifier: "IosReview.Comment" })
export interface Comment extends Schema.Schema.Type<typeof Comment> {}

export const Action = Schema.Union([
  Schema.Struct({ type: Schema.tag("reply"), text: note }),
  Schema.Struct({ type: Schema.tag("edit"), note }),
  Schema.Struct({ type: Schema.tag("delete") }),
  Schema.Struct({ type: Schema.tag("approve") }),
  Schema.Struct({ type: Schema.tag("reopen") }),
  Schema.Struct({ type: Schema.tag("attempt"), strategy: short }),
  Schema.Struct({ type: Schema.tag("progress"), status: Schema.Literals(["BUILDING", "FIX_PROPOSED", "VERIFYING"]) }),
  Schema.Struct({ type: Schema.tag("failure"), reason: note }),
  Schema.Struct({ type: Schema.tag("verify") }),
])
export type Action = typeof Action.Type
export const Submit = Schema.Struct({
  comments: Schema.Array(Draft).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
})
export const Mutation = Schema.Struct({ id, revision: NonNegativeInt, action: Action })
export const List = Schema.Struct({ comments: Schema.Array(Comment) })

export const EvidenceKind = Schema.Literals(["before", "after", "reference", "annotation"])
export type EvidenceKind = typeof EvidenceKind.Type
export const EvidenceKey = Schema.Struct({ id, kind: EvidenceKind })
export const Picture = Schema.String.check(Schema.isStartingWith("data:image/png;base64,"), Schema.isMaxLength(1048576))
export const Attach = Schema.Struct({ ...EvidenceKey.fields, revision: NonNegativeInt, image: Picture })
export const Capture = Schema.Struct({ id, revision: NonNegativeInt, kind: Schema.Literals(["before", "after"]) })
export const CaptureInfo = Schema.Struct({ capturedAt: short, buildId: short, runtimeSessionId: short })
export type CaptureInfo = typeof CaptureInfo.Type
export const Evidence = Schema.Struct({
  ...EvidenceKey.fields,
  image: Picture,
  source: Schema.Literals(["attachment", "simulator"]),
  attachedAt: Schema.String,
  capture: CaptureInfo.pipe(optional),
})
