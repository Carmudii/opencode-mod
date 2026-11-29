import { realpath } from "node:fs/promises"
import { parse } from "node:path"
import { Effect } from "effect"
import { findIosSourceCandidates } from "./ios-source-candidates.js"
import { Permission } from "./permission.js"

export const lookupSourceCandidates = Effect.fn(function* (
  directory: string,
  identifier: string,
  requester: Pick<Permission.AssertInput, "sessionID" | "source" | "agent">,
) {
  const root = yield* Effect.tryPromise({
    try: () => realpath(directory),
    catch: () => new Error("The session workspace is unavailable"),
  })
  if (parse(root).root === root) return yield* Effect.fail(new Error("Select a project directory"))
  yield* Permission.Service.use((permissions) =>
    permissions.assert({
      ...requester,
      action: "ios_ui_source_candidates",
      resources: [root],
      metadata: { directory: root, identifier },
    }),
  )
  return yield* Effect.tryPromise({
    try: (signal) => findIosSourceCandidates(root, identifier, { signal }),
    catch: () => new Error("Unable to search this workspace for iOS source candidates"),
  })
})
