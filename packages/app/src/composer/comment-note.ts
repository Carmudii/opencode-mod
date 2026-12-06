import type { SessionMessageUser } from "@opencode/client/promise"
import { Option, Predicate, Schema } from "effect"
import { IosReview } from "@opencode/schema/ios-review"
import { Persistence } from "@/runtime/persistence/schema"
import { uuid } from "@opencode/util/uuid"
import { FileSelection } from "@/workspaces/files/types"
import { durableNote, LegacyBrowserNote, NoteComment, QuoteComment, type ContextItem } from "./schema"

const PromptFileComment = Persistence.struct({
  type: Schema.optional(Schema.Literal("file")),
  path: Schema.String,
  selection: Persistence.optional(FileSelection),
  comment: Schema.String,
  preview: Persistence.optional(Schema.String),
  origin: Persistence.optional(Schema.Literals(["review", "file"])),
})

type PromptFileComment = typeof PromptFileComment.Type

export type PromptComment = PromptFileComment | NoteComment | QuoteComment

/** An attachment the model receives as a path on the server rather than inline bytes. */
export const PromptAttachmentReference = Persistence.struct({
  name: Schema.String,
  mime: Schema.String,
  path: Schema.String,
})

export type PromptAttachmentReference = typeof PromptAttachmentReference.Type

// Presentation metadata needs a comments list, which prompts from other clients lack; a malformed comment or
// attachment is skipped rather than discarding the rest.
const decodePromptPresentation = Schema.decodeUnknownOption(
  Schema.Struct({
    displayText: Schema.String,
    comments: Schema.Array(Schema.Unknown),
    attachments: Persistence.array(PromptAttachmentReference),
  }),
)

const decodePromptComment = Schema.decodeUnknownOption(
  Schema.Union([NoteComment, QuoteComment, LegacyBrowserNote, PromptFileComment]),
)

export function readPromptPresentation(metadata: SessionMessageUser["metadata"]) {
  return Option.getOrUndefined(
    Option.map(decodePromptPresentation(metadata), (presentation) => ({
      displayText: presentation.displayText,
      attachments: presentation.attachments,
      comments: presentation.comments.flatMap((item): PromptComment[] => Option.toArray(decodePromptComment(item))),
    })),
  )
}

export function formatAttachmentReference(input: PromptAttachmentReference) {
  return `Attached file: \`${input.path}\``
}

const reviewFields = Schema.Record(Schema.String, Schema.Json)

const isRecord = Schema.is(reviewFields)

const readReviewFields = Schema.decodeUnknownOption(Schema.fromJsonString(reviewFields))

