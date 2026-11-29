import { IosReview } from "@opencode/schema/ios-review"
import { IosSimulator } from "@opencode/schema/ios-simulator"
import { Schema } from "effect"
import { Plugin, Store } from "@opencode/plugin/gui"
import en from "./i18n/en"

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/i))

const line = Schema.Int.check(Schema.isGreaterThan(0))

const revisionId = Schema.String.check(Schema.isMaxLength(128))

const metadata = Schema.String.check(Schema.isMaxLength(1024))

export const ReviewSource = Schema.Struct({
  file: Schema.NonEmptyString.check(Schema.isMaxLength(1024)),
  startLine: Schema.Int.check(Schema.isGreaterThan(0)),
  endLine: Schema.Int.check(Schema.isGreaterThan(0)),
  confidence: Schema.Literals(["exact", "relocated", "heuristic"]),
  startColumn: Schema.optionalKey(line),
  endColumn: Schema.optionalKey(line),
  sha256: Schema.optionalKey(digest),
  fingerprint: Schema.optionalKey(digest),
  origin: Schema.optionalKey(Schema.Struct({ startLine: line, endLine: line, sha256: digest })),
  evidenceKind: Schema.optionalKey(Schema.Literals(["identifier", "fingerprint"])),
  snippet: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  snippetTruncated: Schema.optionalKey(Schema.Boolean),
  repositoryPath: Schema.optionalKey(metadata),
  gitHead: Schema.optionalKey(revisionId),
  buildGitRevision: Schema.optionalKey(revisionId),
  buildId: Schema.optionalKey(revisionId),
})

const comment = Schema.Struct({
  id: Schema.String,
  udid: Schema.String,
  identifier: Schema.String,
  title: Schema.String,
  properties: Schema.String,
  note: Schema.String,
  target: Schema.optionalKey(Schema.String),
  bundleId: Schema.optionalKey(Schema.String),
  buildId: IosReview.Draft.fields.buildId,
  runtimeSessionId: IosReview.Draft.fields.runtimeSessionId,
  viewHierarchy: IosReview.Draft.fields.viewHierarchy,
  targetPath: Schema.optionalKey(Schema.Array(Schema.Int)),
  hierarchyKind: Schema.optionalKey(IosSimulator.HierarchyKind),
  matchPath: Schema.optionalKey(Schema.Array(Schema.Int)),
  capturedAt: Schema.optionalKey(Schema.String),
  screen: IosReview.Draft.fields.screen,
  peer: IosReview.Draft.fields.peer,
  expected: Schema.optionalKey(
    Schema.Struct({
      value: Schema.Union([Schema.Number, Schema.String, Schema.Boolean]),
      tolerance: Schema.optionalKey(Schema.Number),
    }),
  ),
  includeSource: Schema.optionalKey(Schema.Boolean),
  synced: Schema.optionalKey(Schema.Boolean),
  before: Schema.optionalKey(Schema.String),
  beforeImage: Schema.optionalKey(Schema.String),
  after: Schema.optionalKey(Schema.String),
  afterImage: Schema.optionalKey(Schema.String),
  verifiedAt: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(ReviewSource),
  mapping: Schema.String,
  requirements: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String, met: Schema.Boolean })),
  ),
  replies: Schema.Array(Schema.String),
  status: Schema.Literals(["open", "submitted", "resolved"]),
})

export type LocalReviewComment = typeof comment.Type

export default Plugin.define({
  stores: {
    reverse: Store.session(
      Schema.Struct({ file: Schema.String, sha256: Schema.String, startLine: Schema.Int, endLine: Schema.Int }),
      { file: "", sha256: "", startLine: 1, endLine: 1 },
    ),
    review: Store.session(Schema.Array(comment), []),
    bundles: Store.session(Schema.Record(Schema.String, Schema.String), {}),
    device: Store.session(Schema.Struct({ udid: Schema.String }), { udid: "" }),
    watchLive: Store.session(Schema.Struct({ enabled: Schema.Boolean }), { enabled: false }),
  },
  i18n: { en },
})
