import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261129065539_ios_visual_review",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`ios_visual_review\` (
          \`session_id\` text NOT NULL,
          \`comment_id\` text NOT NULL,
          \`revision\` integer NOT NULL,
          \`data\` text NOT NULL,
          CONSTRAINT \`ios_visual_review_pk\` PRIMARY KEY(\`session_id\`, \`comment_id\`),
          CONSTRAINT \`fk_ios_visual_review_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
    })
  },
}

export default migration
