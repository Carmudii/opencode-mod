import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261129070848_ios_review_evidence",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`ios_visual_review_evidence\` (
          \`session_id\` text NOT NULL,
          \`comment_id\` text NOT NULL,
          \`kind\` text NOT NULL,
          \`png\` blob NOT NULL,
          \`captured_at\` text NOT NULL,
          CONSTRAINT \`ios_visual_review_evidence_pk\` PRIMARY KEY(\`session_id\`, \`comment_id\`, \`kind\`),
          CONSTRAINT \`fk_ios_visual_review_evidence_session_id_comment_id_ios_visual_review_session_id_comment_id_fk\` FOREIGN KEY (\`session_id\`,\`comment_id\`) REFERENCES \`ios_visual_review\`(\`session_id\`,\`comment_id\`) ON DELETE CASCADE
        );
      `)
    })
  },
}

export default migration
