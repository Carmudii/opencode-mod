import { blob, foreignKey, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { IosReview } from "@opencode/schema/ios-review"
import type { SessionID } from "@opencode/schema/session-id"
import { SessionTable } from "../session/sql.js"

// Deleting a session also deletes its visual evidence and review conversations.
export const IosReviewTable = sqliteTable(
  "ios_visual_review",
  {
    session_id: text()
      .$type<SessionID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    comment_id: text().notNull(),
    revision: integer().notNull(),
    data: text({ mode: "json" }).$type<IosReview.Comment>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.session_id, table.comment_id] })],
)

export const IosReviewEvidenceTable = sqliteTable(
  "ios_visual_review_evidence",
  {
    session_id: text().$type<SessionID>().notNull(),
    comment_id: text().notNull(),
    kind: text().$type<IosReview.EvidenceKind>().notNull(),
    png: blob({ mode: "buffer" }).notNull(),
    // Existing rows recorded the attachment time here. A native capture has separate, observed metadata.
    captured_at: text().notNull(),
    capture: text({ mode: "json" }).$type<IosReview.CaptureInfo>(),
  },
  (table) => [
    primaryKey({ columns: [table.session_id, table.comment_id, table.kind] }),
    foreignKey({
      columns: [table.session_id, table.comment_id],
      foreignColumns: [IosReviewTable.session_id, IosReviewTable.comment_id],
    }).onDelete("cascade"),
  ],
)