// The structured subject stays in delivery metadata so the app can display and restore the comment.
// Only selected, human-readable evidence belongs in the user's message text.
function detail(value: typeof Schema.Json.Type | undefined, limit = 160) {
  if (Predicate.isNumber(value) || Predicate.isBoolean(value)) return String(value)

  if (!Predicate.isString(value)) return
  const text = value.trim().replace(/\s+/g, " ")

  if (!text || /^[{[]/.test(text) || /data:[^\s,]*,|[A-Za-z0-9+/=]{96}/i.test(text)) return

  return text.length > limit ? text.slice(0, limit - 1) + "…" : text
}

function formatViewHierarchy(view: IosReview.ViewHierarchy, udid: string, role?: string) {
  const named = (key: string, value?: string) => {
    const text = detail(value)

    return text && key + " " + text
  }

  const origin = view.kind === "sdk" ? "UIKit runtime" : `Accessibility snapshot (${view.hierarchyKind})`
  const box = view.frame

  const relatives = [
    view.parentPath && "parent path " + (view.parentPath.join("/") || "root"),
    view.kind === "sdk" && named("parent instance", view.parentInstanceId),
    `sibling index ${view.siblingIndex} (zero-based)`,
    view.siblingCount !== undefined && `${view.siblingCount} views in this sibling group`,
  ].filter(Boolean)

  const lines = [
    `${origin} path ${view.path.join("/") || "root"}, hierarchy depth ${view.depth}. Exploded layer spacing is visual only.`,
    relatives.join(", "),
    box ? `Screen frame (${box.x}, ${box.y}), ${box.width} × ${box.height} pt` : "Screen frame unavailable",
  ]

  if (view.kind === "sdk") {
    lines.push(
      [detail(view.className), named("instance", view.instanceId), named("bundle", view.bundleId)]
        .filter(Boolean)
        .join(", "),
    )
    const local = view.localBounds

    if (local) lines.push(`View-local bounds (${local.x}, ${local.y}), ${local.width} × ${local.height} pt`)

    if (view.quad)
      lines.push("Screen quad in points (TL, TR, BR, BL) " + view.quad.map((p) => `(${p.x}, ${p.y})`).join(", "))

    const flags = Object.entries({
      hidden: view.hidden,
      effectivelyHidden: view.effectivelyHidden,
      alpha: view.alpha,
      clipsToBounds: view.clipsToBounds,
      zPosition: view.zPosition,
      windowLevel: view.windowLevel,
    }).flatMap(([key, value]) => (value === undefined ? [] : [key + "=" + value]))

    if (flags.length) lines.push("UIKit layer " + flags.join(", "))
    lines.push(
      [named("Build", view.buildId), named("runtime session", view.runtimeSessionId)].filter(Boolean).join(", "),
    )
  } else if (role) lines.push("Role " + role)

  lines.push(
    [detail(view.runtime), named("device", udid), named("captured", view.capturedAt)].filter(Boolean).join(", "),
  )

  return lines.filter(Boolean)
}

function describeNote(subject: string, comment: string) {
  return comment.trim()
    ? `The user made the following comment regarding ${subject}: ${comment}`
    : `The user referenced ${subject}.`
}

function formatSimulatorNote(input: NoteComment) {
  const draft = IosReview.composerDraft(input)
  const title = detail(draft?.title ?? input.label) ?? "selected component"
  const comment = input.comment.trim()
  const identifier = detail(draft?.identifier)
  const heading = `the iOS Simulator selection ${title}${identifier ? ` (identifier ${identifier})` : ""}`

  if (!draft) return describeNote(heading, comment)

  const target = detail(draft.target) ?? "element"
  const peer = detail(draft.peer?.identifier)

  const lines = [
    describeNote(
      heading +
        (target === "element"
          ? ""
          : " · " + target.replace(/^(property|modifier|constraint|spacing|alignment):/, "$1 ")) +
        (peer ? " relative to " + peer : ""),
      comment,
    ),
  ]

  const points =
    /^(?:spacing:|alignment:|property:(?:x|y|width|height|cornerRadius|fontSize)$|modifier:(?:padding|fontSize|frameWidth|frameHeight)$)/.test(
      target,
    ) ||
    (target.startsWith("constraint:") && !/:(?:priority|isActive|multiplier)$/.test(target))

  const measure = (value: string | number | boolean | undefined) => {
    const text = detail(value)

    return text && points && Number.isFinite(Number(text)) ? text + " pt" : text
  }

  const before = measure(draft.before)
  const expected = measure(draft.expected?.value)
  const tolerance = measure(draft.expected?.tolerance)

  if (before && before !== title) lines.push("Observed " + before)

  if (expected) lines.push("Expected " + expected + (tolerance ? " ±" + tolerance : ""))

  const fields = Option.getOrUndefined(readReviewFields(draft.properties))
  const ax = isRecord(fields?.ax) ? fields.ax : undefined
  const sdk = isRecord(fields?.sdk) ? fields.sdk : undefined
  const role = detail(ax?.role)
  const frame = ax?.frame

  if (draft.viewHierarchy) lines.push(...formatViewHierarchy(draft.viewHierarchy, draft.udid, role))
  else {
    const path = draft.accessibilityPath

    if (path) lines.push(`Accessibility snapshot (${path.kind}) path ${path.path.join("/") || "root"}`)

    if (isRecord(frame) && [frame.x, frame.y, frame.width, frame.height].every(Number.isFinite))
      lines.push(`${role ?? "Frame"} at (${frame.x}, ${frame.y}) pt, ${frame.width} × ${frame.height} pt`)
    else if (role) lines.push("Role: " + role)

    if (sdk && draft.path) lines.push(`Mapped UIKit path ${draft.path.join("/") || "root"}`)
    const bundle = detail(draft.bundleId)

    if (bundle) lines.push("Bundle: " + bundle)
  }

  if (isRecord(sdk?.properties)) {
    const properties = Object.entries(sdk.properties)
      .flatMap(([name, value]) => {
        const key = detail(name, 64),
          field = detail(value, 80)

        return key && field && "property:" + key !== target ? [key + " = " + field] : []
      })
      .slice(0, 4)

    if (properties.length) lines.push("Properties: " + properties.join(", "))
  }

  const source = Option.getOrUndefined(readReviewFields(draft.mapping))
  const file = detail(source?.file, 256)

  if (file && Predicate.isNumber(source?.startLine) && Number.isSafeInteger(source.startLine) && source.startLine > 0) {
    const range =
      Predicate.isNumber(source.endLine) && Number.isSafeInteger(source.endLine) && source.endLine > source.startLine
        ? "–" + source.endLine
        : ""

    const evidence =
      source.confidence === "heuristic" || source.evidenceKind === "identifier"
        ? "identifier candidate"
        : source.evidenceKind === "fingerprint"
          ? "fingerprint, " + (source.confidence === "relocated" ? "relocated" : "matched")
          : "source suggestion"

    lines.push(`Suggested source: ${file}:${source.startLine}${range} (${evidence})`)
    const snippet = detail(source.snippet, 200)

    if (snippet) lines.push("Source excerpt: " + snippet)
  }

  return lines.join("\n")
}

/** A note reads with its live subject while it stays in the app process that attached it. */
export function formatNoteComment(input: NoteComment) {
  const text =
    input.origin === "ios-simulator"
      ? formatSimulatorNote(input)
      : describeNote(input.live?.subject ?? input.subject, input.comment)

  if (!input.imageName) return text

  if (input.origin === "ios-simulator")
    return `${text}\nSee ${input.imageName} for the selected view at comment time. A later simulator capture can show a different screen.`

  return `${text}\nSee ${input.imageName}.`
}

/** Each quoted line is prefixed, so quoted text cannot end the quote early and read as the user's own words. */
export function formatQuoteComment(input: QuoteComment) {
  return [
    ...(input.source ? [`From ${input.source.subject}:`] : []),
    ...input.text.split("\n").map((line) => (line ? `> ${line}` : ">")),
    ...(input.comment ? ["", input.comment] : []),
  ].join("\n")
}

/** Restores a sent comment to the composer, for example after a revert or fork. */
export function commentContextItem(comment: PromptComment): ContextItem {
  // The message may predate this app process, so a note's live references can no longer be trusted.
  if (comment.type === "note") {
    const { imageName: _, ...note } = comment

    return { ...durableNote(note), commentID: uuid() }
  }

  if (comment.type === "quote") return { ...comment, commentID: uuid() }

  return {
    type: "file",
    path: comment.path,
    selection: comment.selection,
    comment: comment.comment,
    preview: comment.preview,
    commentOrigin: comment.origin,
  }
}

export function formatCommentNote(input: { path: string; selection?: FileSelection; comment: string }) {
  const start = input.selection ? Math.min(input.selection.startLine, input.selection.endLine) : undefined
  const end = input.selection ? Math.max(input.selection.startLine, input.selection.endLine) : undefined

  const range =
    start === undefined || end === undefined
      ? "this file"
      : start === end
        ? `line ${start}`
        : `lines ${start} through ${end}`

  return `The user made the following comment regarding ${range} of ${input.path}: ${input.comment}`
}

export function parseCommentNote(text: string) {
  const match = text.match(
    /^The user made the following comment regarding (this file|line (\d+)|lines (\d+) through (\d+)) of (.+?): ([\s\S]+)$/,
  )

  if (!match) return
  const start = match[2] ? Number(match[2]) : match[3] ? Number(match[3]) : undefined
  const end = match[2] ? Number(match[2]) : match[4] ? Number(match[4]) : undefined

  return {
    path: match[5],
    selection:
      start !== undefined && end !== undefined
        ? {
            startLine: start,
            startChar: 0,
            endLine: end,
            endChar: 0,
          }
        : undefined,
    comment: match[6],
  } satisfies PromptComment
}
