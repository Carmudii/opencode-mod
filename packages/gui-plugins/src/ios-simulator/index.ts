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

export default Plugin.define({
  stores: {
    reverse: Store.session(
      Schema.Struct({ file: Schema.String, sha256: Schema.String, startLine: Schema.Int, endLine: Schema.Int }),
      { file: "", sha256: "", startLine: 1, endLine: 1 },
    ),
    bundles: Store.session(Schema.Record(Schema.String, Schema.String), {}),
    paneWidths: Store.session(
      Schema.Struct({ hierarchy: Schema.optionalKey(Schema.Finite), properties: Schema.optionalKey(Schema.Finite) }),
      {},
    ),
    device: Store.session(Schema.Struct({ udid: Schema.String }), { udid: "" }),
    watchLive: Store.session(Schema.Struct({ enabled: Schema.Boolean }), { enabled: false }),
  },
  i18n: { en },
})
