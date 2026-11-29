import { and, eq } from "drizzle-orm"
import { Effect } from "effect"
import type { IosReview } from "@opencode/schema/ios-review"
import type { SessionID } from "@opencode/schema/session-id"
import type { Database } from "../database/database.js"
import { IosReviewEvidenceTable, IosReviewTable } from "./sql.js"
import { ReviewError } from "./error.js"

const prefix = "data:image/png;base64,"
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const end = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130])
function png(image: string) {
  if (!image.startsWith(prefix) || image.length > 1048576) return
  const bytes = Buffer.from(image.slice(prefix.length), "base64")
  if (
    bytes.length < 45 ||
    !bytes.subarray(0, 8).equals(signature) ||
    bytes.toString("ascii", 12, 16) !== "IHDR" ||
    !bytes.subarray(-12).equals(end)
  )
    return
  const width = bytes.readUInt32BE(16),
    height = bytes.readUInt32BE(20)
  if (width === 0 || height === 0 || width > 4096 || height > 4096 || width * height > 8_000_000) return
  return bytes
}

export function reviewEvidence(db: Database.Interface["db"]) {
  const table = IosReviewEvidenceTable
  const match = (sessionID: SessionID, key: typeof IosReview.EvidenceKey.Type) =>
    and(eq(table.session_id, sessionID), eq(table.comment_id, key.id), eq(table.kind, key.kind))
  const evidence = Effect.fn("IosReview.evidence")(function* (
    sessionID: SessionID,
    key: typeof IosReview.EvidenceKey.Type,
  ) {
    const row = yield* db
      .select({ bytes: table.png, at: table.captured_at, capture: table.capture })
      .from(table)
      .where(match(sessionID, key))
      .get()
      .pipe(Effect.orDie)
    if (!row) return yield* new ReviewError({ message: "This review has no attachment of the selected kind." })
    return {
      id: key.id,
      kind: key.kind,
      image: prefix + Buffer.from(row.bytes).toString("base64"),
      attachedAt: row.at,
      source: row.capture ? ("simulator" as const) : ("attachment" as const),
      ...(row.capture && { capture: row.capture }),
    }
  })
  const attach = Effect.fn("IosReview.attach")(function* (
    sessionID: SessionID,
    input: typeof IosReview.Attach.Type,
    capture?: IosReview.CaptureInfo,
  ) {
    const bytes = png(input.image)
    if (!bytes) return yield* new ReviewError({ message: "Attach a valid PNG up to 768 KiB and 8 megapixels." })
    yield* db
      .transaction((tx) =>
        Effect.gen(function* () {
          const comment = yield* tx
            .select({ revision: IosReviewTable.revision })
            .from(IosReviewTable)
            .where(and(eq(IosReviewTable.session_id, sessionID), eq(IosReviewTable.comment_id, input.id)))
            .get()
            .pipe(Effect.orDie)
          if (!comment || comment.revision !== input.revision)
            return yield* new ReviewError({ conflict: true, message: "Refresh the comment before attaching an image." })
          const at = new Date().toISOString()
          const record = {
            session_id: sessionID,
            comment_id: input.id,
            kind: input.kind,
            png: bytes,
            captured_at: at,
            capture: capture ?? null,
          }
          if (input.kind === "before") {
            const existing = yield* tx
              .select({ bytes: table.png })
              .from(table)
              .where(match(sessionID, input))
              .get()
              .pipe(Effect.orDie)
            if (existing) {
              if (!Buffer.from(existing.bytes).equals(bytes))
                return yield* new ReviewError({
                  conflict: true,
                  message: "The original review capture has already been saved.",
                })
              return
            }
          }
          yield* tx
            .insert(table)
            .values(record)
            .onConflictDoUpdate({
              target: [table.session_id, table.comment_id, table.kind],
              set: { png: bytes, captured_at: at, capture: record.capture },
            })
            .run()
            .pipe(Effect.orDie)
        }),
      )
      .pipe(Effect.catchIf((error) => !(error instanceof ReviewError), Effect.die))
    return { id: input.id, kind: input.kind }
  })
  return { evidence, attach }
}
