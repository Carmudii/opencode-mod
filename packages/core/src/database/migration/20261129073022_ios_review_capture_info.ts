import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261129073022_ios_review_capture_info",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`ios_visual_review_evidence\` ADD \`capture\` text;`)
    })
  },
}

export default migration
